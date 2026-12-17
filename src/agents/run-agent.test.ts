// runAgent durability — the hard-timeout salvage path (a killed agent keeps its last submitted result).
//
// The Agent SDK is mocked at the module boundary: `query` is driven by a fake async generator we control,
// `tool` records its handler so the test can invoke submit_result like the SDK would, and
// `createSdkMcpServer` stashes the tool list so the generator can reach the submit handler. No network,
// no real model call. We assert that an aborted run salvages the LAST submitted result instead of losing
// the whole segment, that re-submitting takes the latest, and that an abort with nothing submitted throws.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { z } from 'zod';

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }));
vi.mock('./auth', () => ({ resolveAuth: () => ({ mode: 'api', env: { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'placeholder' } }) }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: queryMock,
  tool: (name: string, description: string, inputSchema: unknown, handler: unknown) => ({ name, description, inputSchema, handler }),
  createSdkMcpServer: ({ name, version, tools }: { name: string; version: string; tools: unknown[] }) => ({ name, version, _tools: tools }),
}));

import { runAgent } from './run-agent';

const schema = z.object({ items: z.array(z.string()) });
type Arg = { prompt: string; options: any };

/** Pull the submit_result handler the SDK would call out of the in-process server the runner built. */
function submitHandler(arg: Arg): (args: unknown) => Promise<unknown> {
  const tools = arg.options.mcpServers.gtm_pipeline._tools as Array<{ name: string; handler: (a: unknown) => Promise<unknown> }>;
  const submit = tools.find((t) => t.name === 'submit_result');
  if (!submit) throw new Error('submit_result tool was not registered');
  return submit.handler;
}

beforeEach(() => {
  queryMock.mockReset();
});

describe('runAgent — hard-timeout salvage', () => {
  it('salvages the last submitted result when the agent is aborted mid-run', async () => {
    queryMock.mockImplementation((arg: Arg) => {
      async function* gen() {
        const submit = submitHandler(arg);
        await submit({ items: ['a', 'b'] }); // agent submits an early partial pool
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'partial submitted' }] } };
        arg.options.abortController.abort(); // hard-timeout kill fires...
        throw new Error('AbortError'); // ...and query() throws on abort
      }
      return gen();
    });

    const res = await runAgent({ agent: 'sdr', input: '{}', resultSchema: schema, maxTurns: 5 });
    expect(res).toEqual({ items: ['a', 'b'] }); // salvaged, not lost
  });

  it('takes the LATEST submit_result when the agent submits more than once', async () => {
    queryMock.mockImplementation((arg: Arg) => {
      async function* gen() {
        const submit = submitHandler(arg);
        await submit({ items: ['first'] });
        await submit({ items: ['first', 'second'] }); // cumulative re-submit replaces the prior
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } };
        // normal completion (no throw)
      }
      return gen();
    });

    const res = await runAgent({ agent: 'sdr', input: '{}', resultSchema: schema });
    expect(res).toEqual({ items: ['first', 'second'] });
  });

  it('salvages on a NON-abort kill (e.g. max-turns / SDK error) once something was submitted', async () => {
    queryMock.mockImplementation((arg: Arg) => {
      async function* gen() {
        const submit = submitHandler(arg);
        await submit({ items: ['salvage-me'] });
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'submitted then died' }] } };
        throw new Error('error_max_turns'); // NOT an abort — the SDK loop errored
      }
      return gen();
    });

    const res = await runAgent({ agent: 'sdr', input: '{}', resultSchema: schema });
    expect(res).toEqual({ items: ['salvage-me'] });
  });

  it('reports cumulative token usage via onUsage from the SDK result message', async () => {
    const seen: unknown[] = [];
    queryMock.mockImplementation((arg: Arg) => {
      async function* gen() {
        const submit = submitHandler(arg);
        await submit({ items: ['x'] });
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } };
        yield { type: 'result', subtype: 'success', usage: { input_tokens: 120, output_tokens: 40, cache_creation_input_tokens: 8, cache_read_input_tokens: 3 } };
      }
      return gen();
    });

    await runAgent({ agent: 'sdr', input: '{}', resultSchema: schema, onUsage: (u) => seen.push(u) });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({ inputTokens: 120, outputTokens: 40, cacheCreationTokens: 8, cacheReadTokens: 3 });
  });

  it('throws (no salvage) when aborted before anything was submitted', async () => {
    queryMock.mockImplementation((arg: Arg) => {
      async function* gen() {
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'still thinking' }] } };
        arg.options.abortController.abort();
        throw new Error('AbortError');
      }
      return gen();
    });

    await expect(runAgent({ agent: 'sdr', input: '{}', resultSchema: schema })).rejects.toThrow(/no submitted result/);
  });
});

