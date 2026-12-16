// Self-directed experiments. The Analyst PROPOSES a falsifiable experiment (hypothesis + directive +
// target cell + sample target); the operator adopts
// it with the SAME gesture as any rec (`adopt X-…`); the adopted directive softly steers SDR/AE/
// Drafter allocation (preference among COMPARABLE candidates — never a bypass of qualification
// floors); this module computes the cell-vs-complement READOUT the Analyst reads back each night.
// Humans still send everything; concluding is `unadopt X-…` (early stop or on the Analyst's
// conclude recommendation).

import type { ExperimentEntry } from './types';
import { getExperimentCellStats, type ExperimentSideStats } from '../integrations/supabase';

/** What the Analyst reads per active experiment: both sides + how far along the sample is. */
export interface ExperimentReadout {
  id: string;
  hypothesis: string;
  directive: string;
  targetCell: ExperimentEntry['targetCell'];
  sampleTarget: number;
  cell: ExperimentSideStats;
  complement: ExperimentSideStats;
  /** sent-denominator progress toward sampleTarget — below it, the readout is DIRECTIONAL only. */
  sampleProgress: string;
  directional: boolean;
}

/** The ACTIVE experiments off a learnings content blob (defensive: malformed values → []). */
export function activeExperiments(content: Record<string, unknown> | null | undefined): ExperimentEntry[] {
  const raw = content?.experiments;
  if (!Array.isArray(raw)) return [];
  return (raw as ExperimentEntry[]).filter((e) => e && typeof e === 'object' && e.status === 'active');
}

/**
 * One readout per active experiment. Not a pure function of brief inputs — each experiment is a
 * windowed DB read — so it lives here (called from pipeline/brief.ts behind GTM_EXPERIMENTS), never
 * inside a CAS build callback. Best-effort per experiment: one failed read degrades that experiment
 * to a note, never blocks the others or the brief.
 */
export async function computeExperimentReadouts(
  experiments: ExperimentEntry[],
  windowDays = 30,
): Promise<{ readouts: ExperimentReadout[]; gaps: string[] }> {
  const readouts: ExperimentReadout[] = [];
  const gaps: string[] = [];
  for (const e of experiments) {
    try {
      const { cell, complement } = await getExperimentCellStats(e.targetCell ?? {}, windowDays);
      readouts.push({
        id: e.id,
        hypothesis: e.hypothesis,
        directive: e.directive,
        targetCell: e.targetCell,
        sampleTarget: e.sampleTarget,
        cell,
        complement,
        sampleProgress: `${cell.sent}/${e.sampleTarget} sent`,
        directional: cell.sent < e.sampleTarget,
      });
    } catch (err) {
      gaps.push(`experiment readout failed (${e.id}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { readouts, gaps };
}
