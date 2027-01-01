"""The task loop: attempts, deterministic stall detection, time budget, and per-run evidence.

The agent (or the automation that runs it) tells the loop when an attempt starts and how it
ended. The loop keeps that state on disk, so it survives crashes and new sessions, and decides
when to stop retrying:

- **STALL**: an attempt fails with the same failure as the attempt before it (same kind and
  same normalized message). Retrying the same thing a third time is not worth it.
- **BUDGET**: the task used its time (`--budget-minutes`, default 90) or its attempts
  (`--max-attempts`, default 4).
- **FAILED**: anything else; the next attempt gets the previous failure as feedback.

Every stop is posted to the Kanvas board: on a task in progress it becomes a question, so the
board shows "waiting for the human" with the reason and the evidence path. Nothing needs a
prompt from you.

Each attempt leaves evidence in `.factory/runs/<TASK>/<attempt>-<time>/`: `run.json`,
the command output, and `SUMMARY.md`.

    .factory/run attempts start QA-02
    .factory/run attempts check QA-02                       # budget; exit 3 when it is spent
    .factory/run attempts record QA-02 --status failed --kind tests --message "test_total fails" --log out.txt
    .factory/run attempts record QA-02 --status passed
    .factory/run attempts status QA-02
    .factory/run attempts reset QA-02                       # after you answered on the board
    .factory/run attempts report [--format json]             # read-only summary of recorded attempts

Exit codes: 0 continue, 3 stopped (stall, budget, or attempts exhausted), 2 usage or state error.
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


def new_record(task: str, budget_minutes: int, max_attempts: int) -> dict[str, Any]:
    return {
        "task": task,
        "budget_minutes": budget_minutes,
        "max_attempts": max_attempts,
        "first_started_at": None,
        "attempts": [],
        "stopped": None,
    }


def window_attempts(record: dict[str, Any]) -> list[dict[str, Any]]:
    """Attempts since the last human unblock: the budget and the attempt limit count only these."""
    start = int(record.get("window_start", 0) or 0)
    return list(record["attempts"][start:])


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
        "",
        "## Message",
        "",
        run.get("message") or "(none)",
    ]
    if run.get("previous_failure"):
        lines += ["", "## Previous failure (feedback for this attempt)", "", run["previous_failure"]]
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
) -> tuple[int, dict[str, Any]]:
    record = load_record(root, task) or new_record(task, budget_minutes, max_attempts)
    if record.get("stopped"):
        return EXIT_STOPPED, {"decision": record["stopped"]["decision"], "reason": record["stopped"]["reason"]}
    current = open_attempt(record)
    if current is not None:
        # A previous session started this attempt and never recorded its end: it crashed.
        current["resumed"] = int(current.get("resumed", 0)) + 1
        if model:
            current["model"] = model
        save_record(root, task, record)
        return 0, {
            "decision": "resume",
            "attempt": current["number"],
            "evidence": current["evidence"],
            "model": current.get("model"),
        }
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
    }
    if model:
        attempt["model"] = model
    record["attempts"].append(attempt)
    record["first_started_at"] = record.get("first_started_at") or iso(now)
    save_record(root, task, record)
    run = {"task": task, "attempt": number, "status": "running", **attempt}
    write_json(folder / "run.json", run)
    write_summary(folder, run)
    return 0, {
        "decision": "start",
        "attempt": number,
        "evidence": attempt["evidence"],
        "previous_failure": attempt["previous_failure"],
        "budget": detail,
        "model": attempt.get("model"),
    }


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
) -> tuple[int, dict[str, Any]]:
    record = load_record(root, task)
    if record is None:
        raise LoopError(f"no attempt started for {task}: run 'attempts start {task}' first")
    current = open_attempt(record)
    if current is None:
        raise LoopError(f"no open attempt for {task}: run 'attempts start {task}' first")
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
        previous = record["attempts"][-2] if len(record["attempts"]) >= 2 else None
        current["signature"] = sig
        spent, detail = budget_state(record, now)
        unblocked_after_previous = int(record.get("window_start", 0) or 0) >= len(record["attempts"]) - 1
        if (
            previous is not None
            and previous.get("status") == "failed"
            and previous.get("signature") == sig
            and not unblocked_after_previous
        ):
            decision = "stall"
            reason = f"STALL: the same failure happened twice in a row ({kind}: {message.strip()[:200]})"
        elif spent:
            decision, reason = "budget", f"BUDGET: {detail}"
        elif len(window_attempts(record)) >= int(record.get("max_attempts", DEFAULT_MAX_ATTEMPTS)):
            decision = "attempts"
            reason = f"BUDGET: {len(window_attempts(record))} attempts failed"
        else:
            reason = f"attempt {current['number']} failed; the next attempt gets this failure as feedback"

    current["decision"] = decision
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

    if decision in ("stall", "budget", "attempts", "blocked"):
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
        "history": [
            {k: a.get(k) for k in ("number", "status", "kind", "decision", "message", "evidence", "model")}
            for a in record["attempts"]
        ],
    }


def human_unblock(root: Path, board: Path | None, task: str, now: datetime | None = None) -> dict[str, Any] | None:
    """Let a stopped or questioned task continue after the human replied on the board.

    Clears the stop, starts a fresh budget and attempt window, and resets the stall comparison,
    while keeping every attempt and its evidence. Idempotent: the same human notes unblock once.
    Returns the unblock event, or None when there was nothing new from the human.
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
    stopped = record.get("stopped")
    returned = board_task is not None and returned_from_review(root, board_task) and not record.get("return_handled")
    if not fresh and not (stopped and returned):
        return None
    moment = now or utc_now()
    event = {
        "at": iso(moment),
        "was_stopped": stopped.get("decision") if isinstance(stopped, dict) else None,
        "notes": [str(n.get("text", "")) for n in notes],
    }
    record.setdefault("unblocks", []).append(event)
    record["unblock_notes"] = sorted(seen | set(keys))
    record["window_start"] = len(record["attempts"])
    record["stopped"] = None
    if returned:
        record["return_handled"] = True
        event["returned"] = True
    save_record(root, task, record)
    return event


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
        if human_unblock(root, board, task_id) is not None:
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


