# GTM Engine: deploy image.
#
# Two stages: (1) build: install all dependencies, typecheck, and bundle the entrypoints into dist/ with
# esbuild; (2) runtime: a slim image with production dependencies, the bundled dist/, the files read at
# runtime (prompts/, grounding/, profile/), the Claude Code CLI (the Agent SDK runs it headless), and a
# ~/.claude.json that skips first-run onboarding so an unattended container never waits on a prompt.
# Runs as the non-root user `gtm`.
#
# AUTH: credentials are injected at runtime as environment variables, never baked into the image.
# GTM_AUTH_MODE=api (default) reads ANTHROPIC_API_KEY; GTM_AUTH_MODE=subscription reads
# CLAUDE_CODE_OAUTH_TOKEN. Do not add `ENV` lines for either.

# ── Stage 1: build ──────────────────────────────────────────────────────────────────────────
FROM node:22-slim AS build
WORKDIR /build

# Install dependencies from the lockfile (cached unless package*.json changes). `npm install` rather than
# `npm ci`: the lockfile lists esbuild's per-platform optional binaries, and `npm ci` fails with EBADPLATFORM
# on the ones that don't match this platform, while `npm install` skips them. The lockfile still pins
# every resolved version, so the install stays deterministic.
COPY package.json package-lock.json ./
RUN npm install --no-audit --no-fund

# Typecheck (a gate), then bundle each entrypoint to /build/dist/<name>.js (ESM, dependencies external).
COPY tsconfig.json ./
COPY src ./src
RUN npm run typecheck && npm run build

# ── Stage 2: runtime ────────────────────────────────────────────────────────────────────────
FROM node:22-slim AS runtime

# The Claude Code CLI the Agent SDK runs headless, installed globally so it is on PATH. Pinned to an exact
# version: it runs with the engine's credentials in its environment and reads untrusted Apollo, email and
# Linear content, so it must not float to whatever `latest` is on each deploy. Upgrade deliberately.
RUN npm install -g @anthropic-ai/claude-code@2.1.196 && npm cache clean --force

# Non-root user.
RUN useradd --create-home --shell /bin/bash gtm
WORKDIR /home/gtm/app

# Production dependencies only; esbuild left them external, so they load from node_modules. `npm install
# --omit=dev` rather than `npm ci` for the same EBADPLATFORM reason as the build stage.
COPY package.json package-lock.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force

# The bundled entrypoints sit in dist/, one level below the app root. src/paths.ts resolves the repo root
# as the parent of the bundle's directory, so /home/gtm/app is the root and prompts/, grounding/ and
# profile/ resolve from it. These are the only files read at runtime; docs/ is not copied.
COPY --from=build /build/dist ./dist
COPY prompts ./prompts
COPY grounding ./grounding
# The seller profile. Replace profile/ in the repo with your own, or mount one and set GTM_PROFILE_DIR.
COPY profile ./profile
# Heartbeat wrapper: render.yaml prefixes every cron command with it. With HC_PING_URL unset it only runs
# the wrapped command, so the image is safe to run anywhere.
COPY --chmod=0755 deploy/with-heartbeat.sh ./with-heartbeat.sh

# Skip the CLI's first-run onboarding so headless runs never wait for input. Permission bypass is NOT
# accepted here: agents run in the default permission mode behind the tool guard in src/agents/run-agent.ts.
RUN printf '{"hasCompletedOnboarding":true}' > /home/gtm/.claude.json \
  && chown -R gtm:gtm /home/gtm

USER gtm

# Default to the self-check so a bare `docker run` is safe (no agent calls, no network). Each Render
# service overrides this with its own command (node dist/run.js, dist/calibrate.js --scheduled, …).
CMD ["node", "dist/index.js"]
