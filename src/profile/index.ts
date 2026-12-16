// The seller profile: everything that describes the company running the engine.
//
// A profile is a folder (GTM_PROFILE_DIR, default `profile/`) holding six files:
//   company.md     what you sell, to whom, and the proof points drafts may cite
//   audiences.md   the ideal-customer segments, their pains and their triggers
//   voice.md       tone rules and sample messages (style only, never a source of facts)
//   sourcing.json  the SDR segments and the Apollo filters each one starts from
//   scoring.json   rubric weights, dimension guidance and tier bands
//   hooks.json     the catalog of outreach angles agents tag each draft with
//
// Prompts and code read the seller's specifics only through this module, so swapping the folder
// retargets the whole engine without touching source.

import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { REPO_ROOT } from '../paths';

export const PROFILE_FILES = {
  company: 'company.md',
  audiences: 'audiences.md',
  voice: 'voice.md',
  sourcing: 'sourcing.json',
  scoring: 'scoring.json',
  hooks: 'hooks.json',
} as const;

export type ProfileFile = keyof typeof PROFILE_FILES;
export type ProfileDoc = 'company' | 'audiences' | 'voice';

type Env = Readonly<Record<string, string | undefined>>;

export class ProfileError extends Error {
  override readonly name = 'ProfileError';
}

/** Absolute path of the active profile folder. A relative GTM_PROFILE_DIR resolves from the repo root. */
export function profileDir(env: Env = process.env): string {
  const raw = env.GTM_PROFILE_DIR?.trim();
  if (!raw) return resolve(REPO_ROOT, 'profile');
  return isAbsolute(raw) ? raw : resolve(REPO_ROOT, raw);
}

export function profilePath(file: ProfileFile, env: Env = process.env): string {
  return resolve(profileDir(env), PROFILE_FILES[file]);
}

function readProfileFile(file: ProfileFile, env: Env): string {
  const path = profilePath(file, env);
  if (!existsSync(path)) {
    throw new ProfileError(`Profile file missing: ${path}. Copy profile/ as a starting point or set GTM_PROFILE_DIR.`);
  }
  return readFileSync(path, 'utf8');
}

/** The full text of one of the profile's Markdown documents, as agents receive it. */
export function readProfileDoc(doc: ProfileDoc, env: Env = process.env): string {
  return readProfileFile(doc, env);
}

// ── company.md front matter ──

export interface CompanyMeta {
  name: string;
  website?: string;
}

/**
 * Read the `---` front matter at the top of company.md. Only flat `key: value` lines are supported;
 * `name` is required because prompts refer to the seller by it.
 */