STOP_DECISIONS = ("stall", "budget", "attempts", "blocked")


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
    p_start.add_argument("--model", help="model used for this attempt (from model_routing select)")
    p_record = sub.add_parser("record", parents=[common], help="record how the open attempt ended")
    p_record.add_argument("task")
    p_record.add_argument("--status", choices=STATUSES, required=True)
    p_record.add_argument("--kind", choices=KINDS, default="other")
    p_record.add_argument("--message", default="", help="the failure, in one line if possible")
    p_record.add_argument("--log", type=Path, help="command output to keep as evidence")
    p_record.add_argument("--model", help="model used for this attempt, if it changed or was not given at start")
    for name in ("check", "status", "reset"):
        sub.add_parser(name, parents=[common]).add_argument("task")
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
            # A human reply on the board unblocks a stopped task before the loop looks at it.
            human_unblock(root, board, task, now)
            if args.budget_minutes < 0 or args.max_attempts < 1:
                raise LoopError("--budget-minutes must be >= 0 and --max-attempts >= 1")
            code, result = start(root, board, task, args.budget_minutes, args.max_attempts, now, args.model)
        elif args.cmd == "record":
            if args.log is not None and not args.log.is_file():
                raise LoopError(f"log file not found: {args.log}")
            code, result = record_result(
                root, board, task, args.status, args.kind, args.message, args.log, now, args.model
            )
        elif args.cmd == "check":
            code, result = check(root, board, task, now)
        elif args.cmd == "status":
            code, result = 0, status(root, task, now)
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
