#!/usr/bin/env bash
# Runs the checks in .github/workflows/ci.yml and sweep.yml on this machine, without GitHub Actions.
#
#   scripts/ci-local.sh [commit ...]     default: HEAD
#
# Each job runs in a fresh clone of the commit, so only committed work is tested. The test job runs
# once per Node major in CI's matrix, in a clean environment; Node comes from nodejs.org, is checked
# against the published SHA-256 sums, and is cached in ${XDG_CACHE_HOME:-~/.cache}/gtm-engine/node.
# The sweep job runs scripts/sweep.py in CI mode, then gitleaks over the commit's full history.
# Needs git, curl, python3 and gitleaks (or a working Docker). Exits non-zero if any step fails.
set -uo pipefail

NODE_MAJORS=(20 22)
CHECK_KEY=ci-placeholder-not-a-real-key

ROOT=$(git rev-parse --show-toplevel) || exit 1
CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/gtm-engine/node"
WORK=$(mktemp -d "${TMPDIR:-/tmp}/gtm-ci-local.XXXXXX") || exit 1
trap 'rm -rf "$WORK"' EXIT

case "$(uname -s)" in
  Darwin) OS=darwin ;;
  Linux) OS=linux ;;
  *) echo "ci-local: unsupported OS $(uname -s)" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  arm64 | aarch64) ARCH=arm64 ;;
  x86_64) ARCH=x64 ;;
  *) echo "ci-local: unsupported CPU $(uname -m)" >&2; exit 1 ;;
esac

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1
}

INDEX="$WORK/node-index.json"
curl -fsSL --max-time 20 https://nodejs.org/dist/index.json -o "$INDEX" 2>/dev/null || rm -f "$INDEX"

node_version() {
  local major=$1 v=""
  if [ -s "$INDEX" ]; then
    v=$(python3 -I -c 'import json, sys
m = "v" + sys.argv[2] + "."
print(next((r["version"] for r in json.load(open(sys.argv[1])) if r["version"].startswith(m)), ""))' "$INDEX" "$major")
  fi
  if [ -z "$v" ]; then
    v=$(ls -d "$CACHE"/node-v"$major".*-"$OS-$ARCH" 2>/dev/null | sort -V | tail -n 1 | sed -E 's|.*/node-(v[0-9.]+)-.*|\1|')
  fi
  [ -n "$v" ] && echo "$v"
}

install_node() {
  local v=$1 name="node-$1-$OS-$ARCH" dir dl want
  dir="$CACHE/$name"
  if [ -x "$dir/bin/node" ]; then echo "$dir"; return 0; fi
  dl=$(mktemp -d "$WORK/download.XXXXXX")
  echo "  downloading $name from nodejs.org" >&2
  curl -fsSL "https://nodejs.org/dist/$v/$name.tar.gz" -o "$dl/$name.tar.gz" &&
    curl -fsSL "https://nodejs.org/dist/$v/SHASUMS256.txt" -o "$dl/SHASUMS256.txt" || return 1
  want=$(awk -v f="$name.tar.gz" '$2 == f { print $1 }' "$dl/SHASUMS256.txt")
  if [ -z "$want" ] || [ "$want" != "$(sha256 "$dl/$name.tar.gz")" ]; then
    echo "  checksum mismatch for $name.tar.gz; not using it" >&2
    return 1
  fi
  mkdir -p "$dl/x" "$CACHE" && tar -xzf "$dl/$name.tar.gz" -C "$dl/x" && mv "$dl/x/$name" "$dir" || return 1
  echo "$dir"
}

fresh_clone() {
  local sha=$1 dir=$2
  git clone -q "$ROOT" "$dir" || return 1
  if ! git -C "$dir" checkout -q --detach "$sha" 2>/dev/null; then
    git -C "$dir" fetch -q "$ROOT" "$sha" && git -C "$dir" checkout -q --detach FETCH_HEAD || return 1
  fi
}

plain() {
  awk '{ gsub(/\033\[[0-9;]*[A-Za-z]/, ""); print }' "$1"
}

step() {
  local label=$1 log
  shift
  log=$(mktemp "$WORK/step.XXXXXX")
  printf '  %-26s' "$label"
  if "$@" >"$log" 2>&1; then
    echo "ok"
    plain "$log" | grep -E '^ *(Test Files|Tests) |Self-check: ' | sed -E 's/^ */      /'
    return 0
  fi
  echo "FAIL"
  plain "$log" | tail -n 40 | sed 's/^/    | /'
  return 1
}

clean_env() {
  env -i HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" LANG="${LANG:-en_US.UTF-8}" TERM=dumb CI=true \
    PATH="$NODE_DIR/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" "$@"
}

test_job() {
  local sha=$1 major=$2 dir="$WORK/test-$2-${1:0:12}" version
  echo "test ($major)"
  version=$(node_version "$major") || { echo "  no Node $major release found (offline with nothing cached?)"; return 1; }
  NODE_DIR=$(install_node "$version") || { echo "  could not install Node $version"; return 1; }
  echo "  node $version, npm $(clean_env npm -v 2>/dev/null)"
  fresh_clone "$sha" "$dir" || { echo "  could not check out $sha"; return 1; }
  (
    cd "$dir" || exit 1
    step "npm ci" clean_env npm ci --no-audit --no-fund &&
      step "npm run typecheck" clean_env npm run typecheck &&
      step "npm test" clean_env npm test &&
      step "npm run build" clean_env npm run build &&
      step "npm run check" clean_env ANTHROPIC_API_KEY="$CHECK_KEY" npm run check
  )
}

secret_scan() {
  local sha=$1
  if command -v gitleaks >/dev/null 2>&1; then
    gitleaks git . --no-banner --redact --log-opts="--full-history $sha"
  elif docker info >/dev/null 2>&1; then
    docker run --rm -v "$PWD:/repo" ghcr.io/gitleaks/gitleaks:latest git /repo --no-banner --redact \
      --log-opts="--full-history $sha"
  else
    echo "gitleaks is not installed and Docker is not running (brew install gitleaks)"
    return 1
  fi
}

sweep_job() {
  local sha=$1 dir="$WORK/sweep-${1:0:12}"
  echo "sweep"
  fresh_clone "$sha" "$dir" || { echo "  could not check out $sha"; return 1; }
  (
    cd "$dir" || exit 1
    step "publish sweep" env CI=true python3 scripts/sweep.py --stage ci --no-gitleaks &&
      step "secret scan" secret_scan "$sha"
  )
}

if [ $# -eq 0 ]; then
  set -- HEAD
  if [ -n "$(git -C "$ROOT" status --porcelain)" ]; then
    echo "ci-local: testing the last commit; uncommitted changes are not included"
  fi
fi

status=0
start=$(date +%s)
for ref in "$@"; do
  sha=$(git -C "$ROOT" rev-parse --verify --quiet "$ref^{commit}") || { echo "ci-local: unknown commit $ref"; status=1; continue; }
  echo "ci-local: $(git -C "$ROOT" log -1 --format='%h %s' "$sha")"
  for major in "${NODE_MAJORS[@]}"; do
    test_job "$sha" "$major" || status=1
  done
  sweep_job "$sha" || status=1
done
elapsed=$(($(date +%s) - start))
if [ $status -eq 0 ]; then
  echo "ci-local: PASS in $((elapsed / 60))m $((elapsed % 60))s"
else
  echo "ci-local: FAIL in $((elapsed / 60))m $((elapsed % 60))s"
fi
exit $status
