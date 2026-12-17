// The label attribution rule: who added a `request`/`intake` label, and whether anyone outside the list
// changed the title or description since.

import { describe, it, expect } from 'vitest';
import { labelAttribution, gestureLabelNames, stateAttribution, type IssueAttribution, type IssueHistoryEntry, type HistoryPerson } from './attribution';

const OP: HistoryPerson = { id: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b', email: null };
const OP_BY_EMAIL: HistoryPerson = { id: 'some-other-id', email: 'Sam@Brightwater.example' };
const STRANGER: HistoryPerson = { id: 'not-listed', email: 'robin@elsewhere.example' };
const TRUSTED = [OP.id!, 'sam@brightwater.example'];
const ENGINE: HistoryPerson = { id: 'engine-id', email: null };
const LABEL = { id: 'lb_req', name: 'request' };

const entry = (o: Partial<IssueHistoryEntry> & { createdAt: string }): IssueHistoryEntry => ({
  actor: null, addedLabelIds: [], updatedDescription: false, descriptionEditors: [], titleChanged: false, ...o,
});
const issue = (o: Partial<IssueAttribution> = {}): IssueAttribution => ({ creator: STRANGER, labels: [LABEL], history: [], complete: true, ...o });
const addedBy = (actor: HistoryPerson | null, createdAt = '2026-01-02T00:00:00Z') => entry({ createdAt, actor, addedLabelIds: [LABEL.id] });

describe('labelAttribution', () => {
  it('accepts a label a listed operator added, by id or by email (case-insensitive)', () => {
    expect(labelAttribution(issue({ history: [addedBy(OP)] }), 'request', TRUSTED)).toEqual({ ok: true });
    expect(labelAttribution(issue({ history: [addedBy(OP_BY_EMAIL)] }), 'Request', TRUSTED)).toEqual({ ok: true });
  });

  it('refuses a label a stranger added, and one added by an integration with no user', () => {
    expect(labelAttribution(issue({ history: [addedBy(STRANGER)] }), 'request', TRUSTED)).toMatchObject({ ok: false, reason: expect.stringContaining('added by someone not in') });
    expect(labelAttribution(issue({ history: [addedBy(null)] }), 'request', TRUSTED).ok).toBe(false);
  });

  it('with no history entry adding it, the label is the creator\'s', () => {
    expect(labelAttribution(issue({ creator: OP }), 'request', TRUSTED)).toEqual({ ok: true });
    expect(labelAttribution(issue({ creator: STRANGER }), 'request', TRUSTED).ok).toBe(false);
    expect(labelAttribution(issue({ creator: null }), 'request', TRUSTED).ok).toBe(false);
  });

  it('the latest addition counts: a stranger re-adding the label after it was removed is refused', () => {
    const h = [addedBy(OP, '2026-01-01T00:00:00Z'), addedBy(STRANGER, '2026-01-05T00:00:00Z')];
    expect(labelAttribution(issue({ history: h.reverse() }), 'request', TRUSTED).ok).toBe(false); // order-independent
  });

  it('an edit by a stranger BEFORE the operator added the label is accepted (the operator saw it)', () => {
    const h = [entry({ createdAt: '2026-01-01T00:00:00Z', actor: STRANGER, updatedDescription: true, descriptionEditors: [STRANGER] }), addedBy(OP)];
    expect(labelAttribution(issue({ history: h }), 'request', TRUSTED)).toEqual({ ok: true });
  });

  it('a stranger changing the description or the title after the label is refused', () => {
    const desc = [addedBy(OP), entry({ createdAt: '2026-01-03T00:00:00Z', actor: STRANGER, updatedDescription: true, descriptionEditors: [STRANGER] })];
    const title = [addedBy(OP), entry({ createdAt: '2026-01-03T00:00:00Z', actor: STRANGER, titleChanged: true })];
    expect(labelAttribution(issue({ history: desc }), 'request', TRUSTED)).toMatchObject({ ok: false, reason: expect.stringContaining('changed after') });
    expect(labelAttribution(issue({ history: title }), 'request', TRUSTED).ok).toBe(false);
  });

  it('a merged description entry with any untrusted editor is refused, even if its actor is an operator', () => {
    const h = [addedBy(OP), entry({ createdAt: '2026-01-03T00:00:00Z', actor: OP, updatedDescription: true, descriptionEditors: [OP, STRANGER] })];
    expect(labelAttribution(issue({ history: h }), 'request', TRUSTED).ok).toBe(false);
  });

  it('edits by trusted people after the label, and unrelated changes by anyone, are fine', () => {
    const h = [
      addedBy(OP),
      entry({ createdAt: '2026-01-03T00:00:00Z', actor: OP_BY_EMAIL, updatedDescription: true, descriptionEditors: [OP_BY_EMAIL] }),
      entry({ createdAt: '2026-01-04T00:00:00Z', actor: STRANGER, addedLabelIds: ['lb_other'] }),
    ];
    expect(labelAttribution(issue({ history: h }), 'request', TRUSTED)).toEqual({ ok: true });
  });

  it('a creator-labelled ticket still checks every later edit', () => {
    const h = [entry({ createdAt: '2026-01-03T00:00:00Z', actor: STRANGER, updatedDescription: true, descriptionEditors: [STRANGER] })];
    expect(labelAttribution(issue({ creator: OP, history: h }), 'request', TRUSTED).ok).toBe(false);
  });

  it('the engine\'s own edits after the label are allowed, but the engine adding the label is not an operator adding it', () => {
    const edit = [addedBy(OP), entry({ createdAt: '2026-01-03T00:00:00Z', actor: ENGINE, updatedDescription: true, descriptionEditors: [ENGINE] })];
    expect(labelAttribution(issue({ history: edit }), 'request', TRUSTED, { engine: ['engine-id'] })).toEqual({ ok: true });
    expect(labelAttribution(issue({ history: edit }), 'request', TRUSTED).ok).toBe(false);
    expect(labelAttribution(issue({ history: [addedBy(ENGINE)] }), 'request', TRUSTED, { engine: ['engine-id'] }).ok).toBe(false);
  });

  it('an edit merged into an entry that began before the label still counts when the entry was updated after it', () => {
    const h = [
      entry({ createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-03T00:00:00Z', actor: STRANGER, updatedDescription: true, descriptionEditors: [STRANGER] }),
      addedBy(OP, '2026-01-02T00:00:00Z'),
    ];
    expect(labelAttribution(issue({ history: h }), 'request', TRUSTED).ok).toBe(false);
  });

  it('with an empty operator list nobody counts', () => {
    expect(labelAttribution(issue({ creator: OP }), 'request', []).ok).toBe(false);
  });

  it('refuses when the label is gone or the history is too long to read', () => {
    expect(labelAttribution(issue({ labels: [] }), 'request', TRUSTED)).toMatchObject({ ok: false, reason: expect.stringContaining('no longer has') });
    expect(labelAttribution(issue({ creator: OP, complete: false }), 'request', TRUSTED)).toMatchObject({ ok: false, reason: expect.stringContaining('too long') });
  });
});

describe('labelAttribution — gesture labels', () => {
  it('with checkEdits off only the adder matters', () => {
    const h = [addedBy(OP), entry({ createdAt: '2026-01-03T00:00:00Z', actor: STRANGER, updatedDescription: true, descriptionEditors: [STRANGER] })];
    expect(labelAttribution(issue({ history: h }), 'request', TRUSTED, { checkEdits: false })).toEqual({ ok: true });
    expect(labelAttribution(issue({ history: [addedBy(STRANGER)] }), 'request', TRUSTED, { checkEdits: false }).ok).toBe(false);
  });

  it('can match the label by id when its name differs', () => {
    const renamed = issue({ labels: [{ id: LABEL.id, name: 'go' }], history: [addedBy(OP)] });
    expect(labelAttribution(renamed, 'run-now', TRUSTED, { labelId: LABEL.id })).toEqual({ ok: true });
    expect(labelAttribution(renamed, 'run-now', TRUSTED).ok).toBe(false);
  });
});

describe('gestureLabelNames', () => {
  it('drops the labels the Coordinator could not attribute, lowercased', () => {
    const labels = [{ name: 'Approved' }, { name: 'hold' }, { name: 'positive' }];
    expect(gestureLabelNames({ labels })).toEqual(['approved', 'hold', 'positive']);
    expect(gestureLabelNames({ labels, unattributedLabels: ['approved'] })).toEqual(['hold', 'positive']);
  });
});

describe('stateAttribution', () => {
  const move = (actor: HistoryPerson | null, to: string, createdAt: string) => entry({ createdAt, actor, toStateName: to });

  it('the last move into the column decides, and the engine counts when passed', () => {
    expect(stateAttribution(issue({ history: [move(OP, 'Approved', '2026-01-02T00:00:00Z')] }), 'Approved', TRUSTED)).toEqual({ ok: true });
    const h = [move(OP, 'Approved', '2026-01-01T00:00:00Z'), move(STRANGER, 'approved', '2026-01-03T00:00:00Z')];
    expect(stateAttribution(issue({ history: h }), 'Approved', TRUSTED)).toMatchObject({ ok: false, reason: expect.stringContaining('moved to Approved by someone not in') });
    expect(stateAttribution(issue({ history: [move(ENGINE, 'Approved', '2026-01-02T00:00:00Z')] }), 'Approved', TRUSTED, ['engine-id'])).toEqual({ ok: true });
    expect(stateAttribution(issue({ history: [move(ENGINE, 'Approved', '2026-01-02T00:00:00Z')] }), 'Approved', TRUSTED).ok).toBe(false);
  });

  it('with no move into the column, the creator counts; a long history refuses', () => {
    expect(stateAttribution(issue({ creator: OP }), 'Approved', TRUSTED)).toEqual({ ok: true });
    expect(stateAttribution(issue({ creator: STRANGER }), 'Approved', TRUSTED).ok).toBe(false);
    expect(stateAttribution(issue({ creator: OP, complete: false }), 'Approved', TRUSTED).ok).toBe(false);
  });
});

describe('labelAttribution — engineAdds', () => {
  it('lets the engine\'s own addition count only when asked', () => {
    const h = [addedBy(ENGINE)];
    expect(labelAttribution(issue({ history: h }), 'request', TRUSTED, { checkEdits: false, engine: ['engine-id'], engineAdds: true })).toEqual({ ok: true });
    expect(labelAttribution(issue({ history: h }), 'request', TRUSTED, { checkEdits: false, engine: ['engine-id'] }).ok).toBe(false);
  });
});
