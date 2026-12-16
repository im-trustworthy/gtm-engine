// The nightly loop — 8 phases (plus the per-prospect PM review between QA and Stage).
//
// This is the barrel for the real phase implementations + the canonical phase order. The PM
// orchestrator (orchestrator/pipeline.ts) runs them sequentially, low concurrency.

export const PHASES = ['intake', 'source', 'qualify', 'enrich', 'draft', 'qa', 'review', 'stage', 'brief'] as const;
export type PhaseName = (typeof PHASES)[number];

export { intake } from './intake';
export { source } from './source';
export { qualify } from './qualify';
export { enrich } from './enrich';
export { draft } from './draft';
export { qa } from './qa';
export { reviewOne } from './review';
export { stage } from './stage';
export { brief } from './brief';