// The guardrails must run on every tool call. The SDK auto-approves names in `allowedTools` without calling
// canUseTool, so runAgent registers a PreToolUse hook; these tests call that hook the way the SDK would.
describe('runAgent — PreToolUse guard hook', () => {
  type HookOut = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
  async function capturedHook(allowed: string[]): Promise<(name: string, input: unknown) => Promise<HookOut>> {
    let options: any;
    queryMock.mockImplementation((arg: Arg) => {
      options = arg.options;
      async function* gen() {
        await submitHandler(arg)({ items: [] });
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } };
      }
      return gen();
    });
    await runAgent({ agent: 'sdr', input: '{}', resultSchema: schema, allowedToolNames: allowed });
    const hook = options.hooks?.PreToolUse?.[0]?.hooks?.[0];
    expect(typeof hook, 'runAgent must register a PreToolUse hook').toBe('function');
    expect(options.allowedTools).toEqual(expect.arrayContaining(allowed));
    return (name, input) =>
      hook({ hook_event_name: 'PreToolUse', tool_name: name, tool_input: input, tool_use_id: 't1' }, 't1', { signal: new AbortController().signal });
  }

  it('denies a send-shaped tool even though it is allowlisted', async () => {
    const call = await capturedHook(['mcp__gtm_pipeline__gmail_send_message']);
    const out = await call('mcp__gtm_pipeline__gmail_send_message', {});
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it('denies a WebFetch to a private address and allows a public one', async () => {
    const call = await capturedHook(['WebFetch']);
    expect((await call('WebFetch', { url: 'http://[::ffff:169.254.169.254]/latest/meta-data/' })).hookSpecificOutput?.permissionDecision).toBe('deny');
    expect((await call('WebFetch', { url: 'https://northwind.example/news' })).hookSpecificOutput).toBeUndefined();
  });

  it('denies a tool that is not allowlisted', async () => {
    const call = await capturedHook(['WebSearch']);
    expect((await call('Bash', { command: 'ls' })).hookSpecificOutput?.permissionDecision).toBe('deny');
  });
});

describe('runAgent — PostToolUse observer (onToolUse)', () => {
  it('registers no PostToolUse hook unless asked', async () => {
    let options: any;
    queryMock.mockImplementation((arg: Arg) => {
      options = arg.options;
      async function* gen() {
        await submitHandler(arg)({ items: [] });
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } };
      }
      return gen();
    });
    await runAgent({ agent: 'qa', input: '{}', resultSchema: schema });
    expect(options.hooks.PostToolUse).toBeUndefined();
  });

  it('reports each completed tool call and returns no decision', async () => {
    let options: any;
    queryMock.mockImplementation((arg: Arg) => {
      options = arg.options;
      async function* gen() {
        await submitHandler(arg)({ items: [] });
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } };
      }
      return gen();
    });
    const seen: Array<[string, unknown]> = [];
    await runAgent({ agent: 'qa', input: '{}', resultSchema: schema, allowedToolNames: ['WebFetch'], onToolUse: (n, i) => seen.push([n, i]) });
    const hook = options.hooks.PostToolUse[0].hooks[0];
    const out = await hook({ hook_event_name: 'PostToolUse', tool_name: 'WebFetch', tool_input: { url: 'https://northwind.example/news' }, tool_response: 'page', tool_use_id: 't1' }, 't1', { signal: new AbortController().signal });
    expect(out).toEqual({});
    expect(seen).toEqual([['WebFetch', { url: 'https://northwind.example/news' }]]);
  });
});
