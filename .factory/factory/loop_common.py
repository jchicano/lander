"""Shared helpers for the loop modules: project root, state files, time, and Kanvas writes.

Runtime state lives in `.factory/state/` and evidence in `.factory/runs/`, both next to the
Kanvas board. With `KANVAS_BOARD` pointing at the main checkout, every Orca worktree reads and
writes the same state, the same way every agent writes to the same live board.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from factory.kanvas_sync import find_board, kanvas_command

TASK_ID_RE = re.compile(r"^[A-Za-z][A-Za-z0-9]*-\d+$")
AGENT = "factory"


class LoopError(ValueError):
    """A usage or state problem the command reports and exits 2 on."""


def utc_now() -> datetime:
    return datetime.now(timezone.utc).replace(microsecond=0)


def iso(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_iso(value: object) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def board_path(explicit: Path | None = None) -> Path | None:
    if explicit is not None:
        return explicit.resolve()
    try:
        return find_board().resolve()
    except Exception:
        return None


def project_root(board: Path | None) -> Path:
    return board.parent if board is not None else Path.cwd().resolve()


def state_dir(root: Path) -> Path:
    return root / ".factory" / "state"


def runs_dir(root: Path) -> Path:
    return root / ".factory" / "runs"


def check_task_id(task: str) -> str:
    if not TASK_ID_RE.match(task):
        raise LoopError(f"not a task id: {task!r} (expected something like QA-02)")
    return task.upper()


def read_json(path: Path) -> dict[str, Any] | None:
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        raise LoopError(f"cannot read {path}: {e}") from None
    if not isinstance(data, dict):
        raise LoopError(f"{path} is not a JSON object")
    return data


def write_json(path: Path, data: object) -> None:
    """Atomic write: a crash never leaves half a state file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        json.dump(data, handle, indent=2, sort_keys=True, ensure_ascii=False)
        handle.write("\n")
    os.replace(tmp, path)


def git(root: Path, *args: str) -> str | None:
    result = subprocess.run(["git", *args], cwd=root, capture_output=True, text=True, check=False)
    return result.stdout.strip() if result.returncode == 0 else None


def kanvas(board: Path, *args: str) -> tuple[bool, str]:
    """Run the project's Kanvas CLI. (ok, output)."""
    try:
        cmd = [*kanvas_command(board), *args, "--board", str(board)]
    except Exception as e:
        return False, str(e)
    result = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", check=False)
    return result.returncode == 0, (result.stdout + result.stderr).strip()


def surface(board: Path | None, task: str, reason: str, *, by: str = AGENT) -> str:
    """Make a problem visible on the Kanvas panel without anyone writing a prompt.

    On a task in progress, Kanvas `ask` marks it "waiting for the human" with the reason.
    Otherwise the reason is appended as a note. Returns a short description of what happened.
    """
    if board is None or not board.is_file():
        return "no Kanvas board: the reason was not posted"
    from factory.kanvas_sync import load_board, task_map

    try:
        current = task_map(load_board(board)).get(task)
    except Exception as e:
        return f"could not read the board: {e}"
    if current is None:
        return f"{task} is not on the board"
    if current.get("state") == "doing":
        ok, out = kanvas(board, "--as", by, "ask", task, reason)
        return f"{task} is waiting for you on the board" if ok else f"could not ask on {task}: {out}"
    ok, out = kanvas(board, "--as", by, "note", task, f"Needs you: {reason}")
    return f"note added to {task}" if ok else f"could not note {task}: {out}"
