#!/usr/bin/env python3
import argparse
import fnmatch
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

DEFAULT_DENYLIST = Path.home() / ".config" / "release-sweep" / "denylist.txt"

NOTE_FILES = {
    "notes.md", "note.md", "todo.md", "progress.md", "backlog.md", "handoff.md",
    "build_plan.md", "build-plan.md", "build_prompt.md", "build-prompt.md",
    "decisions.md", "scratch.md",
}
FORBIDDEN_DIRS = {".claude", ".cursor", ".windsurf"}
FORBIDDEN_FILES = {".cursorrules", ".cursorignore", ".windsurfrules"}
ENV_OK = {".env.example", ".env.sample", ".env.template", ".dev.vars.example"}
FILE_EXT_TLDS = {
    "png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "js", "mjs", "cjs", "ts", "tsx",
    "css", "json", "md", "html", "py", "rs", "toml", "yml", "yaml", "txt", "lock",
}
ALLOWED_EMAILS = {"git@github.com", "noreply@github.com", "noreply@anthropic.com"}
ALLOWED_EMAIL_DOMAINS = {"example.com", "example.org", "example.net", "users.noreply.github.com"}
RESERVED_TLDS = {"example", "test", "invalid", "localhost", "local"}

EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.([A-Za-z]{2,})")
PHONE_RE = re.compile(r"(?<![\w.-])(?:\+?1[ .-]?)?\(?([2-9]\d{2})\)?[ .-](\d{3})[ .-]\d{4}(?![\w-])")
MARKER_RE = re.compile(r"\b(" + "|".join(["TO" + "DO", "FIX" + "ME", "HA" + "CK"]) + r")\b")

IN_CI = os.environ.get("CI", "").lower() == "true"


class Allow:
    def __init__(self, root):
        self.paths, self.emails, self.terms, self.files = [], set(), set(), set()
        f = root / ".sweepallow"
        if not f.exists():
            return
        for raw in f.read_text().splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or ":" not in line:
                continue
            kind, value = (s.strip() for s in line.split(":", 1))
            if kind == "path":
                self.paths.append(value)
            elif kind == "email":
                self.emails.add(value.lower())
            elif kind == "term":
                self.terms.add(value.lower())
            elif kind == "file":
                self.files.add(value)

    def path_exempt(self, path):
        return any(fnmatch.fnmatch(path, g) for g in self.paths)


def load_denylist(arg):
    text = None
    if arg:
        text = Path(arg).expanduser().read_text()
    elif os.environ.get("SWEEP_DENYLIST_FILE"):
        text = Path(os.environ["SWEEP_DENYLIST_FILE"]).expanduser().read_text()
    elif os.environ.get("SWEEP_DENYLIST", "").strip():
        text = os.environ["SWEEP_DENYLIST"]
    elif DEFAULT_DENYLIST.exists():
        text = DEFAULT_DENYLIST.read_text()
    if text is None:
        return None
    terms = []
    for raw in text.splitlines():
        term = raw.strip()
        if not term or term.startswith("#"):
            continue
        if len(term) >= 6 or not re.fullmatch(r"[\w-]+", term):
            pattern = re.compile(re.escape(term), re.IGNORECASE)
        else:
            pattern = re.compile(r"(?<![a-z0-9])(?i:" + re.escape(term) + r")(?![a-z0-9])")
        terms.append((term, pattern))
    return terms


def git(root, *args):
    return subprocess.run(["git", "-C", str(root), *args], capture_output=True, text=True)


def tracked_files(root):
    out = git(root, "ls-files", "-z", "--cached")
    if out.returncode != 0:
        sys.exit("sweep: not a git repository")
    return [p for p in out.stdout.split("\0") if p]


def is_noreply(email):
    email = email.lower()
    return email.endswith("@users.noreply.github.com") or email in ALLOWED_EMAILS