export function parseCompanyMeta(text: string, source = 'company.md'): CompanyMeta {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const fields: Record<string, string> = {};
  if (m) {
    for (const line of m[1]!.split(/\r?\n/)) {
      const kv = line.match(/^\s*([A-Za-z][\w-]*)\s*:\s*(.*?)\s*$/);
      if (kv) fields[kv[1]!.toLowerCase()] = kv[2]!.replace(/^["']|["']$/g, '');
    }
  }
  if (!fields.name) throw new ProfileError(`${source} needs front matter with a "name:" line.`);
  return { name: fields.name, ...(fields.website ? { website: fields.website } : {}) };
}

export function loadCompanyMeta(env: Env = process.env): CompanyMeta {
  return parseCompanyMeta(readProfileFile('company', env), profilePath('company', env));
}

// ── sourcing.json ──

const words = z.array(z.string().trim().min(1));

export const SizeFloorSchema = z.object({
  /** Accounts with a known headcount below this are excluded at sourcing and held to tier C at scoring. 0 = off. */
  minEmployees: z.number().int().min(0),
  /** Limit the floor to accounts whose vertical contains one of these words. Omit to cover the whole segment. */
  verticalKeywords: words.optional(),
  /** Accounts whose vertical contains one of these words are never held back, even if verticalKeywords match. */
  exceptVerticalKeywords: words.optional(),
  /** One sentence shown to the SDR and AE explaining why these accounts are out. */
  reason: z.string().trim().min(1),
});
export type SizeFloor = z.infer<typeof SizeFloorSchema>;

export const SegmentSchema = z.object({
  /** Stable machine key, stamped on every contact this segment sources. */
  key: z.string().regex(/^[a-z][a-z0-9_]*$/, 'segment key must be lower_snake_case'),
  /** Human label used in logs and the SDR's role line. */
  label: z.string().trim().min(1),
  /** The brief the SDR for this segment works from: who is in scope and who belongs to another segment. */
  focus: z.string().trim().min(1),
  /** Industries the SDR should cover. */
  industries: words.min(1),
  /** How many candidates the SDR aims to source per run. */
  targetCount: z.number().int().positive().default(30),
  /** Whether audiences.md is sent to this segment's agents. Turn off for a segment it never describes. */
  useAudiencesDoc: z.boolean().default(true),
  sizeFloor: SizeFloorSchema.optional(),
});
export type Segment = z.infer<typeof SegmentSchema>;

export const ApolloFiltersSchema = z.object({
  personTitles: words.default([]),
  personSeniorities: words.default([]),
  personLocations: words.default([]),
  organizationLocations: words.default([]),
  /** Apollo employee ranges, e.g. "51,200". */
  employeeRanges: words.default([]),
  keywordTags: words.default([]),
  excludeTitles: words.default([]),
  /** Domains that are never sourced (customers, partners, competitors). Enforced in code at merge time. */
  excludeDomains: words.default([]),
});
export type ApolloFilters = z.infer<typeof ApolloFiltersSchema>;

export const SourcingSchema = z
  .object({
    apollo: ApolloFiltersSchema.default(ApolloFiltersSchema.parse({})),
    /** How many qualified leads to keep from each segment per run. */
    qualifiedPerSegment: z.number().int().positive().default(15),
    segments: z.array(SegmentSchema).min(1),
  })
  .superRefine((s, ctx) => {
    const seen = new Set<string>();
    for (const seg of s.segments) {
      if (seen.has(seg.key)) ctx.addIssue({ code: 'custom', message: `duplicate segment key "${seg.key}"` });
      seen.add(seg.key);
    }
  });
export type SourcingProfile = z.infer<typeof SourcingSchema>;

// ── scoring.json ──

export const RUBRIC_DIMENSIONS = ['icpFit', 'signalStrength', 'timing', 'reachability', 'strategicValue'] as const;
export type RubricDimension = (typeof RUBRIC_DIMENSIONS)[number];

const DimensionSchema = z.object({
  weight: z.number().int().min(0).max(100),
  label: z.string().trim().min(1),
  /** What earns points on this dimension, in the seller's terms. Shown to the AE. */
  guide: z.string().trim().min(1),
});

export const ScoringSchema = z
  .object({
    dimensions: z.object({
      icpFit: DimensionSchema,
      signalStrength: DimensionSchema,
      timing: DimensionSchema,
      reachability: DimensionSchema,
      strategicValue: DimensionSchema,
    }),
    /** Lower bound of each tier. D is everything below C. */
    tiers: z.object({
      A: z.number().int().min(1).max(100),
      B: z.number().int().min(1).max(100),
      C: z.number().int().min(1).max(100),
    }),
    /** Leads below this score are not pursued. Defaults to the B-tier floor. */
    minScoreToPursue: z.number().int().min(0).max(100).optional(),
  })
  .superRefine((s, ctx) => {
    const total = RUBRIC_DIMENSIONS.reduce((n, k) => n + s.dimensions[k].weight, 0);
    if (total !== 100) ctx.addIssue({ code: 'custom', message: `dimension weights must sum to 100 (got ${total})` });
    if (!(s.tiers.A > s.tiers.B && s.tiers.B > s.tiers.C)) {
      ctx.addIssue({ code: 'custom', message: 'tier floors must strictly descend: A > B > C' });
    }
  });
export type ScoringProfile = z.infer<typeof ScoringSchema>;

// ── hooks.json ──

/** The catch-all every unmappable angle folds onto. Always present in the catalog. */
export const FALLBACK_HOOK_ID = 'novel-angle';

export const HookSchema = z.object({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'hook id must be a lowercase hyphenated slug'),
  label: z.string().trim().min(1),
  use: z.string().trim().min(1),
});
export const HooksSchema = z.array(HookSchema).min(1);
export type HookDefinition = z.infer<typeof HookSchema>;

const FALLBACK_HOOK: HookDefinition = {
  id: FALLBACK_HOOK_ID,
  label: 'Novel Angle',
  use: 'a real fit that none of the other hooks describes; name the angle in the rationale',
};

// ── JSON loading ──

function parseJsonFile<T>(file: 'sourcing' | 'scoring' | 'hooks', schema: z.ZodType<T>, env: Env): T {
  const path = profilePath(file, env);
  let raw: unknown;
  try {
    raw = JSON.parse(readProfileFile(file, env));
  } catch (e) {
    if (e instanceof ProfileError) throw e;
    throw new ProfileError(`${path} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new ProfileError(`${path} is invalid: ${detail}`);
  }
  return parsed.data;
}

export function loadSourcing(env: Env = process.env): SourcingProfile {
  return parseJsonFile('sourcing', SourcingSchema, env);
}

export function loadScoring(env: Env = process.env): ScoringProfile {
  return parseJsonFile('scoring', ScoringSchema, env);
}

/** The hook catalog, with the fallback hook appended when the profile does not define it. */
export function loadHooks(env: Env = process.env): HookDefinition[] {
  const hooks = parseJsonFile('hooks', HooksSchema, env);
  const ids = new Set<string>();
  for (const h of hooks) {
    if (ids.has(h.id)) throw new ProfileError(`${profilePath('hooks', env)}: duplicate hook id "${h.id}"`);
    ids.add(h.id);
  }
  return ids.has(FALLBACK_HOOK_ID) ? hooks : [...hooks, FALLBACK_HOOK];
}

/**
 * Validate every profile file. Returns one message per problem; an empty list means the profile loads.
 * Used by `npm run check` so a broken profile fails before a run spends anything.
 */
export function checkProfile(env: Env = process.env): string[] {
  const problems: string[] = [];
  const attempt = (fn: () => unknown): void => {
    try {
      fn();
    } catch (e) {
      problems.push(e instanceof Error ? e.message : String(e));
    }
  };
  attempt(() => loadCompanyMeta(env));
  attempt(() => readProfileDoc('audiences', env));
  attempt(() => readProfileDoc('voice', env));
  attempt(() => loadSourcing(env));
  attempt(() => loadScoring(env));
  attempt(() => loadHooks(env));
  return problems;
}

/** True when `vertical` contains `word` as a whole word or phrase, ignoring case. */
function containsWord(vertical: string, word: string): boolean {
  const escaped = word.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  return new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`, 'i').test(vertical);
}

/**
 * Whether a segment's size floor holds an account back. Only a KNOWN headcount below the floor counts;
 * an unknown headcount is left to the agents' judgment. A floor scoped by verticalKeywords applies only
 * to accounts whose vertical names one of them, and never to one that also names an exception word.
 */
export function sizeFloorApplies(floor: SizeFloor | undefined, employeeCount: number | undefined, vertical: string | undefined): boolean {
  if (!floor || floor.minEmployees <= 0) return false;
  if (typeof employeeCount !== 'number' || !Number.isFinite(employeeCount)) return false;
  if (employeeCount >= floor.minEmployees) return false;
  const v = vertical ?? '';
  if (floor.verticalKeywords && floor.verticalKeywords.length > 0 && !floor.verticalKeywords.some((w) => containsWord(v, w))) {
    return false;
  }
  if ((floor.exceptVerticalKeywords ?? []).some((w) => containsWord(v, w))) return false;
  return true;
}
