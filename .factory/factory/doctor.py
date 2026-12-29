"""Doctor: is this project ready for the factory? A short report for the panel.

Checks the tools, the vendored engine, the board, the lessons file, the workflows, and the
tasks the loop stopped (stalled, out of budget, blocked). Markdown by default, JSON with
`--format json`. Exit 1 when something is broken (not for warnings).

    .factory/run doctor
    .factory/run doctor --format json
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
from collections.abc import Sequence
from dataclasses import asdict, dataclass
from pathlib import Path

from factory.attempts import all_records
from factory.kanvas_sync import load_board, validate_board
from factory.lessons import LESSONS_FILE, lessons_path
from factory.lessons import load as load_lessons
from factory.loop_common import LoopError, board_path, git, project_root


@dataclass
class Check:
    name: str
    status: str  # ok | warn | fail
    detail: str


def run_checks(root: Path, board: Path | None) -> list[Check]:
    checks: list[Check] = []
    version = sys.version_info
    checks.append(Check("python", "ok" if version >= (3, 10) else "fail", f"{version.major}.{version.minor}"))
    checks.append(Check("git", "ok" if shutil.which("git") else "fail", shutil.which("git") or "not installed"))
    if git(root, "rev-parse", "--is-inside-work-tree") != "true":
        checks.append(Check("repository", "fail", f"{root} is not a git repository"))
    else:
        branch = git(root, "rev-parse", "--abbrev-ref", "HEAD") or "?"
        checks.append(Check("repository", "ok", f"on {branch}"))

    missing = [m for m in expected_modules() if not (root / ".factory" / "factory" / m).is_file()]
    if not (root / ".factory" / "factory").is_dir():
        checks.append(Check("engine", "warn", "no .factory/factory here (this is the factory repo itself?)"))
    elif missing:
        checks.append(Check("engine", "fail", "missing " + ", ".join(missing)))
    else:
        try:
            stale = [t for t in drift_safe(root) if t.startswith(".factory/")]
        except Exception:
            stale = []
        checks.append(
            Check("engine", "warn" if stale else "ok", "outdated: " + ", ".join(stale) if stale else "installed")
        )

    if board is None or not board.is_file():
        checks.append(Check("board", "fail", "no kanvas.json found"))
    else:
        try:
            errors, warnings = validate_board(load_board(board))
        except Exception as e:
            errors, warnings = [str(e)], []
        checks.append(
            Check(
                "board",
                "fail" if errors else "ok",
                "; ".join(errors) if errors else f"valid ({len(warnings)} warning(s))",
            )
        )

    if lessons_path(root).is_file():
        _, lessons, problems = load_lessons(root)
        checks.append(
            Check(
                "lessons",
                "fail" if problems else "ok",
                "; ".join(problems) if problems else f"{len(lessons)} lesson(s) in {LESSONS_FILE}",
            )
        )
    else:
        checks.append(Check("lessons", "warn", f"no {LESSONS_FILE}"))

    for workflow in ("factory-ci.yml", "factory-gate.yml"):
        present = (root / ".github" / "workflows" / workflow).is_file()
        checks.append(Check(workflow, "ok" if present else "warn", "present" if present else "missing"))

    stopped = [r for r in all_records(root) if r.get("stopped")]
    if stopped:
        detail = "; ".join(f"{r['task']}: {r['stopped']['reason']}" for r in stopped)
        checks.append(Check("stopped tasks", "warn", detail))
    else:
        checks.append(Check("stopped tasks", "ok", "none"))

    try:
        from factory.model_routing import MODEL_KEYS, load_config, sync_opencode

        config = load_config(root)
        shown = ", ".join(f"{k}={getattr(config, k) or 'default'}" for k in MODEL_KEYS)
        opencode = root / "opencode.json"
        stale = sync_opencode(root, opencode, None, check=True)[1] if opencode.is_file() else []
        if stale:
            checks.append(
                Check("models", "warn", f"{shown}; opencode.json out of sync: run model_routing sync-opencode")
            )
        else:
            checks.append(Check("models", "ok", shown))
    except Exception as e:
        checks.append(Check("models", "fail", f"invalid models configuration: {e}"))

    checks.append(_check_opencode(root))

    gh = shutil.which("gh")
    checks.append(Check("gh", "ok" if gh else "warn", gh or "not installed: PR lookups use the GitHub API token"))
    return checks


def _opencode_version(binary: str) -> str | None:
    try:
        completed = subprocess.run([binary, "--version"], capture_output=True, text=True, check=False, timeout=5)
    except (OSError, subprocess.SubprocessError):
        return None
    output = (completed.stdout + " " + completed.stderr).strip()
    match = re.search(r"(\d+\.\d+(?:\.\d+)?)", output)
    return match.group(1) if match else None


def _check_opencode(root: Path) -> Check:
    opencode_file = root / "opencode.json"
    if not opencode_file.is_file():
        return Check("opencode", "warn", "no opencode.json found")
    try:
        from factory.model_routing import opencode_config_format

        fmt = opencode_config_format(json.loads(opencode_file.read_text(encoding="utf-8")))
    except Exception as e:
        return Check("opencode", "fail", f"invalid opencode.json: {e}")

    binary = shutil.which("opencode")
    if not binary:
        return Check("opencode", "ok", f"opencode.json is {fmt}; opencode CLI not installed")
    ver = _opencode_version(binary)
    if not ver:
        return Check("opencode", "warn", f"opencode.json is {fmt}; could not read opencode --version")
    major = int(ver.split(".", 1)[0])
    expected = "v2" if major >= 2 else "v1"
    if fmt == expected:
        return Check("opencode", "ok", f"CLI {ver} matches opencode.json ({fmt})")
    return Check(
        "opencode",
        "warn",
        f"CLI {ver} does not match opencode.json ({fmt}); upgrade OpenCode or migrate opencode.json "
        "(do not mix 1.x and 2.x)",
    )


VENDORED_MODULES = (
    "__init__.py",
    "py.typed",
    "contract.py",
    "risk_gate.py",
    "kanvas_sync.py",
    "architecture.py",
    "ocr_gate.py",
    "needs_you.py",
    "loop_common.py",
    "attempts.py",
    "lessons.py",
    "recover.py",
    "review_check.py",
    "judge_check.py",
    "doctor.py",
    "feedback.py",
    "watcher.py",
    "model_routing.py",
)


def expected_modules() -> tuple[str, ...]:
    """Use bootstrap's list when running from the factory repo; fall back when vendored."""
    try:
        from factory.bootstrap import ENGINE_MODULES

        return ENGINE_MODULES
    except ModuleNotFoundError:
        return VENDORED_MODULES