def main():
    ap = argparse.ArgumentParser(
        description="Block a commit, push or build that would publish personal or internal material."
    )
    ap.add_argument("--denylist", help="file of terms that must never appear (kept outside the repo)")
    ap.add_argument("--stage", choices=["pre-commit", "pre-push", "ci", "manual"], default="manual")
    ap.add_argument("--no-gitleaks", action="store_true", help="skip gitleaks (CI runs it separately)")
    args = ap.parse_args()

    root = Path(git(Path.cwd(), "rev-parse", "--show-toplevel").stdout.strip() or ".")
    allow = Allow(root)
    findings = []

    def add(check, where, msg):
        findings.append((check, where, msg))

    denylist = load_denylist(args.denylist)
    if denylist is None:
        if IN_CI and os.environ.get("GITHUB_EVENT_NAME") == "pull_request":
            print("sweep: no denylist available to this pull request; skipping the denylist check")
        else:
            add("denylist", "-", f"no denylist found; create {DEFAULT_DENYLIST} or set SWEEP_DENYLIST")
        denylist = []
    denylist = [(t, p) for t, p in denylist if t.lower() not in allow.terms]

    def deny_label(i, term):
        return f"denylisted term #{i + 1}" if IN_CI else f"denylisted term '{term}'"

    files = tracked_files(root)
    names = {Path(p).name for p in files if "/" not in p}

    for req in ("README.md", "AGENTS.md"):
        if req not in names:
            add("required", req, "missing at the repo root")
    if not any(n.upper().startswith("LICENSE") for n in names):
        add("required", "LICENSE", "missing at the repo root")

    for path in files:
        parts = Path(path).parts
        base = parts[-1]
        low = base.lower()
        if any(d in FORBIDDEN_DIRS for d in parts[:-1]):
            add("agent-files", path, "agent or editor folder must not be published")
        if base in FORBIDDEN_FILES:
            add("agent-files", path, "editor rules file must not be published")
        if low in NOTE_FILES and path not in allow.files and base not in allow.files:
            add("notes", path, "internal notes file must not be published")
        if (low == ".env" or low.startswith(".env.") or low == ".dev.vars") and low not in ENV_OK:
            add("env", path, "environment file must not be published")
        if base == "CLAUDE.md":
            body = (root / path).read_text(errors="replace").strip() if (root / path).exists() else ""
            if body != "@AGENTS.md":
                add("agent-files", path, "CLAUDE.md may only contain the line @AGENTS.md")
        for i, (term, pat) in enumerate(denylist):
            if pat.search(path):
                add("denylist", path, deny_label(i, term) + " in the file path")

        full = root / path
        if not full.is_file() or full.stat().st_size > 10_000_000:
            continue
        data = full.read_bytes()
        if b"\0" in data[:8192]:
            continue
        text = data.decode("utf-8", errors="replace")
        exempt = allow.path_exempt(path) or path in (".sweepallow",)
        for n, line in enumerate(text.splitlines(), 1):
            where = f"{path}:{n}"
            for i, (term, pat) in enumerate(denylist):
                if pat.search(line):
                    add("denylist", where, deny_label(i, term))
            if exempt:
                continue
            for m in EMAIL_RE.finditer(line):
                email = m.group(0).lower()
                domain = email.split("@", 1)[1]
                if m.group(1).lower() in FILE_EXT_TLDS or is_noreply(email):
                    continue
                if email in allow.emails or domain.rsplit(".", 1)[-1] in RESERVED_TLDS:
                    continue
                if any(domain == d or domain.endswith("." + d) for d in ALLOWED_EMAIL_DOMAINS):
                    continue
                add("email", where, "email address" if IN_CI else f"email address {email}")
            for m in PHONE_RE.finditer(line):
                if m.group(2) == "555":
                    continue
                add("phone", where, "phone number")
            if MARKER_RE.search(line):
                add("marker", where, "to-do marker")

    if (root / ".git").exists():
        log = git(root, "log", "--all", "--format=%ae%n%ce")
        bad = sorted({e for e in log.stdout.split() if e and not is_noreply(e)})
        for e in bad:
            add("git-author", "history", "commit by a non-noreply address" if IN_CI else f"commit by {e}")
        if not IN_CI and args.stage in ("pre-commit", "manual"):
            me = git(root, "config", "user.email").stdout.strip()
            if me and not is_noreply(me):
                add("git-author", "git config", f"user.email is {me}; use your GitHub noreply address")

    if not args.no_gitleaks:
        if shutil.which("gitleaks") is None:
            add("gitleaks", "-", "gitleaks is not installed (brew install gitleaks)")
        else:
            cmd = ["gitleaks", "git", str(root), "--no-banner", "--redact"]
            if args.stage == "pre-commit":
                cmd += ["--pre-commit", "--staged"]
            res = subprocess.run(cmd, capture_output=True, text=True)
            if res.returncode != 0:
                add("gitleaks", "-", "gitleaks found possible secrets; run: gitleaks git . --redact -v")

    if not findings:
        print(f"sweep: clean ({len(files)} tracked files)")
        return 0
    counts = {}
    for check, _, _ in findings:
        counts[check] = counts.get(check, 0) + 1
    summary = ", ".join(f"{k} {v}" for k, v in sorted(counts.items()))
    print(f"sweep: {len(findings)} problem(s) ({summary}); nothing may be published until these are fixed")
    for check, where, msg in findings[:300]:
        print(f"  [{check}] {where}: {msg}")
    if len(findings) > 300:
        print(f"  ... and {len(findings) - 300} more")
    return 1


if __name__ == "__main__":
    sys.exit(main())
