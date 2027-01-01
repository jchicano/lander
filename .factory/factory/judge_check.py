"""Test integrity: the tests a branch touches must be able to fail, and must not be weakened.

A test that passes without the change proves nothing: either it does not exercise the
change, or it was weakened until it passed. For every test file the branch adds or
modifies, this copies the branch's version over the base commit in a throwaway worktree
and runs the project's check command there. If the check passes on the base, the branch
is rejected.

Two refinements over a plain "must fail on base" rule:

- **Characterization and test-only tasks.** When the branch changes only test files, or the
  task contract says the work is tests only, new tests are *meant* to pass on the base: they
  describe existing behavior (property tests, regression guards). The base run is then a
  warning, not a failure. Weakening is still rejected.
- **Weakened tests.** Deleted test files, removed assertions, and added skips, xfails, or
  type-checker silencers in test files are rejected, whatever the base run says.

    python -m factory.judge_check --base origin/master --command "make check"
    python -m factory.judge_check --base origin/master --command "make check" --task QA-03

Exit codes:
  0  no test files changed, every changed test fails on the base, or a test-only change
     only earned a warning
  1  the check passes on the base (and the change is not test-only), or tests were weakened
  2  the check could not be run (missing base, missing command, timeout)
"""

from __future__ import annotations

import argparse
import json
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath

from factory.kanvas_sync import extract_contract, find_board, load_board, task_id_from_pr, task_map

EXIT_REJECTED = 1
EXIT_CANNOT_CHECK = 2

TEST_DIRS = ("tests", "test", "spec", "__tests__")
TEST_NAMES = ("conftest.py",)
TEST_SUFFIXES = ("_test.py",)

ASSERTION_RE = re.compile(
    r"(^\s*assert\b|\bself\.assert\w*\(|\bexpect\(|\bassert\.\w+\(|\bassert\w*\(|\.should\b|\bpytest\.raises\()"
)
SKIP_RE = re.compile(
    r"@pytest\.mark\.(skip|skipif|xfail)\b|\bpytest\.(skip|xfail)\(|@unittest\.skip|\bskip\(|\bxit\(|\bxdescribe\("
    r"|#\s*type:\s*ignore|#\s*noqa|#\s*pragma:\s*no cover|\.only\("
)
TEST_ONLY_RE = re.compile(r"\b(tests?|testing)[\s-]+only\b|\bonly\s+(tests?|testing)\b|\bcharacteri[sz]ation\b", re.I)


class IntegrityError(ValueError):
    pass


def is_test_file(path: str) -> bool:
    parts = PurePosixPath(path).parts
    name = PurePosixPath(path).name
    return (
        any(part in TEST_DIRS for part in parts[:-1])
        or name in TEST_NAMES
        or name.startswith("test_")
        or name.endswith(TEST_SUFFIXES)
        or ".test." in name
        or ".spec." in name
    )


@dataclass(frozen=True)
class FileChange:
    status: str  # A, M, D, R, C
    path: str
    old_path: str = ""


