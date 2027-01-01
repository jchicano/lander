"""React to the human on the Kanvas board: start the execution automation when there is work.

The human approves, comments, or sends a task back on the board, and expects the factory to
react without writing a prompt and without waiting for the hourly run. The watcher reads
`kanvas.json` and triggers the execution automation when something became actionable:

- a task became ready to start: a proposal was approved (`proposed -> todo`), YOLO was turned
  on, a dependency finished, or a task came back from review (`review -> todo`);
- the human added a note to a task in progress, in review, or stopped by the loop.

A human comment on a task still in `proposed` is not executable work: it triggers the planner
(`--plan-trigger`, `discover` in T3 Code) so the proposal is answered or revised before approval.
If both kinds of work are pending, both triggers run.

Only notes with `"by": "human"` count, so the factory's own notes never trigger anything.
Before triggering, the watcher unblocks tasks the human answered (see `attempts.human_unblock`).

The snapshot of the last board it acted on lives in `.factory/state/watcher.json`, next to the
board, so the same change never fires twice, across restarts. Changes are debounced: the board
must be unchanged for `--debounce` seconds, and two triggers are at least `--cooldown` seconds
apart. A trigger that is held back stays pending and fires on a later check.

    .factory/run watcher --once                  # one check, for cron, launchd, systemd, or Orca
    .factory/run watcher --interval 5            # keep watching in the foreground
    .factory/run watcher --once --dry-run        # show what would be triggered
    .factory/run watcher --trigger "orca automations run <id>"

Exit codes: 0 ok, 1 the trigger command failed, 2 error.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shlex
import subprocess
import sys
import time
from collections.abc import Sequence
from datetime import datetime
from pathlib import Path
from typing import Any

from factory.feedback import actionable, is_human, notes_of, proposal_feedback, render, render_proposals
from factory.kanvas_sync import load_board, ready_tasks
from factory.loop_common import LoopError, board_path, iso, project_root, read_json, state_dir, write_json

DEFAULT_TRIGGER = "orca automations run {automation}"
T3_DEFAULT_TRIGGER = "sh {runner} {project} execute"
T3_PLAN_TRIGGER = "sh {runner} {project} discover"
ADE_TRIGGERS: dict[str, str] = {
    "orca": DEFAULT_TRIGGER,
    "t3": T3_DEFAULT_TRIGGER,
}
ADE_PLAN_TRIGGERS: dict[str, str] = {
    "orca": DEFAULT_TRIGGER,
    "t3": T3_PLAN_TRIGGER,
}
STATE_VERSION = 2


def watcher_path(root: Path) -> Path:
    return state_dir(root) / "watcher.json"


def snapshot(board: dict[str, Any]) -> dict[str, dict[str, Any]]:
    out: dict[str, dict[str, Any]] = {}
    ready = {str(t["id"]).upper() for t in ready_tasks(board)}
    for task in board["tasks"]:
        notes = notes_of(task)
        out[str(task["id"]).upper()] = {
            "state": task.get("state"),
            "ready": str(task["id"]).upper() in ready,
            "yolo": bool(task.get("yolo")),
            "human_notes": sum(1 for n in notes if is_human(n)),
            "returned": False,
        }
    return out


def board_digest(board_file: Path) -> str:
    return hashlib.sha256(board_file.read_bytes()).hexdigest()


def detect(previous: dict[str, dict[str, Any]], current: dict[str, dict[str, Any]]) -> list[str]:
    """Human events between two snapshots, as short descriptions."""
    events: list[str] = []
    for task_id, now in current.items():
        before = previous.get(task_id)
        if before is None:
            if now["ready"]:
                events.append(f"{task_id}: new task ready to start")
            continue
        if now["ready"] and not before.get("ready", before.get("state") == "todo"):
            if before.get("state") == "review":
                what = "returned from review"
                now["returned"] = True
            elif before.get("state") == "proposed":
                what = "approved"
            elif before.get("state") == "todo":
                what = "dependencies finished"
            else:
                what = f"{before.get('state')} -> todo"
            events.append(f"{task_id}: {what}")
        elif before.get("state") == "review" and now["state"] == "todo":
            now["returned"] = True
        if now["yolo"] and not before.get("yolo") and now["state"] in ("todo", "doing"):
            events.append(f"{task_id}: YOLO turned on")
        if int(now["human_notes"]) > int(before.get("human_notes", 0)):
            if now["state"] == "proposed":
                events.append(f"{task_id}: new human note on proposal")
            elif now["state"] in ("doing", "review", "todo"):
                events.append(f"{task_id}: new human note")
        if now["state"] == "todo" and before.get("returned"):
            now["returned"] = True
        if now["state"] != "todo":
            now["returned"] = False
    return events


def resolve_t3_runner(project: Path | None, runner: str | None) -> str:
    if runner:
        return runner
    if project is not None:
        candidate = project / "templates" / "t3" / "factory-t3-run.sh"
        if candidate.is_file():
            return str(candidate)
    raise LoopError(
        "the t3 trigger needs a runner script: pass --runner, set FACTORY_T3_RUNNER, "
        "pass --trigger, or use templates/t3/factory-watcher.sh"
    )


def trigger_command(
    template: str,
    automation: str | None,
    *,
    project: Path | None = None,
    board: Path | None = None,
    runner: str | None = None,
) -> list[str]:
    if "{automation}" in template:
        if not automation:
            raise LoopError("the trigger needs an automation id: pass --automation or set FACTORY_ORCA_AUTOMATION")
        template = template.replace("{automation}", automation)
    if "{runner}" in template:
        template = template.replace("{runner}", shlex.quote(resolve_t3_runner(project, runner)))
    if "{project}" in template:
        if project is None:
            raise LoopError("the trigger needs a project directory")
        template = template.replace("{project}", shlex.quote(str(project)))
    if "{board}" in template:
        if board is None:
            raise LoopError("the trigger needs a board path")
        template = template.replace("{board}", shlex.quote(str(board)))
    return shlex.split(template)


def migrate_pending(root: Path, board_file: Path, state: dict[str, Any], pending: list[str]) -> None:
    """Recover comments on proposals that an older watcher recorded but never triggered."""
    if int(state.get("version", 1)) >= STATE_VERSION:
        return
    for item in proposal_feedback(root, board_file):
        event = f"{item['id']}: new human note on proposal"
        if event not in pending:
            pending.append(event)
    state["version"] = STATE_VERSION


def check_once(
    board_file: Path,
    *,
    trigger: str,
    automation: str | None,
    dry_run: bool,
    debounce: float,
    cooldown: float,
    now: float | None = None,
    runner: Any = None,
    t3_runner: str | None = None,
    plan_trigger: str | None = None,
    plan_automation: str | None = None,
) -> tuple[int, dict[str, Any]]:
    root = project_root(board_file)
    clock = time.time() if now is None else now
    board = load_board(board_file)
    current = snapshot(board)
    digest = board_digest(board_file)
    state = read_json(watcher_path(root))

    if state is None:
        # First run: remember the board as it is, so existing tasks do not all fire at once.
        if not dry_run:
            write_json(
                watcher_path(root),
                {
                    "version": STATE_VERSION,
                    "tasks": current,
                    "digest": digest,
                    "changed_at": clock,
                    "last_trigger": None,
                    "pending": [],
                },
            )
        return 0, {"decision": "initialized", "events": []}

    previous = state.get("tasks", {})
    pending: list[str] = list(state.get("pending", []))
    migrate_pending(root, board_file, state, pending)
    if digest != state.get("digest"):
        events = detect(previous, current)
        # Keep the "returned" marks of tasks that are still in todo.
        for task_id, seen in previous.items():
            if task_id in current and seen.get("returned") and current[task_id]["state"] == "todo":
                current[task_id]["returned"] = True
        state.update(tasks=current, digest=digest, changed_at=clock)
        pending += [e for e in events if e not in pending]
        state["pending"] = pending
        if not dry_run:
            write_json(watcher_path(root), state)
    else:
        state["pending"] = pending
        if not dry_run:
            write_json(watcher_path(root), state)

    from factory.attempts import apply_human_feedback

    unblocked = [] if dry_run else apply_human_feedback(root, board_file)
    work = actionable(root, board_file)
    proposals = proposal_feedback(root, board_file)
    has_work = bool(work["start"] or work["resume"])
    has_plan = bool(proposals)
    plan_events = any(event.endswith("on proposal") for event in pending)
    exec_events = any(not event.endswith("on proposal") for event in pending)
    run_exec = has_work and exec_events
    run_plan = has_plan and plan_events
    result: dict[str, Any] = {
        "events": pending,
        "unblocked": unblocked,
        "actionable": work,
        "proposals": proposals,
    }

    if not pending:
        result["decision"] = "idle"
        if not dry_run:
            write_json(watcher_path(root), state)
        return 0, result
    if not run_exec and not run_plan:
        # The change was real but nothing can run now (for example a note on a done task).
        result["decision"] = "nothing-actionable"
        if not dry_run:
            state["pending"] = []
            write_json(watcher_path(root), state)
        return 0, result
    if clock - float(state.get("changed_at") or 0) < debounce:
        result["decision"] = "debouncing"
        return 0, result
    last = state.get("last_trigger")
    if last is not None and clock - float(last) < cooldown:
        result["decision"] = "cooldown"
        return 0, result

    jobs: list[tuple[str, list[str]]] = []
    if run_exec:
        jobs.append(("execute", trigger_command(trigger, automation, project=root, board=board_file, runner=t3_runner)))
    if run_plan:
        plan_command = trigger_command(
            plan_trigger or trigger,
            plan_automation if plan_automation is not None else automation,
            project=root,
            board=board_file,
            runner=t3_runner,
        )
        if not jobs or plan_command != jobs[0][1]:
            jobs.append(("plan", plan_command))
    result["roles"] = [role for role, _ in jobs]
    result["commands"] = [shlex.join(command) for _, command in jobs]
    result["command"] = result["commands"][0]
    if dry_run:
        result["decision"] = "would-trigger"
        return 0, result
    run = runner or subprocess.run
    code = 0
    errors: list[str] = []
    for role, command in jobs:
        try:
            completed = run(command, cwd=root, capture_output=True, text=True, check=False)
            rc = completed.returncode
            output = (completed.stdout + completed.stderr).strip()
        except OSError as e:
            rc, output = 127, str(e)
        if rc != 0:
            code = 1
            errors.append(f"{role}: {output[-500:]}")
    state["last_trigger"] = clock
    state["last_trigger_at"] = iso(datetime.fromtimestamp(clock).astimezone())
    if code == 0:
        state["pending"] = []
        result["decision"] = "triggered"
    else:
        result["decision"] = "trigger-failed"
        result["error"] = "\n".join(errors)[-500:]
    if not dry_run:
        write_json(watcher_path(root), state)
    return (0 if code == 0 else 1), result


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="factory.watcher", description=__doc__.split("\n")[0])
    parser.add_argument("--board", type=Path, help="path to kanvas.json (the live board in the main checkout)")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--once", action="store_true", help="check once and exit (default)")
    mode.add_argument("--interval", type=float, help="keep watching, checking every N seconds")
    parser.add_argument(
        "--ade",
        choices=tuple(ADE_TRIGGERS),
        default=os.environ.get("FACTORY_ADE", "orca"),
        help="ADE preset when --trigger is not given (default: orca)",
    )
    parser.add_argument("--trigger", default=os.environ.get("FACTORY_TRIGGER"))
    parser.add_argument("--automation", default=os.environ.get("FACTORY_ORCA_AUTOMATION"))
    parser.add_argument("--plan-trigger", default=os.environ.get("FACTORY_PLAN_TRIGGER"))
    parser.add_argument("--plan-automation", default=os.environ.get("FACTORY_ORCA_PLAN_AUTOMATION"))
    parser.add_argument("--runner", default=os.environ.get("FACTORY_T3_RUNNER"), help="path to factory-t3-run.sh")
    parser.add_argument("--dry-run", action="store_true", help="report without triggering or writing state changes")
    parser.add_argument("--debounce", type=float, default=10.0, help="seconds the board must stay unchanged")
    parser.add_argument("--cooldown", type=float, default=60.0, help="minimum seconds between two triggers")
    parser.add_argument("--format", choices=("text", "json"), default="text")
    args = parser.parse_args(argv)
    ade = (args.ade or "").strip() or "orca"
    if ade not in ADE_TRIGGERS:
        print(
            f"error: unknown ADE {ade!r}; choose from: {', '.join(ADE_TRIGGERS)}",
            file=sys.stderr,
        )
        return 2
    args.ade = ade
    board = board_path(args.board)
    if board is None or not board.is_file():
        print("error: no kanvas.json found", file=sys.stderr)
        return 2
    if args.debounce < 0 or args.cooldown < 0 or (args.interval is not None and args.interval <= 0):
        parser.error("intervals must be positive")

    def report(code: int, result: dict[str, Any]) -> None:
        if args.format == "json":
            print(json.dumps(result, indent=2, ensure_ascii=False))
        else:
            print(f"watcher: {result['decision']}")
            for event in result.get("events", []):
                print(f"  event: {event}")
            if result.get("commands") and result["decision"] in ("triggered", "would-trigger"):
                for command in result["commands"]:
                    print(f"  command: {command}")
            if result.get("error"):
                print(f"  error: {result['error']}")
            if result["decision"] in ("triggered", "would-trigger", "debouncing", "cooldown"):
                sys.stdout.write(render(result["actionable"]))
                if result.get("proposals"):
                    sys.stdout.write(render_proposals(result["proposals"]))

    try:
        while True:
            trigger = args.trigger or ADE_TRIGGERS[args.ade]
            if args.plan_trigger:
                plan_trigger = args.plan_trigger
            elif args.trigger:
                plan_trigger = args.trigger
            else:
                plan_trigger = ADE_PLAN_TRIGGERS[args.ade]
            plan_automation = args.plan_automation or args.automation
            code, result = check_once(
                board,
                trigger=trigger,
                automation=args.automation,
                dry_run=args.dry_run,
                debounce=args.debounce,
                cooldown=args.cooldown,
                t3_runner=args.runner,
                plan_trigger=plan_trigger,
                plan_automation=plan_automation,
            )
            if args.interval is None or result["decision"] != "idle" or code:
                report(code, result)
            if args.interval is None:
                return code
            time.sleep(args.interval)
    except KeyboardInterrupt:
        return 0
    except (LoopError, OSError, ValueError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
