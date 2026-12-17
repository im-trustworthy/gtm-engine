// On-demand trigger — the one always-on process. A minimal Node http server that lets the operator
// kick a run without a local machine: Linear fires a signed webhook when a ticket gets the `run-now`
// label, and an authenticated POST /trigger is the fallback. Both spawn `node dist/run.js --linear`
// (triggerSource=linear_run_now) and return 202 immediately — the HTTP request never waits for the
// ~hour-long pipeline; the child runs independently under this always-on service. Once a run starts, the
// webhook takes the `run-now` label off the ticket, so one label starts one run (orchestrator/run-now.ts).
//
// SAFETY: assertAgentAuth() refuses to start unless the GTM_AUTH_MODE credentials are valid (the
// spawned run re-checks too). The Linear path verifies the HMAC signature + a fresh timestamp; /trigger
// needs a bearer token (constant-time compared). There is NO send here — it only starts the normal
// Phase-A-default pipeline. A single-flight guard means one webhook-spawned run at a time.
//
// RESILIENCE NOTE: the child is a normal subprocess (not `detached`). On a container host a
// deploy/restart tears down the WHOLE container — which would kill a detached child too — so detaching
// buys nothing here. A run cut off mid-flight by a restart is recovered by the watchdog (stale
// run_state) + the idempotent daily run_state key, not by trying to outlive the container.

import 'dotenv/config';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { assertAgentAuth, canStartRun } from './guardrails/index';
import { RunNowLatch, clearRunNowLabel, decideRunNow, runNowAttribution, runNowMatch } from './orchestrator/run-now';
import { operatorLinearUsersFromEnv } from './config';

const PORT = Number(process.env.PORT) || 3000;
// The run entry point sits next to this file: dist/run.js in the bundle, src/run.ts under tsx
// (`npm run webhook`). Resolve from our own location so the spawn works regardless of the process cwd.
const SELF = fileURLToPath(import.meta.url);
const RUN_SCRIPT = resolve(dirname(SELF), SELF.endsWith('.ts') ? 'run.ts' : 'run.js');
const RUN_NOW_LABEL = (process.env.GTM_RUN_NOW_LABEL || 'run-now').toLowerCase();
// Optional: Linear's Issue webhook may carry only `labelIds` (UUIDs), not hydrated `labels[].name`. Set
// this to the run-now label's id to match that shape. The per-event log below reveals which shape arrives.
const RUN_NOW_LABEL_ID = process.env.GTM_RUN_NOW_LABEL_ID || '';
const MAX_SIGNATURE_AGE_MS = 60_000; // reject Linear payloads older than this (replay protection)
// Min gap between run STARTS — rate-limits rapid serial re-triggers on top of single-flight +
// the Apollo credit cap. Default 10 min is well under a full run (~1h), so a normal post-run re-trigger is
// never blocked; it only bites on rapid re-fires. Set GTM_TRIGGER_COOLDOWN_MS=0 to disable.
const TRIGGER_COOLDOWN_MS = process.env.GTM_TRIGGER_COOLDOWN_MS !== undefined ? Number(process.env.GTM_TRIGGER_COOLDOWN_MS) : 600_000;

/** One webhook-spawned run at a time. The daily run_state is idempotent on its key, but this avoids two
 *  concurrent pipelines (each with its own per-run credit budget) racing from rapid triggers. */
let runInFlight = false;
/** When the last run was spawned (epoch ms) — feeds the cooldown gate. */
let lastRunStartAt = 0;
/** Tickets whose run-now label already started a run; see orchestrator/run-now.ts. */
const runNowLatch = new RunNowLatch();

function send(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'Content-Type': 'text/plain' });
  res.end(body);
}

/** Collect the raw request body (needed verbatim for HMAC) with a hard size cap. Settles exactly once. */
function readRawBody(req: IncomingMessage, capBytes = 1_000_000): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > capBytes) {
        done(() => reject(new Error('body too large')));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => done(() => resolveBody(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', (e) => done(() => reject(e)));
  });
}

/** Constant-time equality for two strings (length-guarded). */
function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Verify Linear's HMAC-SHA256 signature (hex) of the raw body. */
function verifyLinearSignature(raw: string, signature: string | undefined): boolean {
  const secret = process.env.LINEAR_WEBHOOK_SECRET;
  if (!secret || !signature) return false;
  const expected = createHmac('sha256', secret).update(raw, 'utf8').digest('hex');
  return safeEqual(expected, signature);
}

/** Spawn the pipeline; returns false if a run is already in flight OR within the trigger cooldown. */
function spawnRun(reason: string): boolean {
  if (!canStartRun(Date.now(), runInFlight, lastRunStartAt, TRIGGER_COOLDOWN_MS)) return false;
  runInFlight = true;
  lastRunStartAt = Date.now();
  process.stderr.write(`[webhook] starting run (${reason})\n`);
  // process.execArgv carries tsx's loader flags when running from source, and nothing in the bundle.
  const child = spawn(process.execPath, [...process.execArgv, RUN_SCRIPT, '--linear'], { stdio: 'inherit' });
  child.on('exit', (code) => {
    runInFlight = false;
    process.stderr.write(`[webhook] run (${reason}) exited with code ${code}\n`);
  });
  child.on('error', (e) => {
    runInFlight = false;
    process.stderr.write(`[webhook] run (${reason}) spawn failed: ${e.message}\n`);
  });
  return true;
}

