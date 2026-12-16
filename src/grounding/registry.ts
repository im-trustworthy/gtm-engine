// Grounding-docs registry: every document an agent may read, and how far it may be trusted.
//
// The seller's own documents live in the profile folder (src/profile). The Apollo toolkit is generic
// product guidance shipped in `grounding/`. Agent prompts live in `prompts/<agentKey>.md`.
//
// Trust order: company.md is the proof bank, the only source of citable claims about the seller.
// audiences.md may hold figures about a prospect audience; those are citable only for a prospect in
// that same audience. Everything else is context and is never cited directly. QA checks every number
// in a draft against these two documents.
//
// This module exposes paths and metadata only; it reads no files.

import { resolve } from 'node:path';
import { REPO_ROOT } from '../paths';
import { profilePath } from '../profile/index';

export type GroundingTrust =
  | 'proof_bank' // citable figures
  | 'voice_only' // tone-matching; never mine figures from it
  | 'context' // background; subordinate to the proof bank
  | 'low_trust'; // raw or uncurated; never cite directly

export interface GroundingDoc {
  key: string;
  /** Absolute path, or a pseudo-path in parentheses for sources that are not files. */
  path: string;
  trust: GroundingTrust;
  role: string;
}

/** Apollo API mechanics for the SDR and AE: the free and paid calls and the signal-filter taxonomy. */
export const APOLLO_TOOLKIT_PATH = resolve(REPO_ROOT, 'grounding/apollo-toolkit.md');

/** The full registry for the active profile, most trusted first. */
export function groundingDocs(env: Readonly<Record<string, string | undefined>> = process.env): GroundingDoc[] {
  return [
    {
      key: 'company',
      path: profilePath('company', env),
      trust: 'proof_bank',
      role: 'What the seller offers and the proof points drafts may cite, each with its allowed confidence.',
    },
    {
      key: 'audiences',
      path: profilePath('audiences', env),
      trust: 'proof_bank',
      role: 'Ideal-customer segments, pains and triggers. Any figure here is citable only for a prospect in the same audience.',
    },
    {
      key: 'voice',
      path: profilePath('voice', env),
      trust: 'voice_only',
      role: 'Tone rules and sample messages for the drafter. Style only; no citable figures.',
    },
    {
      key: 'apollo-toolkit',
      path: APOLLO_TOOLKIT_PATH,
      trust: 'context',
      role: 'Static Apollo API primer: free People Search, the paid endpoints and the signal-filter taxonomy. The calibration playbook supersedes it where they differ.',
    },
    {
      key: 'apollo-playbook',
      path: '(db) apollo_playbook',
      trust: 'context',
      role: 'Calibration knowledge base kept in Supabase: endpoint parameters, costs and gotchas verified in practice. Injected into every agent.',
    },
    {
      key: 'meeting-transcripts',
      path: '(drive) meeting transcripts',
      trust: 'context',
      role: 'Optional recent sales-meeting transcripts from Google Drive: week-over-week context for the AE. Never citable.',
    },
  ];
}
