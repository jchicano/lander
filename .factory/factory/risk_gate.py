"""Risk gate: classify a change by how hard it is to undo.

Reads the rules in `factory.policy.json` and returns, with explicit reasons:

- `tier-1-auto`: reversible in one click (docs, tests, small refactors) -> auto-merge if CI is green.
- `tier-2-review`: reversible with cleanup -> green CI + independent second opinion (Open Code Review).
- `tier-3-human`: irreversible or sensitive (migrations, auth, security, workflows, secrets) -> human sign-off.

Use locally or in GitHub Actions:

    python -m factory.risk_gate --base origin/master
    python -m factory.risk_gate --files docs/a.md src/auth/login.py
    git diff master... | python -m factory.risk_gate --diff-file -
    python -m factory.risk_gate --base origin/master --format json --github-output "$GITHUB_OUTPUT"
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from pathlib import Path

TIERS = ("tier-1-auto", "tier-2-review", "tier-3-human")
RANK = {tier: i for i, tier in enumerate(TIERS)}
EXIT_FAIL_ON = 3


class PolicyError(ValueError):
    pass


def glob_to_regex(pattern: str) -> re.Pattern[str]:
    """Git-style glob: `**/` crosses directories; `*` and `?` do not cross `/`."""
    out: list[str] = []
    i = 0
    while i < len(pattern):
        if pattern.startswith("**/", i):
            out.append("(?:.*/)?")
            i += 3
        elif pattern.startswith("**", i):
            out.append(".*")
            i += 2
        elif pattern[i] == "*":
            out.append("[^/]*")
            i += 1
        elif pattern[i] == "?":
            out.append("[^/]")
            i += 1
        else:
            out.append(re.escape(pattern[i]))
            i += 1
    return re.compile("".join(out) + r"\Z")


@dataclass(frozen=True)
class PathRule:
    tier: str
    reason: str
    globs: tuple[str, ...]
    patterns: tuple[re.Pattern[str], ...]

    def matches(self, path: str) -> bool:
        return any(p.match(path) for p in self.patterns)


@dataclass(frozen=True)
class ContentRule:
    tier: str
    reason: str
    regex: re.Pattern[str]
    lines: str  # "added" or "removed"
    globs: tuple[re.Pattern[str], ...] = ()

    def applies_to(self, path: str) -> bool:
        return not self.globs or any(p.match(path) for p in self.globs)


@dataclass(frozen=True)
class Policy:
    default_tier: str
    deleted_min_tier: str
    tier1_max_files: int
    tier1_max_changed_lines: int
    path_rules: tuple[PathRule, ...]
    content_rules: tuple[ContentRule, ...]


def _tier(value: object, where: str) -> str:
    if value not in TIERS:
        raise PolicyError(f"{where}: tier must be one of {', '.join(TIERS)}")
    return str(value)


def _str_list(value: object, where: str) -> tuple[str, ...]:
    if not isinstance(value, list) or not value or not all(isinstance(x, str) and x for x in value):
        raise PolicyError(f"{where}: must be a non-empty list of strings")
    return tuple(value)


def _reason(rule: dict[str, object], where: str) -> str:
    reason = rule.get("reason")
    if not isinstance(reason, str) or not reason.strip():
        raise PolicyError(f"{where}: missing 'reason'")
    return reason


def parse_policy(data: object) -> Policy:
    if not isinstance(data, dict):
        raise PolicyError("the policy must be a JSON object")
    if data.get("version") != 1:
        raise PolicyError('the policy needs "version": 1')
    limits = data.get("limits", {})
    if not isinstance(limits, dict):
        raise PolicyError("'limits' must be an object")
    max_files = limits.get("tier1_max_files", 10)
    max_lines = limits.get("tier1_max_changed_lines", 300)
    for name, value in (("tier1_max_files", max_files), ("tier1_max_changed_lines", max_lines)):
        if not isinstance(value, int) or isinstance(value, bool) or value < 1:
            raise PolicyError(f"limits.{name} must be a positive integer")

    path_rules: list[PathRule] = []
    raw_paths = data.get("path_rules", [])
    if not isinstance(raw_paths, list):
        raise PolicyError("'path_rules' must be a list")
    for i, rule in enumerate(raw_paths):
        where = f"path_rules[{i}]"
        if not isinstance(rule, dict):
            raise PolicyError(f"{where}: must be an object")
        globs = _str_list(rule.get("globs"), f"{where}.globs")
        path_rules.append(
            PathRule(_tier(rule.get("tier"), where), _reason(rule, where), globs, tuple(map(glob_to_regex, globs)))
        )

    content_rules: list[ContentRule] = []
    raw_content = data.get("content_rules", [])
    if not isinstance(raw_content, list):
        raise PolicyError("'content_rules' must be a list")
    for i, rule in enumerate(raw_content):
        where = f"content_rules[{i}]"
        if not isinstance(rule, dict):
            raise PolicyError(f"{where}: must be an object")
        lines = rule.get("lines", "added")
        if lines not in ("added", "removed"):
            raise PolicyError(f"{where}.lines must be 'added' or 'removed'")
        try:
            regex = re.compile(str(rule.get("regex", "")))
        except re.error as e:
            raise PolicyError(f"{where}.regex is invalid: {e}") from None
        if not regex.pattern:
            raise PolicyError(f"{where}: missing 'regex'")
        globs = _str_list(rule["globs"], f"{where}.globs") if "globs" in rule else ()
        content_rules.append(
            ContentRule(
                _tier(rule.get("tier"), where),
                _reason(rule, where),
                regex,
                str(lines),
                tuple(map(glob_to_regex, globs)),
            )
        )

    return Policy(
        default_tier=_tier(data.get("default_tier", "tier-2-review"), "default_tier"),
        deleted_min_tier=_tier(data.get("deleted_min_tier", "tier-2-review"), "deleted_min_tier"),
        tier1_max_files=max_files,
        tier1_max_changed_lines=max_lines,
        path_rules=tuple(path_rules),
        content_rules=tuple(content_rules),
    )


def load_policy(path: Path) -> Policy:
    try:
        return parse_policy(json.loads(path.read_text(encoding="utf-8")))
    except json.JSONDecodeError as e:
        raise PolicyError(f"{path}: invalid JSON: {e}") from None


@dataclass
class FileChange:
    path: str
    status: str = "modified"  # added | modified | deleted | renamed
    old_path: str | None = None
    added: list[str] = field(default_factory=list)
    removed: list[str] = field(default_factory=list)


def _strip_prefix(raw: str) -> str | None:
    raw = raw.split("\t", 1)[0]
    if raw == "/dev/null":
        return None
    if raw.startswith('"') and raw.endswith('"'):  # git quotes paths with special characters
        raw = raw[1:-1]
    return raw[2:] if raw[:2] in ("a/", "b/") else raw


def parse_unified_diff(text: str) -> list[FileChange]:
    """Extract files, status, and added/removed lines from a `git diff`."""
    changes: list[FileChange] = []
    cur: FileChange | None = None
    in_hunk = False
    for line in text.splitlines():
        if line.startswith("diff --git "):
            in_hunk = False
            cur = FileChange(path=line.rsplit(" b/", 1)[-1])
            changes.append(cur)
        elif cur is None:
            continue
        elif line.startswith("@@"):
            in_hunk = True
        elif in_hunk and line.startswith("+"):
            cur.added.append(line[1:])
        elif in_hunk and line.startswith("-"):
            cur.removed.append(line[1:])
        elif in_hunk:
            continue
        elif line.startswith("new file mode"):
            cur.status = "added"
        elif line.startswith("deleted file mode"):
            cur.status = "deleted"
        elif line.startswith("rename from "):
            cur.status, cur.old_path = "renamed", line[len("rename from ") :]
        elif line.startswith("rename to "):
            cur.path = line[len("rename to ") :]
        elif line.startswith("--- "):
            old = _strip_prefix(line[4:])
            if old is not None and cur.status == "deleted":
                cur.path = old
        elif line.startswith("+++ "):
            new = _strip_prefix(line[4:])
            if new is not None:
                cur.path = new
    return changes


def git_changes(base: str, head: str = "HEAD", cwd: Path | None = None) -> list[FileChange]:
    cmd = ["git", "-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "-M", "--unified=0"]
    result = subprocess.run([*cmd, f"{base}...{head}"], cwd=cwd, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        raise RuntimeError(f"git diff failed: {result.stderr.strip()}")
    return parse_unified_diff(result.stdout)


@dataclass
class FileVerdict:
    path: str
    tier: str
    reasons: list[str]


@dataclass
class Verdict:
    tier: str
    reasons: list[str]
    files: list[FileVerdict]
    changed_files: int
    changed_lines: int

    @property
    def label(self) -> str:
        return f"factory:{self.tier}"

    def to_dict(self) -> dict[str, object]:
        return {
            "tier": self.tier,
            "label": self.label,
            "reasons": self.reasons,
            "changed_files": self.changed_files,
            "changed_lines": self.changed_lines,
            "files": [{"path": f.path, "tier": f.tier, "reasons": f.reasons} for f in self.files],
        }


def _max_tier(tiers: Iterable[str]) -> str:
    return max(tiers, key=RANK.__getitem__, default=TIERS[0])


def classify_file(change: FileChange, policy: Policy) -> FileVerdict:
    paths = [p for p in (change.path, change.old_path) if p]
    hits = [(r.tier, f"{r.reason}") for r in policy.path_rules if any(r.matches(p) for p in paths)]
    if not hits:
        hits = [(policy.default_tier, "no rule matches it: default_tier applies")]
    for rule in policy.content_rules:
        lines = change.added if rule.lines == "added" else change.removed
        if rule.applies_to(change.path) and any(rule.regex.search(line) for line in lines):
            hits.append((rule.tier, f"{rule.reason} ({'added' if rule.lines == 'added' else 'removed'} line)"))
    if change.status == "deleted":
        hits.append((policy.deleted_min_tier, "deleted file"))
    tier = _max_tier(t for t, _ in hits)
    reasons = sorted({reason for t, reason in hits if t == tier})
    return FileVerdict(change.path, tier, reasons)


def classify(changes: Sequence[FileChange], policy: Policy, declared_tier: str | None = None) -> Verdict:
    files = [classify_file(c, policy) for c in changes]
    lines = sum(len(c.added) + len(c.removed) for c in changes)
    if not files:
        tier, reasons = TIERS[0], ["no changes"]
    else:
        tier = _max_tier(f.tier for f in files)
        reasons = [f"{f.path}: {r}" for f in files if f.tier == tier for r in f.reasons]
    if tier == "tier-1-auto" and len(files) > policy.tier1_max_files:
        tier = "tier-2-review"
        reasons = [f"{len(files)} files exceed tier1_max_files={policy.tier1_max_files}"]
    elif tier == "tier-1-auto" and lines > policy.tier1_max_changed_lines:
        tier = "tier-2-review"
        reasons = [f"{lines} changed lines exceed tier1_max_changed_lines={policy.tier1_max_changed_lines}"]
    if declared_tier is not None and RANK[declared_tier] > RANK[tier]:
        tier, reasons = declared_tier, [f"the task contract declares {declared_tier}"]
    return Verdict(tier, reasons, files, len(files), lines)


def format_text(verdict: Verdict) -> str:
    out = [f"{verdict.tier}  ({verdict.changed_files} files, {verdict.changed_lines} lines)"]
    out += [f"  - {r}" for r in verdict.reasons]
    return "\n".join(out)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="factory.risk_gate", description=__doc__.split("\n")[0])
    parser.add_argument("--policy", type=Path, default=Path("factory.policy.json"))
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--base", help="base ref; compares base...HEAD with git")
    source.add_argument("--files", nargs="+", help="list of changed paths (no content)")
    source.add_argument("--diff-file", help="unified diff ('-' for stdin)")
    parser.add_argument("--head", default="HEAD")
    parser.add_argument("--declared-tier", choices=TIERS, help="tier from the contract; the result never goes below it")
    parser.add_argument("--format", choices=("text", "json"), default="text")
    parser.add_argument("--github-output", type=Path, help="$GITHUB_OUTPUT file to write tier and label to")
    parser.add_argument("--fail-on", choices=TIERS, help=f"exit with {EXIT_FAIL_ON} if the tier is this one or higher")
    args = parser.parse_args(argv)

    try:
        policy = load_policy(args.policy)
        if args.base:
            changes = git_changes(args.base, args.head)
        elif args.files:
            changes = [FileChange(path=p) for p in args.files]
        else:
            text = sys.stdin.read() if args.diff_file == "-" else Path(args.diff_file).read_text(encoding="utf-8")
            changes = parse_unified_diff(text)
    except (PolicyError, RuntimeError, OSError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 2

    verdict = classify(changes, policy, args.declared_tier)
    print(
        json.dumps(verdict.to_dict(), ensure_ascii=False, indent=2) if args.format == "json" else format_text(verdict)
    )
    if args.github_output:
        with args.github_output.open("a", encoding="utf-8") as fh:
            fh.write(f"tier={verdict.tier}\nlabel={verdict.label}\n")
    if args.fail_on and RANK[verdict.tier] >= RANK[args.fail_on]:
        return EXIT_FAIL_ON
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