async function handleLinear(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let raw: string;
  try {
    raw = await readRawBody(req);
  } catch {
    return send(res, 413, 'payload too large');
  }
  if (!verifyLinearSignature(raw, req.headers['linear-signature'] as string | undefined)) {
    return send(res, 401, 'invalid signature');
  }
  let payload: any;
  try {
    payload = JSON.parse(raw);
  } catch {
    return send(res, 400, 'invalid json');
  }
  // Replay protection: Linear stamps webhookTimestamp (ms). Any change to the body (incl. removing the
  // timestamp) breaks the HMAC, so a valid signature guarantees the original timestamp is intact — reject
  // it once stale, and reject a signed body that carries no timestamp at all.
  const ts = Number(payload?.webhookTimestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > MAX_SIGNATURE_AGE_MS) {
    return send(res, 400, 'stale webhook');
  }
  const action = String(payload?.action ?? '');
  const m = runNowMatch(payload, RUN_NOW_LABEL, RUN_NOW_LABEL_ID);
  // Always log the label shape for Issue events so the FIRST real webhook reveals whether Linear sends
  // names or ids (→ set GTM_RUN_NOW_LABEL_ID if it's ids-only).
  if (m.isIssue) {
    process.stderr.write(`[webhook] linear Issue (action=${action}) labels=${JSON.stringify(m.names)} labelIds=${JSON.stringify(m.ids)} match=${m.matched}\n`);
  }
  // Fire only when a created/updated ticket carries the run-now label. The payload does not say which field
  // changed, so once a run starts the ticket is latched and the label is taken off: a later edit to the same
  // ticket does not start another run. Adding the label again does. A refused start (a run in flight or the
  // cooldown) leaves the label on, so the request is not lost.
  const decision = decideRunNow(m, action, runNowLatch);
  if (decision === 'ignore') return send(res, 200, 'ignored');
  if (decision === 'already-started') {
    return send(res, 200, 'a run already started from this label — remove and re-add it to run again');
  }
  // GTM_OPERATOR_LINEAR_USERS: only a listed operator's run-now label starts a run. The label is left on.
  const attributed = await runNowAttribution(m.issueId, action, RUN_NOW_LABEL, RUN_NOW_LABEL_ID, operatorLinearUsersFromEnv());
  if (!attributed.ok) {
    process.stderr.write(`[webhook] run-now on ${m.issueId || '(no id)'} not acted on: ${attributed.reason}\n`);
    return send(res, 200, `ignored: ${attributed.reason}`);
  }
  const started = spawnRun('linear');
  if (started && m.issueId) {
    runNowLatch.hold(m.issueId);
    clearRunNowLabel(m.issueId, RUN_NOW_LABEL, RUN_NOW_LABEL_ID)
      .then((r) => process.stderr.write(`[webhook] run-now label on ${m.issueId}: ${r}\n`))
      .catch((e: unknown) =>
        process.stderr.write(
          `[webhook] could not remove the run-now label from ${m.issueId} (remove it by hand; this process will not start another run from it): ${e instanceof Error ? e.message : String(e)}\n`,
        ),
      );
  }
  return send(res, 202, started ? 'run started' : 'a run is in flight or within the trigger cooldown — ignored');
}

function handleTrigger(req: IncomingMessage, res: ServerResponse): void {
  const token = process.env.GTM_TRIGGER_TOKEN;
  const auth = (req.headers['authorization'] ?? '') as string;
  if (!token || !safeEqual(auth, `Bearer ${token}`)) {
    return send(res, 401, 'unauthorized');
  }
  const started = spawnRun('trigger');
  return send(res, 202, started ? 'run started' : 'a run is in flight or within the trigger cooldown — ignored');
}

function main(): void {
  assertAgentAuth();
  if (!process.env.LINEAR_WEBHOOK_SECRET) {
    process.stderr.write('⚠ LINEAR_WEBHOOK_SECRET not set — POST /webhook/linear will reject every request (401).\n');
  }
  const server = createServer((req, res) => {
    const url = (req.url ?? '').split('?')[0];
    if (req.method === 'GET' && (url === '/' || url === '/health')) return send(res, 200, 'ok');
    if (req.method === 'POST' && url === '/webhook/linear') {
      handleLinear(req, res).catch(() => send(res, 500, 'error'));
      return;
    }
    if (req.method === 'POST' && url === '/trigger') return handleTrigger(req, res);
    return send(res, 404, 'not found');
  });
  server.listen(PORT, () => process.stderr.write(`GTM Engine webhook listening on :${PORT} (run-now label: "${RUN_NOW_LABEL}")\n`));
}

main();