def drift_safe(root: Path) -> list[str]:
    try:
        from factory.bootstrap import drift, plan_files
    except ModuleNotFoundError:
        return []
    return drift(root, plan_files(root.name))


def render(checks: Sequence[Check]) -> str:
    icon = {"ok": "OK", "warn": "WARN", "fail": "FAIL"}
    fails = sum(c.status == "fail" for c in checks)
    warns = sum(c.status == "warn" for c in checks)
    lines = [f"# Factory doctor: {fails} problem(s), {warns} warning(s)", ""]
    lines += [f"- **{icon[c.status]}** {c.name}: {c.detail}" for c in checks]
    return "\n".join(lines) + "\n"


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="factory.doctor", description=__doc__.split("\n")[0])
    parser.add_argument("--board", type=Path, help="path to kanvas.json")
    parser.add_argument("--format", choices=("markdown", "json"), default="markdown")
    args = parser.parse_args(argv)
    board = board_path(args.board)
    root = project_root(board)
    try:
        checks = run_checks(root, board)
    except (LoopError, OSError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 2
    if args.format == "json":
        print(
            json.dumps(
                {"ok": not any(c.status == "fail" for c in checks), "checks": [asdict(c) for c in checks]}, indent=2
            )
        )
    else:
        sys.stdout.write(render(checks))
    return 1 if any(c.status == "fail" for c in checks) else 0


if __name__ == "__main__":
    raise SystemExit(main())
