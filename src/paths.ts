// Repo-root path resolution shared across the scaffold.
//
// SAFETY: pure path math. No I/O, no network, no agent calls.

import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url)); // .../src

/** Absolute path to the repository root (one level above /src). */
export const REPO_ROOT = resolve(here, '..');

/** Absolute path to /src. */
export const SRC_ROOT = here;
