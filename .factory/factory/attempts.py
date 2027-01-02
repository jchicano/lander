"""The task loop: attempts, deterministic stall detection, time budget, and per-run evidence.

The agent (or the automation that runs it) tells the loop when an attempt starts and how it
ended. The loop keeps that state on disk, so it survives crashes and new sessions, and decides
when to stop retrying:

- **STALL**: an attempt fails with the same kind and normalized message as an earlier failed
  attempt in the current attempt window, even if other failures happened in between. Retrying
  the same thing again is not worth it.
- **BUDGET**: the task used its time (`--budget-minutes`, default 90) or its attempts
  (`--max-attempts`, default 4).
- **REWORK**: the human corrected the task twice (`--max-corrections`, default 2): a return
  from review or a correction note after work started. The second correction stops the task
  for a replan instead of starting another blind attempt. After the human decides (a new
  board reply or `attempts replan <ID>`), the correction window and attempt window start
  fresh.
- **REVIEW CAP**: each `review_check` call for the task counts an independent review round on
  the open attempt (`--max-review-rounds`, default 2). On the last allowed round, a failed
  review closes the attempt as blocked and stops the task with the findings for the human.
- **FAILED**: anything else; the next attempt gets the previous failure as feedback.

After a human correction, a passing attempt must carry `--check "<check and proof>"`: the
correction becomes a deterministic check before the task can move on.

Every stop is posted to the Kanvas board: on a task in progress it becomes a question, so the
board shows "waiting for the human" with the reason and the evidence path. Nothing needs a
prompt from you.

Each attempt leaves evidence in `.factory/runs/<TASK>/<attempt>-<time>/`: `run.json`,
the command output, and `SUMMARY.md`.

    .factory/run attempts start QA-02
    .factory/run attempts check QA-02                       # budget; exit 3 when it is spent
    .factory/run attempts record QA-02 --status failed --kind tests --message "test_total fails" --log out.txt
    .factory/run attempts record QA-02 --status passed --check "tests/test_x.py fails before the fix"
    .factory/run attempts status QA-02
    .factory/run attempts replan QA-02 --note "split the task"  # after a REWORK stop
    .factory/run attempts reset QA-02                       # after you answered on the board
    .factory/run attempts report [--format json]             # read-only summary of recorded attempts

Exit codes: 0 continue, 3 stopped (stall, budget, attempts exhausted, or rework), 2 usage or state error.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections.abc import Sequence
from datetime import datetime
from pathlib import Path
from typing import Any

from factory.loop_common import (
    LoopError,
    board_path,
    check_task_id,
    git,
    iso,
    parse_iso,
    project_root,
    read_json,
    runs_dir,
    state_dir,
    surface,
    utc_now,
    write_json,
)

DEFAULT_BUDGET_MINUTES = 90
DEFAULT_MAX_ATTEMPTS = 4
DEFAULT_MAX_CORRECTIONS = 2
DEFAULT_MAX_REVIEW_ROUNDS = 2
EXIT_STOPPED = 3
KINDS = ("tests", "lint", "types", "check", "review", "integrity", "contract", "tooling", "other")
STATUSES = ("passed", "failed", "blocked")


def attempts_path(root: Path, task: str) -> Path:
    return state_dir(root) / "attempts" / f"{task}.json"


def load_record(root: Path, task: str) -> dict[str, Any] | None:
    return read_json(attempts_path(root, task))


def save_record(root: Path, task: str, record: dict[str, Any]) -> None:
    write_json(attempts_path(root, task), record)


def signature(kind: str, message: str) -> str:
    """What makes two failures 'the same': the kind plus the message without numbers, timings,
    or addresses, case-folded and whitespace-collapsed."""
    text = message.strip().splitlines()[0] if message.strip() else ""
    text = re.sub(r"0x[0-9a-fA-F]+", "0x", text)
    text = re.sub(r"\d+(\.\d+)?", "#", text)
    text = re.sub(r"\s+", " ", text).strip().lower()
    return f"{kind}|{text[:240]}"


def new_record(
    task: str,
    budget_minutes: int,
    max_attempts: int,
    max_corrections: int = DEFAULT_MAX_CORRECTIONS,
    max_review_rounds: int = DEFAULT_MAX_REVIEW_ROUNDS,
) -> dict[str, Any]:
    return {
        "task": task,
        "budget_minutes": budget_minutes,
        "max_attempts": max_attempts,
        "max_corrections": max_corrections,
        "max_review_rounds": max_review_rounds,
        "first_started_at": None,
        "attempts": [],
        "corrections": [],
        "correction_window_start": 0,
        "stopped": None,
    }


def window_attempts(record: dict[str, Any]) -> list[dict[str, Any]]:
    """Attempts since the last human unblock: the budget and the attempt limit count only these."""
    start = int(record.get("window_start", 0) or 0)
    return list(record["attempts"][start:])


def max_corrections(record: dict[str, Any]) -> int:
    return int(record.get("max_corrections", DEFAULT_MAX_CORRECTIONS) or DEFAULT_MAX_CORRECTIONS)


def max_review_rounds(record: dict[str, Any]) -> int:
    return int(record.get("max_review_rounds", DEFAULT_MAX_REVIEW_ROUNDS) or DEFAULT_MAX_REVIEW_ROUNDS)


def correction_count(record: dict[str, Any]) -> int:
    """Human corrections since the last replan: the rework limit counts only these."""
    events = record.get("corrections")
    total = len(events) if isinstance(events, list) else 0
    start = int(record.get("correction_window_start", 0) or 0)
    return max(0, total - start)


def pending_check(record: dict[str, Any]) -> dict[str, Any] | None:
    pending = record.get("correction_pending")
    return pending if isinstance(pending, dict) else None


def mark_delivered(root: Path, task: str) -> bool:
    """Remember that the task was handed over for review, so a later return counts as a correction
    even when the watcher snapshot is not running (for example inside T3 native workflows)."""
    record = load_record(root, task.upper())
    if record is None:
        return False
    record["delivered"] = True
    record["return_handled"] = False
    save_record(root, task.upper(), record)
    return True


def used_seconds(record: dict[str, Any], now: datetime) -> float:
    total = 0.0
    for attempt in window_attempts(record):
        start = parse_iso(attempt.get("started_at"))
        end = parse_iso(attempt.get("ended_at")) or now
        if start is not None:
            total += max(0.0, (end - start).total_seconds())
    return total


def open_attempt(record: dict[str, Any]) -> dict[str, Any] | None:
    attempts = record["attempts"]
    return attempts[-1] if attempts and attempts[-1].get("ended_at") is None else None


def budget_state(record: dict[str, Any], now: datetime) -> tuple[bool, str]:
    budget = int(record.get("budget_minutes", DEFAULT_BUDGET_MINUTES)) * 60
    used = used_seconds(record, now)
    if budget > 0 and used >= budget:
        return True, f"time budget spent: {used / 60:.0f} of {budget // 60} minutes"
    return False, f"{used / 60:.0f} of {budget // 60} minutes used" if budget > 0 else "no time budget"


def run_folder(root: Path, task: str, number: int, started: datetime) -> Path:
    return runs_dir(root) / task / f"a{number}-{started.strftime('%Y%m%dT%H%M%SZ')}"


def write_summary(folder: Path, run: dict[str, Any]) -> None:
    lines = [
        f"# {run['task']} attempt {run['attempt']}: {run['status']}",
        "",
        f"- Started: {run['started_at']}",
        f"- Ended: {run.get('ended_at') or 'still running'}",
        f"- Duration: {run.get('duration_seconds', 0) / 60:.1f} min",
        f"- Branch: {run.get('branch') or 'unknown'} @ {run.get('head') or 'unknown'}",
        f"- Kind: {run.get('kind') or '-'}",
        f"- Decision: {run.get('decision') or '-'}",
        f"- Model: {run.get('model') or 'OpenCode default'}",
        f"- Review rounds: {run.get('review_rounds', 0)}",
        "",
        "## Message",
        "",
        run.get("message") or "(none)",
    ]
    if run.get("previous_failure"):
        lines += ["", "## Previous failure (feedback for this attempt)", "", run["previous_failure"]]
    if run.get("check"):
        lines += ["", "## Check added or verified", "", str(run["check"])]
    if run.get("log"):
        lines += ["", "## Output", "", "See `output.log` in this folder."]
    (folder / "SUMMARY.md").write_text("\n".join(lines) + "\n", encoding="utf-8")


def evidence_link(root: Path, folder: Path) -> str:
    try:
        return str(folder.relative_to(root))
    except ValueError:
        return str(folder)


def stop(
    root: Path, board: Path | None, task: str, record: dict[str, Any], decision: str, reason: str, now: datetime
) -> tuple[int, dict[str, Any]]:
    last = record["attempts"][-1] if record["attempts"] else None
    evidence = last.get("evidence") if last else None
    full = f"{reason}. Evidence: {evidence}" if evidence else reason
    posted = surface(board, task, full) if board is not None else "not posted"
    record["stopped"] = {"decision": decision, "reason": full, "at": iso(now), "posted": posted}
    save_record(root, task, record)
    return EXIT_STOPPED, {"decision": decision, "reason": full, "posted": posted, "evidence": evidence}


def start(
    root: Path,
    board: Path | None,
    task: str,
    budget_minutes: int,
    max_attempts: int,
    now: datetime,
    model: str | None = None,
    max_corrections_limit: int = DEFAULT_MAX_CORRECTIONS,
    max_review_rounds_limit: int = DEFAULT_MAX_REVIEW_ROUNDS,
) -> tuple[int, dict[str, Any]]:
    record = load_record(root, task) or new_record(
        task, budget_minutes, max_attempts, max_corrections_limit, max_review_rounds_limit
    )
    if record.get("stopped"):
        return EXIT_STOPPED, {"decision": record["stopped"]["decision"], "reason": record["stopped"]["reason"]}
    current = open_attempt(record)
    if current is not None:
        # A previous session started this attempt and never recorded its end: it crashed.
        current["resumed"] = int(current.get("resumed", 0)) + 1
        if model:
            current["model"] = model
        record["resume_after_replan"] = False
        save_record(root, task, record)
        result: dict[str, Any] = {
            "decision": "resume",
            "attempt": current["number"],
            "evidence": current["evidence"],
            "model": current.get("model"),
        }
        if pending_check(record):
            result["needs_check"] = True
        return 0, result
    spent, detail = budget_state(record, now)
    if spent:
        return stop(root, board, task, record, "budget", f"BUDGET: {detail}", now)
    if len(window_attempts(record)) >= int(record.get("max_attempts", DEFAULT_MAX_ATTEMPTS)):
        used = len(window_attempts(record))
        return stop(root, board, task, record, "attempts", f"BUDGET: {used} attempts used", now)
    number = len(record["attempts"]) + 1
    folder = run_folder(root, task, number, now)
    folder.mkdir(parents=True, exist_ok=True)
    previous = next((a for a in reversed(record["attempts"]) if a.get("status") != "passed"), None)
    attempt = {
        "number": number,
        "started_at": iso(now),
        "ended_at": None,
        "status": "running",
        "evidence": evidence_link(root, folder),
        "branch": git(root, "rev-parse", "--abbrev-ref", "HEAD"),
        "head": git(root, "rev-parse", "--short", "HEAD"),
        "previous_failure": previous.get("message") if previous else None,
        "review_rounds": 0,
    }
    if model:
        attempt["model"] = model
    record["attempts"].append(attempt)
    record["first_started_at"] = record.get("first_started_at") or iso(now)
    record["resume_after_replan"] = False
    save_record(root, task, record)
    run = {"task": task, "attempt": number, "status": "running", **attempt}
    write_json(folder / "run.json", run)
    write_summary(folder, run)
    result = {
        "decision": "start",
        "attempt": number,
        "evidence": attempt["evidence"],
        "previous_failure": attempt["previous_failure"],
        "budget": detail,
        "model": attempt.get("model"),
    }
    if pending_check(record):
        result["needs_check"] = True
    return 0, result


def record_result(
    root: Path,
    board: Path | None,
    task: str,
    status: str,
    kind: str,
    message: str,
    log: Path | None,
    now: datetime,
    model: str | None = None,
    check: str | None = None,
) -> tuple[int, dict[str, Any]]:
    record = load_record(root, task)
    if record is None:
        raise LoopError(f"no attempt started for {task}: run 'attempts start {task}' first")
    current = open_attempt(record)
    if current is None:
        raise LoopError(f"no open attempt for {task}: run 'attempts start {task}' first")
    if status == "passed" and pending_check(record) and not (check or "").strip():
        raise LoopError(
            f"{task} has a pending human correction: use the correct skill, add a check that fails on the old "
            'behavior, and pass --check "<what enforces it and how you proved it>"'
        )
    started = parse_iso(current["started_at"]) or now
    current.update(
        ended_at=iso(now),
        status=status,
        kind=kind if status != "passed" else None,
        message=message,
        duration_seconds=round(max(0.0, (now - started).total_seconds())),
        head=git(root, "rev-parse", "--short", "HEAD") or current.get("head"),
    )
    if model:
        current["model"] = model
    if check and check.strip():
        current["check"] = check.strip()
    folder = root / current["evidence"]
    folder.mkdir(parents=True, exist_ok=True)
    if log is not None:
        (folder / "output.log").write_text(log.read_text(encoding="utf-8", errors="replace"), encoding="utf-8")
        current["log"] = "output.log"

    decision = "continue"
    reason = ""
    if status == "passed":
        decision = "passed"
    elif status == "blocked":
        decision, reason = "blocked", f"BLOCKED: {message or 'the agent needs a decision'}"
    else:
        sig = signature(kind, message)
        current["signature"] = sig
        spent, detail = budget_state(record, now)
        window = window_attempts(record)
        earlier = [
            item
            for item in window[:-1]
            if isinstance(item, dict) and item.get("status") == "failed" and item.get("signature") == sig
        ]
        if earlier:
            decision = "stall"
            reason = f"STALL: the same failure happened again in this attempt window ({kind}: {message.strip()[:200]})"
        elif spent:
            decision, reason = "budget", f"BUDGET: {detail}"
        elif len(window) >= int(record.get("max_attempts", DEFAULT_MAX_ATTEMPTS)):
            decision = "attempts"
            reason = f"BUDGET: {len(window)} attempts failed"
        else:
            reason = f"attempt {current['number']} failed; the next attempt gets this failure as feedback"

    current["decision"] = decision
    if decision == "passed":
        record["correction_pending"] = None
    save_record(root, task, record)
    if status == "failed":
        # Lessons are captured from evidence, never written free-form; a broken lessons file never
        # breaks the loop.
        try:
            from factory.lessons import capture

            capture(root, task, kind, message, str(current["evidence"]), now.strftime("%Y-%m-%d"))
        except (LoopError, OSError, ValueError):
            pass
    run = {"task": task, "attempt": current["number"], **current}
    write_json(folder / "run.json", run)
    write_summary(folder, run)

    if decision in STOP_DECISIONS and decision != "replan":
        code, result = stop(root, board, task, record, decision, reason, now)
        result["evidence"] = current["evidence"]
        return code, result
    if decision == "passed":
        record["stopped"] = None
        save_record(root, task, record)
    return 0, {"decision": decision, "attempt": current["number"], "evidence": current["evidence"], "reason": reason}


def check(root: Path, board: Path | None, task: str, now: datetime) -> tuple[int, dict[str, Any]]:
    record = load_record(root, task)
    if record is None:
        return 0, {"decision": "continue", "reason": "no attempt recorded yet"}
    if record.get("stopped"):
        return EXIT_STOPPED, {"decision": record["stopped"]["decision"], "reason": record["stopped"]["reason"]}
    spent, detail = budget_state(record, now)
    if spent:
        return stop(root, board, task, record, "budget", f"BUDGET: {detail}", now)
    return 0, {"decision": "continue", "reason": detail}


def status(root: Path, task: str, now: datetime) -> dict[str, Any]:
    record = load_record(root, task)
    if record is None:
        return {"task": task, "attempts": 0, "decision": "not started"}
    _, detail = budget_state(record, now)
    last = record["attempts"][-1] if record["attempts"] else {}
    return {
        "task": task,
        "attempts": len(record["attempts"]),
        "last_status": last.get("status"),
        "decision": record["stopped"]["decision"] if record.get("stopped") else last.get("decision", "running"),
        "reason": record["stopped"]["reason"] if record.get("stopped") else "",
        "budget": detail,
        "evidence": last.get("evidence"),
        "corrections": correction_count(record),
        "max_corrections": max_corrections(record),
        "max_review_rounds": max_review_rounds(record),
        "review_rounds": int(last.get("review_rounds", 0) or 0),
        "needs_check": bool(pending_check(record)),
        "history": [
            {
                k: a.get(k)
                for k in (
                    "number",
                    "status",
                    "kind",
                    "decision",
                    "message",
                    "evidence",
                    "model",
                    "check",
                    "review_rounds",
                )
            }
            for a in record["attempts"]
        ],
    }


def _last_agent_note(task: dict[str, Any]) -> str:
    notes = task.get("notes")
    for note in reversed(notes if isinstance(notes, list) else []):
        if isinstance(note, dict) and str(note.get("by", "")).strip().lower() != "human":
            return str(note.get("text", ""))
    return ""


def human_unblock(root: Path, board: Path | None, task: str, now: datetime | None = None) -> dict[str, Any] | None:
    """Let a stopped or questioned task continue after the human replied on the board.

    A reply that corrects delivered or in-progress work (a return from review, a review note, or a
    correction note) counts against `--max-corrections` (default 2). The first correction is
    accepted and marks the task as needing a deterministic check on its next passing attempt. The
    second correction stops the task with REWORK for a replan instead of starting another blind
    attempt; a further human reply or `attempts replan` resets the correction window.

    Otherwise clears the stop, starts a fresh budget and attempt window, and resets the stall
    comparison, while keeping every attempt and its evidence. Idempotent: the same human notes
    unblock once. Returns the unblock event, or None when there was nothing new from the human.
    """
    from factory.feedback import load_acked, note_key, returned_from_review, unread_human_notes
    from factory.kanvas_sync import load_board, task_map

    record = load_record(root, task)
    board_task = None
    if board is not None and board.is_file():
        board_task = task_map(load_board(board)).get(task.upper())
    notes = unread_human_notes(board_task) if board_task else []
    keys = [note_key(n) for n in notes]
    if record is None:
        return None
    task_id = task.upper()
    # Notes the agent already acknowledged, and returns from review it already acted on, are not new.
    acked = set(load_acked(root).get(task_id, []))
    seen = set(record.get("unblock_notes", [])) | acked
    fresh = [k for k in keys if k not in seen]
    fresh_notes = [n for n in notes if note_key(n) in fresh]
    stopped = record.get("stopped")
    stopped_decision = str(stopped.get("decision", "")) if isinstance(stopped, dict) else ""
    returned_new = (
        board_task is not None and returned_from_review(root, board_task) and not record.get("return_handled")
    )
    if not fresh and not returned_new:
        return None
    moment = now or utc_now()
    at = iso(moment)
    state = str(board_task.get("state", "")) if board_task else ""
    event: dict[str, Any] = {
        "at": at,
        "was_stopped": stopped_decision or None,
        "notes": [str(n.get("text", "")) for n in notes],
    }
    record.setdefault("unblocks", []).append(event)
    record["unblock_notes"] = sorted(seen | set(keys))

    if stopped_decision == "replan":
        # A fresh human message after a rework stop is the replan decision itself: start over
        # with a fresh correction window instead of counting another strike.
        record["window_start"] = len(record["attempts"])
        record["correction_window_start"] = len(record.get("corrections", []))
        record["correction_pending"] = None
        record["stopped"] = None
        record["resume_after_replan"] = True
        event["replanned"] = True
        note_text = event["notes"][-1] if event["notes"] else ""
        record.setdefault("replans", []).append({"at": at, "note": note_text, "was_stopped": "replan"})
        if returned_new:
            record["return_handled"] = True
            event["returned"] = True
        save_record(root, task, record)
        return event

    last_agent = _last_agent_note(board_task) if board_task else ""
    answers_agent_question = bool(fresh) and (
        stopped_decision == "blocked"
        or (not stopped_decision and state == "doing" and last_agent.strip().startswith("Question:"))
    )
    is_correction = returned_new or (
        bool(fresh)
        and not answers_agent_question
        and state in ("review", "doing", "todo")
        and (state == "review" or bool(record.get("attempts")))
    )
    if is_correction:
        kind = "return" if returned_new else ("review-note" if state == "review" else "note")
        texts = [str(n.get("text", "")) for n in fresh_notes if str(n.get("text", "")).strip()]
        record.setdefault("corrections", []).append({"at": at, "kind": kind, "notes": texts})
        for text in texts:
            try:
                from factory.lessons import capture

                capture(root, task_id, "review", text, f"kanvas note {task_id} {at}", moment.strftime("%Y-%m-%d"))
            except (LoopError, OSError, ValueError):
                pass
        count = correction_count(record)
        limit = max_corrections(record)
        event["correction"] = True
        event["kind"] = kind
        event["correction_count"] = count
        if count >= limit:
            record["correction_pending"] = None
            reason = (
                f"REWORK: {count} human corrections on {task_id}; do not retry blindly. "
                "Choose one on the board: turn the correction into a deterministic check (correct skill), "
                "split or rewrite the contract, change the approach or model, or abandon. "
                f"After deciding, reply on the task or run .factory/run attempts replan {task_id}."
            )
            posted = surface(board, task_id, reason) if board is not None else "not posted"
            record["stopped"] = {"decision": "replan", "reason": reason, "at": at, "posted": posted}
            event["stopped"] = "replan"
            event["reason"] = reason
            if returned_new:
                record["return_handled"] = True
                event["returned"] = True
            save_record(root, task, record)
            return event
        record["correction_pending"] = {"at": at, "kind": kind, "notes": texts, "count": count}
        event["needs_check"] = True

    record["window_start"] = len(record["attempts"])
    record["stopped"] = None
    if returned_new:
        record["return_handled"] = True
        event["returned"] = True
    save_record(root, task, record)
    return event


def replan(root: Path, board: Path | None, task: str, note: str, now: datetime) -> tuple[int, dict[str, Any]]:
    """Clear a REWORK stop after the human decides how to proceed, starting a fresh window."""
    record = load_record(root, task)
    if record is None:
        raise LoopError(f"no attempts recorded for {task}")
    stopped = record.get("stopped")
    if not (isinstance(stopped, dict) and stopped.get("decision") == "replan"):
        raise LoopError(f"{task} has no REWORK stop to replan")
    posted = ""
    if board is not None and board.is_file():
        from factory.loop_common import kanvas

        ok, out = kanvas(board, "--as", "factory", "note", task, f"Replanned: {note.strip() or 'REWORK stop cleared'}")
        posted = "note added" if ok else f"could not note: {out}"
    record.setdefault("replans", []).append(
        {"at": iso(now), "note": note.strip(), "was_stopped": "replan", "posted": posted}
    )
    record["window_start"] = len(record["attempts"])
    record["correction_window_start"] = len(record.get("corrections", []))
    record["correction_pending"] = None
    record["stopped"] = None
    record["resume_after_replan"] = True
    save_record(root, task, record)
    return 0, {
        "decision": "replanned",
        "task": task,
        "window_start": record["window_start"],
        "corrections_reset": True,
        "posted": posted,
    }


def review_round(
    root: Path,
    board: Path | None,
    task: str,
    passed: bool,
    problems: Sequence[str],
    evidence: str = "",
    now: datetime | None = None,
) -> tuple[int, dict[str, Any]]:
    """Count an independent review round on the open attempt and stop when the cap is reached.

    The first rounds are normal feedback: a failed review returns (0, info) so the caller exits
    with its usual failure and the agent can fix the findings. Once the attempt uses its last
    review round (`--max-review-rounds`, default 2) and it still fails, the attempt is closed as
    blocked and the task is stopped on the board with the findings: the agent must escalate to
    the human instead of starting another fix-and-review loop in the same attempt.

    Returns (EXIT_STOPPED, info) when the cap stopped the task; (0, info) otherwise. Without an
    attempts record or an open attempt the review is untracked and still returns (0, ...).
    """
    record = load_record(root, task)
    if record is None:
        return 0, {"tracked": False}
    current = open_attempt(record)
    if current is None:
        return 0, {"tracked": False}
    limit = max_review_rounds(record)
    rounds = int(current.get("review_rounds", 0) or 0) + 1
    current["review_rounds"] = rounds
    info: dict[str, Any] = {
        "tracked": True,
        "rounds": rounds,
        "max_review_rounds": limit,
        "decision": "passed" if passed else "continue",
    }
    if passed:
        save_record(root, task, record)
        return 0, info
    if rounds >= limit:
        save_record(root, task, record)
        moment = now or utc_now()
        findings = "; ".join(str(problem) for problem in problems if str(problem).strip())
        message = (
            f"independent review still failed after {rounds} round(s) (max {limit}); "
            f"escalate to the human instead of another fix loop: {findings[:800]}"
        )
        if evidence:
            message += f". Evidence: {evidence}"
        _, stopped = record_result(root, board, task, "blocked", "review", message, None, moment)
        info["decision"] = "stopped"
        info["stopped"] = stopped
        return EXIT_STOPPED, info
    save_record(root, task, record)
    return 0, info


def apply_human_feedback(root: Path, board: Path | None) -> list[str]:
    """Unblock every task the human answered or sent back. Returns the task ids unblocked."""
    from factory.kanvas_sync import load_board

    if board is None or not board.is_file():
        return []
    out = []
    for task in load_board(board)["tasks"]:
        task_id = str(task["id"]).upper()
        if task.get("state") == "done":
            continue
        if task.get("state") != "todo":
            record = load_record(root, task_id)
            if record is not None and record.get("return_handled"):
                record["return_handled"] = False
                save_record(root, task_id, record)
        event = human_unblock(root, board, task_id)
        if event is not None and not event.get("stopped"):
            out.append(task_id)
    return out


def all_records(root: Path) -> list[dict[str, Any]]:
    folder = state_dir(root) / "attempts"
    if not folder.is_dir():
        return []
    out = []
    for path in sorted(folder.glob("*.json")):
        try:
            data = read_json(path)
        except LoopError:
            continue
        if data:
            out.append(data)
    return out


STOP_DECISIONS = ("stall", "budget", "attempts", "blocked", "replan")


def _empty_bucket() -> dict[str, Any]:
    return {"attempts": 0, "passed": 0, "failed": 0, "stopped": 0, "running": 0, "success_rate": 0.0}


def _success_rate(bucket: dict[str, Any]) -> float:
    attempts = int(bucket.get("attempts", 0))
    if attempts <= 0:
        return 0.0
    return round(int(bucket.get("passed", 0)) / attempts * 100.0, 1)


def _bump(buckets: dict[str, dict[str, Any]], key: str, outcome: str) -> None:
    bucket = buckets.setdefault(key, _empty_bucket())
    bucket["attempts"] += 1
    bucket[outcome] += 1
    bucket["success_rate"] = _success_rate(bucket)


def _attempt_outcome(status: str, decision: object) -> str | None:
    if status == "passed":
        return "passed"
    if status == "running":
        return "running"
    if status == "blocked":
        return "stopped"
    if status == "failed":
        if isinstance(decision, str) and decision in STOP_DECISIONS:
            return "stopped"
        return "failed"
    return None


def _board_tiers(board: Path | None) -> dict[str, str]:
    if board is None or not board.is_file():
        return {}
    try:
        from factory.kanvas_sync import extract_contract, load_board, task_map

        tasks = task_map(load_board(board))
    except Exception:
        return {}
    tiers: dict[str, str] = {}
    for task_id, task in tasks.items():
        try:
            contract = extract_contract(task)
        except Exception:
            continue
        tier = contract.reversibility_tier if contract else ""
        if isinstance(tier, str) and tier:
            tiers[str(task_id).upper()] = tier
    return tiers


def build_report(root: Path, board: Path | None = None) -> dict[str, Any]:
    """Summarise local attempt records by outcome, stop reason, model, and task tier."""
    folder = state_dir(root) / "attempts"
    paths = sorted(folder.glob("*.json")) if folder.is_dir() else []
    board_tiers = _board_tiers(board)
    overall = _empty_bucket()
    by_model: dict[str, dict[str, Any]] = {}
    by_tier: dict[str, dict[str, Any]] = {}
    stop_reasons: dict[str, int] = {decision: 0 for decision in STOP_DECISIONS}
    records = 0
    skipped = 0

    for path in paths:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            skipped += 1
            continue
        if not isinstance(data, dict):
            skipped += 1
            continue
        attempts_list = data.get("attempts")
        if not isinstance(attempts_list, list):
            skipped += 1
            continue
        records += 1
        task_id = str(data.get("task") or path.stem).upper()
        record_tier = data.get("tier")
        default_tier = (
            record_tier if isinstance(record_tier, str) and record_tier else board_tiers.get(task_id, "unknown")
        )
        saw_stop = False
        for item in attempts_list:
            if not isinstance(item, dict):
                skipped += 1
                continue
            status = item.get("status")
            if not isinstance(status, str):
                skipped += 1
                continue
            decision = item.get("decision")
            outcome = _attempt_outcome(status, decision)
            if outcome is None:
                skipped += 1
                continue
            model = item.get("model")
            model_key = model if isinstance(model, str) and model.strip() else "OpenCode default"
            tier = item.get("tier")
            tier_key = tier if isinstance(tier, str) and tier else default_tier
            overall["attempts"] += 1
            overall[outcome] += 1
            _bump(by_model, model_key, outcome)
            _bump(by_tier, tier_key, outcome)
            if isinstance(decision, str) and decision in stop_reasons:
                stop_reasons[decision] += 1
                saw_stop = True
            elif status == "blocked":
                stop_reasons["blocked"] += 1
                saw_stop = True
        stopped = data.get("stopped")
        if isinstance(stopped, dict):
            decision = stopped.get("decision")
            if isinstance(decision, str) and decision in stop_reasons and not saw_stop:
                stop_reasons[decision] += 1

    overall["success_rate"] = _success_rate(overall)
    return {
        "records": records,
        "skipped": skipped,
        "attempts": overall["attempts"],
        "passed": overall["passed"],
        "failed": overall["failed"],
        "stopped": overall["stopped"],
        "running": overall["running"],
        "success_rate": overall["success_rate"],
        "stop_reasons": stop_reasons,
        "models": {key: by_model[key] for key in sorted(by_model)},
        "tiers": {key: by_tier[key] for key in sorted(by_tier)},
    }


def render_report(report: dict[str, Any]) -> str:
    lines = [
        "# Attempts report",
        "",
        f"- Records: {report['records']} (skipped malformed: {report['skipped']})",
        f"- Attempts: {report['attempts']}",
        f"- Passed: {report['passed']}",
        f"- Failed: {report['failed']}",
        f"- Stopped: {report['stopped']}",
        f"- Running: {report['running']}",
        f"- Success rate: {report['success_rate']:.1f}%",
        "",
        "## Stop reasons",
    ]
    lines += [f"- {name}: {count}" for name, count in report["stop_reasons"].items()]
    header = "| {label} | Attempts | Passed | Failed | Stopped | Running | Success rate |"
    divider = "|---|---:|---:|---:|---:|---:|---:|"
    for title, label, section in (("Models", "Model", "models"), ("Task tiers", "Tier", "tiers")):
        lines += ["", f"## {title}", header.format(label=label), divider]
        rows = report[section]
        if not rows:
            lines.append("| (none) | 0 | 0 | 0 | 0 | 0 | 0.0% |")
            continue
        for name, bucket in rows.items():
            lines.append(
                f"| {name} | {bucket['attempts']} | {bucket['passed']} | {bucket['failed']} | "
                f"{bucket['stopped']} | {bucket['running']} | {bucket['success_rate']:.1f}% |"
            )
    return "\n".join(lines) + "\n"


def emit(result: dict[str, Any], fmt: str) -> None:
    if fmt == "json":
        print(json.dumps(result, indent=2, ensure_ascii=False))
        return
    parts = [f"{k}: {v}" for k, v in result.items() if v not in (None, "", []) and k != "history"]
    print("\n".join(parts))
    for item in result.get("history", []):
        line = f"  #{item['number']} {item['status']} {item.get('decision') or ''} {item.get('message') or ''}"
        print(line.rstrip())


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="factory.attempts", description=__doc__.split("\n")[0])
    parser.add_argument("--board", type=Path, help="path to kanvas.json (searched upward by default)")
    parser.add_argument("--format", choices=("text", "json"), default=None)
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--now", default=argparse.SUPPRESS, help="reference time (ISO 8601), for reproducible runs")
    parser.add_argument("--now", default=None, help="reference time (ISO 8601), for reproducible runs")
    sub = parser.add_subparsers(dest="cmd", required=True)
    p_start = sub.add_parser("start", parents=[common], help="start (or resume) an attempt")
    p_start.add_argument("task")
    p_start.add_argument("--budget-minutes", type=int, default=DEFAULT_BUDGET_MINUTES)
    p_start.add_argument("--max-attempts", type=int, default=DEFAULT_MAX_ATTEMPTS)
    p_start.add_argument("--max-corrections", type=int, default=DEFAULT_MAX_CORRECTIONS)
    p_start.add_argument("--max-review-rounds", type=int, default=DEFAULT_MAX_REVIEW_ROUNDS)
    p_start.add_argument("--model", help="model used for this attempt (from model_routing select)")
    p_record = sub.add_parser("record", parents=[common], help="record how the open attempt ended")
    p_record.add_argument("task")
    p_record.add_argument("--status", choices=STATUSES, required=True)
    p_record.add_argument("--kind", choices=KINDS, default="other")
    p_record.add_argument("--message", default="", help="the failure, in one line if possible")
    p_record.add_argument("--log", type=Path, help="command output to keep as evidence")
    p_record.add_argument("--model", help="model used for this attempt, if it changed or was not given at start")
    p_record.add_argument(
        "--check",
        help="after a human correction: the deterministic check added and how it was proven to fail without the fix",
    )
    for name in ("check", "status", "reset"):
        sub.add_parser(name, parents=[common]).add_argument("task")
    p_replan = sub.add_parser("replan", parents=[common], help="clear a REWORK stop after deciding how to proceed")
    p_replan.add_argument("task")
    p_replan.add_argument("--note", default="", help="the replan decision, for the audit trail")
    p_report = sub.add_parser("report", help="summarise recorded attempts (read-only)")
    p_report.add_argument("--format", dest="report_format", choices=("markdown", "json"), default=None)
    args = parser.parse_args(argv)

    now = parse_iso(args.now) if args.now else utc_now()
    if now is None:
        parser.error(f"--now is not an ISO 8601 time: {args.now}")
    board = board_path(args.board)
    root = project_root(board)
    try:
        if args.cmd == "report":
            result_report = build_report(root, board)
            report_format = args.report_format or ("json" if args.format == "json" else "markdown")
            if report_format == "json":
                print(json.dumps(result_report, indent=2, ensure_ascii=False))
            else:
                sys.stdout.write(render_report(result_report))
            return 0
        task = check_task_id(args.task)
        if args.cmd == "start":
            if (
                args.budget_minutes < 0
                or args.max_attempts < 1
                or args.max_corrections < 1
                or args.max_review_rounds < 1
            ):
                raise LoopError(
                    "--budget-minutes must be >= 0 and --max-attempts, --max-corrections and --max-review-rounds >= 1"
                )
            # A human reply on the board unblocks a stopped task before the loop looks at it.
            human_unblock(root, board, task, now)
            code, result = start(
                root,
                board,
                task,
                args.budget_minutes,
                args.max_attempts,
                now,
                args.model,
                args.max_corrections,
                args.max_review_rounds,
            )
        elif args.cmd == "record":
            if args.log is not None and not args.log.is_file():
                raise LoopError(f"log file not found: {args.log}")
            code, result = record_result(
                root, board, task, args.status, args.kind, args.message, args.log, now, args.model, args.check
            )
        elif args.cmd == "check":
            code, result = check(root, board, task, now)
        elif args.cmd == "status":
            code, result = 0, status(root, task, now)
        elif args.cmd == "replan":
            code, result = replan(root, board, task, args.note, now)
        else:
            path = attempts_path(root, task)
            existed = path.exists()
            path.unlink(missing_ok=True)
            code, result = 0, {"decision": "reset", "removed": existed}
    except (LoopError, OSError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 2
    emit({"task": task, **result}, args.format or "text")
    return code


if __name__ == "__main__":
    raise SystemExit(main())