def changed_files(base: str, head: str, repo: Path) -> list[FileChange]:
    """Files added, copied, modified, renamed, or deleted between `base` and `head`."""
    result = subprocess.run(
        ["git", "-c", "core.quotePath=false", "diff", "--name-status", "-M", f"{base}...{head}"],
        cwd=repo,
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        raise IntegrityError(f"git diff {base}...{head} failed: {result.stderr.strip()}")
    changes = []
    for line in result.stdout.splitlines():
        parts = line.split("\t")
        if len(parts) < 2:
            continue
        status = parts[0][0]
        if status in ("R", "C") and len(parts) >= 3:
            changes.append(FileChange(status, parts[2], parts[1]))
        else:
            changes.append(FileChange(status, parts[1]))
    return changes


def diff_lines(
    base: str, head: str, repo: Path, paths: Sequence[str]
) -> tuple[list[tuple[str, str]], list[tuple[str, str]]]:
    """(added, removed) lines as (path, text) for the given paths."""
    if not paths:
        return [], []
    result = subprocess.run(
        [
            "git",
            "-c",
            "core.quotePath=false",
            "diff",
            "--no-color",
            "--no-ext-diff",
            "-M",
            "--unified=0",
            f"{base}...{head}",
            "--",
            *paths,
        ],
        cwd=repo,
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        raise IntegrityError(f"git diff failed: {result.stderr.strip()}")
    added: list[tuple[str, str]] = []
    removed: list[tuple[str, str]] = []
    current = ""
    in_hunk = False
    for line in result.stdout.splitlines():
        if line.startswith("diff --git "):
            in_hunk = False
            current = line.rsplit(" b/", 1)[-1]
        elif line.startswith("@@"):
            in_hunk = True
        elif in_hunk and line.startswith("+"):
            added.append((current, line[1:]))
        elif in_hunk and line.startswith("-"):
            removed.append((current, line[1:]))
    return added, removed


def weakening(
    changes: Sequence[FileChange], added: Sequence[tuple[str, str]], removed: Sequence[tuple[str, str]]
) -> list[str]:
    """Reasons the branch weakens the tests that judge it."""
    reasons = []
    for change in changes:
        if change.status == "D" and is_test_file(change.path):
            reasons.append(f"deleted test file {change.path}")
    removed_assertions: dict[str, int] = {}
    added_assertions: dict[str, int] = {}
    for path, text in removed:
        if is_test_file(path) and ASSERTION_RE.search(text):
            removed_assertions[path] = removed_assertions.get(path, 0) + 1
    for path, text in added:
        if is_test_file(path) and ASSERTION_RE.search(text):
            added_assertions[path] = added_assertions.get(path, 0) + 1
    statuses = {c.path: c.status for c in changes}
    for path, count in sorted(removed_assertions.items()):
        if statuses.get(path) == "D":
            continue  # already reported as a deleted test file
        lost = count - added_assertions.get(path, 0)
        if lost > 0:
            reasons.append(f"{path}: {lost} assertion(s) removed")
    for path, text in added:
        if is_test_file(path) and SKIP_RE.search(text):
            reasons.append(f"{path}: skip, xfail, or silencer added: {text.strip()[:80]}")
    return reasons


@dataclass
class BaseRun:
    exit_code: int
    output: str


def run_check_on_base(repo: Path, base: str, test_files: Sequence[str], command: str, timeout: float) -> BaseRun | None:
    """Run `command` on the base commit with the branch's test files copied in.

    Returns None when the command itself could not be run (spawn error or timeout).
    """
    args = shlex.split(command)
    if not args:
        raise IntegrityError("--command is empty")
    temp = Path(tempfile.mkdtemp(prefix="factory-judge-check-"))
    worktree = temp / "base"
    try:
        added = subprocess.run(
            ["git", "worktree", "add", "--detach", str(worktree), base],
            cwd=repo,
            capture_output=True,
            text=True,
            check=False,
        )
        if added.returncode != 0:
            raise IntegrityError(f"git worktree add {base} failed: {added.stderr.strip()}")
        for relative in test_files:
            source = repo / relative
            if not source.is_file():
                continue
            target = worktree / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, target)
        try:
            result = subprocess.run(args, cwd=worktree, capture_output=True, text=True, timeout=timeout, check=False)
        except (OSError, subprocess.TimeoutExpired):
            return None
        return BaseRun(result.returncode, (result.stdout + result.stderr).strip())
    finally:
        subprocess.run(
            ["git", "worktree", "remove", "--force", str(worktree)], cwd=repo, capture_output=True, check=False
        )
        shutil.rmtree(temp, ignore_errors=True)


def contract_is_test_only(board_path: Path, task_id: str) -> bool | None:
    """True/False from the task's contract; None when the task or its contract cannot be read.

    A False result means the contract does not declare tests-only work; it must not override a
    test-only diff, which judge() still infers from the changed files when test_only is None.
    """
    try:
        task = task_map(load_board(board_path)).get(task_id.upper())
        contract = extract_contract(task) if task else None
    except Exception:  # an unreadable board must not decide the verdict; the diff still can
        return None
    if contract is None:
        return None
    text = " ".join([contract.goal, contract.output, *contract.constraints])
    return bool(TEST_ONLY_RE.search(text))


def current_branch(repo: Path) -> str:
    result = subprocess.run(
        ["git", "rev-parse", "--abbrev-ref", "HEAD"], cwd=repo, capture_output=True, text=True, check=False
    )
    return result.stdout.strip()


@dataclass
class Report:
    verdict: str  # ok | warn | fail | error
    lines: list[str] = field(default_factory=list)
    test_only: bool = False
    weakened: list[str] = field(default_factory=list)

    @property
    def exit_code(self) -> int:
        return {"ok": 0, "warn": 0, "fail": EXIT_REJECTED, "error": EXIT_CANNOT_CHECK}[self.verdict]


def judge(
    repo: Path,
    base: str,
    head: str,
    command: str,
    timeout: float,
    *,
    test_only: bool | None = None,
) -> Report:
    changes = changed_files(base, head, repo)
    touched_tests = [c for c in changes if is_test_file(c.path) or (c.old_path and is_test_file(c.old_path))]
    if not touched_tests:
        return Report("ok", ["OK: no test files changed"])
    report = Report("ok")
    report.lines.append("changed test files:\n" + "\n".join(f"  - {c.status} {c.path}" for c in touched_tests))

    paths = sorted({p for c in touched_tests for p in (c.path, c.old_path) if p})
    added, removed = diff_lines(base, head, repo, paths)
    report.weakened = weakening(touched_tests, added, removed)
    if report.weakened:
        report.verdict = "fail"
        report.lines += ["FAIL: the branch weakens the tests that judge it:", *(f"  - {r}" for r in report.weakened)]
        return report

    copied = sorted({c.path for c in touched_tests if c.status != "D"})
    if not copied:
        return report
    if test_only is None:
        test_only = all(is_test_file(c.path) for c in changes)
    report.test_only = test_only

    base_run = run_check_on_base(repo, base, copied, command, timeout)
    if base_run is None:
        report.verdict = "error"
        report.lines.append(f"error: could not run {command!r} on the base (missing command or timeout)")
    elif base_run.exit_code == 0 and test_only:
        report.verdict = "warn"
        report.lines.append(
            f"WARN: {command!r} passes on the base commit, which is expected for a test-only or "
            "characterization change; the tests describe existing behavior"
        )
    elif base_run.exit_code == 0:
        report.verdict = "fail"
        report.lines.append(
            f"FAIL: {command!r} passes on the base commit, so the changed tests do not prove the change"
        )
    else:
        report.lines.append(
            f"OK: {command!r} fails on the base (exit {base_run.exit_code}), so the changed tests prove something"
        )
    return report


MARKER = "TEST-INTEGRITY:"


def short_reason(report: Report) -> str:
    if report.weakened:
        return "the branch weakens its tests: " + "; ".join(report.weakened)[:240]
    return "the changed tests pass on the base commit, so they do not prove the change"


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="factory.judge_check", description=__doc__.split("\n")[0])
    parser.add_argument("--base", required=True, help="base ref or commit (e.g. origin/master)")
    parser.add_argument("--head", default="HEAD", help="head ref to read the test files from (default: HEAD)")
    parser.add_argument("--repo", type=Path, default=Path("."), help="git repository (default: .)")
    parser.add_argument("--command", required=True, help='check command to run on the base (e.g. "make check")')
    parser.add_argument("--timeout", type=float, default=900.0, help="seconds before the base run is inconclusive")
    parser.add_argument("--task", help="Kanvas task id; its contract decides whether the change is test-only")
    parser.add_argument("--branch", help="branch name to read the task id from (default: the current branch)")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--tests-only", action="store_true", help="treat the change as test-only (warn instead of fail)")
    mode.add_argument("--strict", action="store_true", help="never treat the change as test-only")
    parser.add_argument("--format", choices=("text", "json"), default="text")
    args = parser.parse_args(argv)
    repo = args.repo.resolve()

    test_only: bool | None = None
    source = "diff"
    if args.strict:
        test_only, source = False, "strict"
    elif args.tests_only:
        test_only, source = True, "flag"
    else:
        task_id = args.task.upper() if args.task else task_id_from_pr(args.branch or current_branch(repo))
        if task_id:
            try:
                board = find_board(repo)
            except Exception:
                board = None
            if board is not None:
                decided = contract_is_test_only(board, task_id)
                if decided is True:
                    test_only, source = True, f"contract {task_id}"

    try:
        report = judge(repo, args.base, args.head, args.command, args.timeout, test_only=test_only)
    except IntegrityError as e:
        print(f"error: {e}", file=sys.stderr)
        return EXIT_CANNOT_CHECK

    if report.verdict == "fail":
        # One short line with the reason, for anyone reading the run log from the panel.
        # In JSON mode stdout carries only the JSON document, so the marker goes to stderr.
        stream = sys.stderr if args.format == "json" else sys.stdout
        print(f"{MARKER} {short_reason(report)}", file=stream)
    if args.format == "json":
        print(
            json.dumps(
                {
                    "verdict": report.verdict,
                    "test_only": report.test_only,
                    "test_only_source": source if test_only is not None else "diff",
                    "weakened": report.weakened,
                    "messages": report.lines,
                },
                indent=2,
            )
        )
    else:
        stream = sys.stderr if report.verdict in ("fail", "error") else sys.stdout
        for line in report.lines:
            print(line, file=stream)
    return report.exit_code


if __name__ == "__main__":
    raise SystemExit(main())
