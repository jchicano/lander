"""Bridge between the factory and a Kanvas board (`kanvas.json`, format 1, Kanvas 0.5.x).

Reading (without touching the file): validate the board with the same rules as
`kanvas.py check`, list unblocked tasks, and extract a task's contract.
Writing: always through the official Kanvas CLI (`batch`, `start`, `finish`,
`note`), which enforces the workflow and rejects invalid moves. Kanvas forbids
editing `kanvas.json` by hand, and this module respects that. The one move the CLI
leaves to the human, accepting a task as `done`, is what a merged pull request
means for the factory: `mark-merged` makes it with the project's own Kanvas code
(its lock, atomic write, and serialization), so the file stays exactly as Kanvas writes it.

Each task's contract travels in its description (or, when the task is already
approved and Kanvas does not let agents edit it, in the newest agent note), in a
`factory-contract` block:

    ```factory-contract
    {"goal": "...", "reversibility_tier": "tier-1-auto", ...}
    ```

    python -m factory.kanvas_sync validate
    python -m factory.kanvas_sync ready --json
    python -m factory.kanvas_sync contract QA-02 -o .factory/work/QA-02.json
    python -m factory.kanvas_sync propose contracts/*.json --group Quality --prefix QA
    python -m factory.kanvas_sync start QA-02 --plan "Plan: ..."
    python -m factory.kanvas_sync finish QA-02 --summary-file summary.md
    python -m factory.kanvas_sync note QA-02 "Blocked: ..."
    python -m factory.kanvas_sync mark-merged --branch factory/QA-02 --pr 7 --sha 3a5d1f3
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from collections.abc import Callable, Sequence
from datetime import datetime, timezone
from importlib import util as importlib_util
from pathlib import Path
from types import ModuleType
from typing import Any

from factory.contract import Contract, ContractError, load_contract, parse_contract

BOARD_FILE = "kanvas.json"
FORMAT = 1
STATES = ("proposed", "todo", "doing", "review", "done")
ID_RE = re.compile(r"^[A-Za-z][A-Za-z0-9]*-\d+$")
PREFIX_RE = re.compile(r"^[A-Z][A-Z0-9]{0,5}$")
CONTRACT_RE = re.compile(r"```factory-contract\s*\n(.*?)\n```", re.S)
AGENT_NAME = "opencode"
MERGE_AGENT = "factory"
BRANCH_PREFIX = "factory/"
TASK_IN_BRANCH_RE = re.compile(r"^factory/([A-Za-z][A-Za-z0-9]*-\d+)(?:$|[-_./])")
TASK_IN_TITLE_RE = re.compile(r"^\s*\[?([A-Za-z][A-Za-z0-9]*-\d+)\]?\s*:")

Task = dict[str, Any]
Board = dict[str, Any]


class BoardError(RuntimeError):
    pass


def find_board(start: Path | None = None) -> Path:
    """Like Kanvas: `KANVAS_BOARD`, or the `kanvas.json` in the current directory or a parent."""
    env = os.environ.get("KANVAS_BOARD")
    if env:
        return Path(env)
    here = (start or Path.cwd()).resolve()
    for folder in (here, *here.parents):
        if (folder / BOARD_FILE).is_file():
            return folder / BOARD_FILE
    raise BoardError(f"no {BOARD_FILE} in {here} or its parents; run `kanvas init`")


def load_board(path: Path) -> Board:
    try:
        board = json.loads(path.read_text(encoding="utf-8-sig"))
    except json.JSONDecodeError as e:
        raise BoardError(f"{path}: invalid JSON: {e}") from None
    if not isinstance(board, dict):
        raise BoardError("the board must be a JSON object")
    if isinstance(board.get("kanvas"), int) and board["kanvas"] > FORMAT:
        raise BoardError(f"Kanvas format {board['kanvas']} is newer than the supported one ({FORMAT})")
    for key in ("groups", "tasks"):
        value = board.setdefault(key, [])
        if not isinstance(value, list) or not all(isinstance(x, dict) for x in value):
            raise BoardError(f"'{key}' must be a list of objects")
    for t in board["tasks"]:
        if not isinstance(t.get("id"), str):
            raise BoardError("every task needs a string 'id'")
        deps = t.get("deps")
        t["deps"] = [str(d) for d in deps] if isinstance(deps, list) else []
        t.setdefault("state", "todo")
    return board


def task_map(board: Board) -> dict[str, Task]:
    return {t["id"].upper(): t for t in board["tasks"]}


def unmet_deps(task: Task, tasks: dict[str, Task]) -> list[str]:
    """Dependencies not finished yet; a missing dependency counts as unmet."""
    out = []
    for dep in task.get("deps", []):
        d = tasks.get(dep.upper())
        if d is None or d.get("state") != "done":
            out.append(dep)
    return out


def view_state(task: Task, tasks: dict[str, Task]) -> str:
    state = str(task.get("state", "todo"))
    return "blocked" if state == "todo" and unmet_deps(task, tasks) else state


def upstream(tasks: dict[str, Task], task: Task) -> set[str]:
    seen: set[str] = set()
    stack = [d.upper() for d in task.get("deps", [])]
    while stack:
        cur = stack.pop()
        if cur in seen:
            continue
        seen.add(cur)
        dep = tasks.get(cur)
        if dep:
            stack.extend(d.upper() for d in dep.get("deps", []))
    return seen


def _yolo_active(task: Task) -> bool:
    return bool(task.get("yolo")) and task.get("state") not in ("review", "done")


def _yolo_stop(task: Task) -> bool:
    return bool(task.get("yolo_before")) and task.get("state") not in ("review", "done")


def yolo_cover(board: Board) -> dict[str, str]:
    """ID (upper case) -> ID of the YOLO task covering it. Same semantics as `kanvas.py` 0.5."""
    tasks = task_map(board)
    stops = [t for t in board["tasks"] if _yolo_stop(t)]
    out = {t["id"].upper() for t in stops}
    reach = [(t, upstream(tasks, t)) for t in board["tasks"] if _yolo_active(t) and t["id"].upper() not in out]
    held = [(t, upstream(tasks, t)) for t in stops]
    inside: set[str] = set().union(*(up for _, up in reach + held))
    cover: dict[str, str] = {}
    for t, up in reach:
        if t["id"].upper() in inside:
            continue
        cover.setdefault(t["id"].upper(), t["id"])
        for k in up - out:
            cover.setdefault(k, t["id"])
    for t, up in held:
        for k in up - out:
            cover.setdefault(k, t["id"])
    return cover


def find_cycles(board: Board) -> list[list[str]]:
    tasks = task_map(board)
    cycles: list[list[str]] = []
    seen: set[frozenset[str]] = set()
    state: dict[str, int] = dict.fromkeys(tasks, 0)  # 0 unvisited, 1 on the stack, 2 finished

    def visit(key: str, path: list[str]) -> None:
        state[key] = 1
        path.append(key)
        for dep in (d.upper() for d in tasks[key].get("deps", [])):
            if dep not in tasks:
                continue
            if state[dep] == 1:
                cycle = path[path.index(dep) :]
                if len(cycle) > 1 and frozenset(cycle) not in seen:
                    seen.add(frozenset(cycle))
                    cycles.append([tasks[k]["id"] for k in cycle])
            elif state[dep] == 0:
                visit(dep, path)
        path.pop()
        state[key] = 2

    for key in tasks:
        if state[key] == 0:
            visit(key, [])
    return cycles


def validate_board(board: Board) -> tuple[list[str], list[str]]:
    """(errors, warnings) using the `kanvas.py check` rules plus the factory's own."""
    errors: list[str] = []
    warnings: list[str] = []
    group_ids: set[str] = set()
    for g in board["groups"]:
        gid = g.get("id")
        if not isinstance(gid, str) or not PREFIX_RE.match(gid):
            errors.append(f"group '{g.get('name')}' has an invalid id '{gid}'")
        elif gid in group_ids:
            errors.append(f"duplicate group id {gid}")
        else:
            group_ids.add(gid)
    seen: set[str] = set()
    tasks = task_map(board)
    for t in board["tasks"]:
        tid = t["id"]
        if not ID_RE.match(tid):
            errors.append(f"invalid task id '{tid}' (expected PREFIX-NN, e.g. DV-03)")
        elif tid.upper() in seen:
            errors.append(f"duplicate task id {tid}")
        seen.add(tid.upper())
        if t.get("state") not in STATES:
            errors.append(f"{tid}: unknown state '{t.get('state')}' (use one of {', '.join(STATES)})")
        if t.get("group") and t["group"] not in group_ids:
            warnings.append(f"{tid}: unknown group '{t['group']}'")
        for dep in t.get("deps", []):
            if dep.upper() == tid.upper():
                errors.append(f"{tid} depends on itself")
            elif dep.upper() not in tasks:
                errors.append(f"{tid} depends on missing task {dep}")
        if t.get("state") in ("doing", "review", "done"):
            pending = [d for d in unmet_deps(t, tasks) if d.upper() in tasks]
            if pending:
                warnings.append(f"{tid} is {t['state']} but depends on unfinished {', '.join(pending)}")
        if t.get("state") in ("proposed", "todo", "doing"):
            try:
                if extract_contract(t) is None:
                    warnings.append(f"{tid}: no factory-contract block; the factory cannot run it on its own")
            except ContractError as e:
                errors.append(f"{tid}: invalid contract: {e}")
    for cycle in find_cycles(board):
        errors.append("circular dependency: " + " -> ".join([*cycle, cycle[0]]))
    return errors, warnings


def extract_contract(task: Task) -> Contract | None:
    """The contract in the description, or the newest one an agent left in a note.

    The board panel creates tasks in `todo`, and Kanvas only lets agents edit proposals, so a
    note is the only way an agent can contract an approved task. The description wins, then the
    newest agent note (a human note never carries a contract: the human edits the task itself).
    A malformed block stops the search instead of falling back to an older contract.
    """
    sources = [str(task.get("desc") or "")]
    notes = task.get("notes")
    if isinstance(notes, list):
        sources += [
            str(n.get("text") or "")
            for n in reversed(notes)
            if isinstance(n, dict) and str(n.get("by", "")).lower() != "human"
        ]
    for text in sources:
        match = CONTRACT_RE.search(text)
        if not match:
            continue
        try:
            data = json.loads(match.group(1))
        except json.JSONDecodeError as e:
            raise ContractError([f"factory-contract block with invalid JSON: {e}"]) from None
        return parse_contract(data)
    return None


def contract_description(contract: Contract) -> str:
    """Proposal description: first, what the human needs in order to decide."""
    lines = [
        contract.goal,
        "",
        f"- **Output:** {contract.output}",
        f"- **Risk:** `{contract.reversibility_tier}`",
        "- **Done when:** " + "; ".join(contract.done_when),
        "",
        "```factory-contract",
        json.dumps({k: v for k, v in contract.to_dict().items() if k not in ("id", "title")}, ensure_ascii=False),
        "```",
    ]
    return "\n".join(lines)


def ready_tasks(board: Board) -> list[Task]:
    """Same as `kanvas.py ready`: todo tasks whose dependencies are all done."""
    tasks = task_map(board)
    return [t for t in board["tasks"] if view_state(t, tasks) == "todo"]


def contract_of(task: Task) -> tuple[Contract | None, str | None]:
    """The task's contract, and why it cannot run if it cannot: one answer for every caller."""
    try:
        contract = extract_contract(task)
    except ContractError as e:
        return None, f"invalid contract: {e}"
    return (contract, None) if contract is not None else (None, "no factory-contract block")


def contract_problem(task: Task) -> str | None:
    return contract_of(task)[1]


def has_contract(task: Task) -> bool:
    """Whether the task has a valid contract the factory can run."""
    return contract_problem(task) is None


def needs_contract(board: Board) -> list[Task]:
    """Tasks that are not done and have no valid contract, in board order.

    A task created in the board panel starts without one, and an invalid block counts too: the
    planner repairs it. It writes proposals with `kanvas.py edit`; for an approved task it adds
    the contract as a note, since Kanvas does not let agents edit approved tasks.
    """
    return [t for t in board["tasks"] if str(t.get("state", "")) != "done" and contract_problem(t)]


def proposal_batch(contracts: Sequence[Contract], group: str, prefix: str | None = None) -> dict[str, Any]:
    """Spec for `kanvas.py batch`: everything arrives as a proposal the human approves."""
    group_spec: dict[str, str] = {"name": group}
    if prefix:
        group_spec["prefix"] = prefix
    items = []
    for c in contracts:
        if not c.title:
            raise ContractError(["every proposed contract needs 'title'"])
        items.append({"title": c.title, "group": group, "desc": contract_description(c)})
    return {"groups": [group_spec], "tasks": items}


def kanvas_command(board_path: Path) -> list[str]:
    """The project copy (.agents/skills/kanvas/kanvas.py), `$KANVAS_CMD`, or `kanvas` on PATH."""
    env = os.environ.get("KANVAS_CMD")
    if env:
        return env.split()
    local = board_path.parent / ".agents" / "skills" / "kanvas" / "kanvas.py"
    if local.is_file():
        return [sys.executable, str(local)]
    if shutil.which("kanvas"):
        return ["kanvas"]
    raise BoardError("cannot find Kanvas: run `uvx kanvas-board init` in the project")


def run_kanvas(board_path: Path, args: Sequence[str], stdin: str | None = None) -> str:
    cmd = [*kanvas_command(board_path), *args, "--board", str(board_path)]
    result = subprocess.run(cmd, input=stdin, capture_output=True, text=True, encoding="utf-8", check=False)
    if result.returncode != 0:
        raise BoardError((result.stderr or result.stdout).strip() or f"kanvas exited with {result.returncode}")
    return result.stdout


def task_id_from_pr(branch: str, title: str = "") -> str | None:
    """The task a pull request delivers: `factory/QA-02` (or `factory/QA-02-docs`), else a title
    that starts with the id (`QA-02: ...`). Only `factory/` branches count, so unrelated PRs never move a task."""
    if not branch.startswith(BRANCH_PREFIX):
        return None
    match = TASK_IN_BRANCH_RE.match(branch) or TASK_IN_TITLE_RE.match(title)
    return match.group(1).upper() if match else None


def load_project_kanvas(board_path: Path) -> ModuleType | None:
    """The project's copy of the Kanvas CLI as a module, to write with its own lock and serializer."""
    local = board_path.parent / ".agents" / "skills" / "kanvas" / "kanvas.py"
    if not local.is_file():
        return None
    spec = importlib_util.spec_from_file_location("factory_project_kanvas", local)
    if spec is None or spec.loader is None:
        return None
    module = importlib_util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _write_board_fallback(board_path: Path, op: Callable[[Board], str | None]) -> str | None:
    """Without the project's Kanvas copy: same JSON shape, written atomically."""
    board = load_board(board_path)
    result = op(board)
    if result is not None:
        tmp = board_path.with_name(f"{board_path.name}.{os.getpid()}.tmp")
        tmp.write_text(json.dumps(board, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, board_path)
    return result


def mark_merged(board_path: Path, branch: str, pr: int, sha: str, title: str = "") -> str:
    """Accept the task a merged PR delivered (`done` plus a note). Idempotent: anything else is a no-op.

    Returns a one-line report. Never raises for "nothing to do": an unrelated branch, an unknown
    task, or a task that is already done.
    """
    task_id = task_id_from_pr(branch, title)
    if task_id is None:
        return f"skip: {branch} does not name a task (expected factory/<TASK-ID>)"
    short = sha[:7] if sha else "unknown"
    text = f"Merged via PR #{pr} ({short})."

    def op(board: Board) -> str | None:
        task = task_map(board).get(task_id)
        if task is None or task.get("state") == "done":
            return None
        previous = task.get("state", "todo")
        task["state"] = "done"
        task.setdefault("notes", []).append({"at": _utc_now(), "by": MERGE_AGENT, "text": text})
        return str(previous)

    kanvas = load_project_kanvas(board_path)
    if kanvas is not None:

        def kanvas_op(board: Board) -> str | None:
            result = op(board)
            if result is None:
                raise _NoChange
            return result

        try:
            previous = kanvas.mutate(str(board_path), kanvas_op)
        except _NoChange:
            previous = None
    else:
        previous = _write_board_fallback(board_path, op)

    if previous is None:
        task = task_map(load_board(board_path)).get(task_id)
        return f"skip: {task_id} is already done" if task else f"skip: {task_id} is not on the board"
    return f"marked {task_id} done ({previous} -> done) after PR #{pr} ({short})"


class _NoChange(Exception):
    """Aborts a Kanvas mutation so nothing is written when there is nothing to change."""


def _row(task: Task, cover: dict[str, str]) -> dict[str, Any]:
    contract, _ = contract_of(task)
    return {
        "id": task["id"],
        "title": task.get("title", ""),
        "tier": contract.reversibility_tier if contract else None,
        "yolo": cover.get(task["id"].upper()),
        "has_contract": contract is not None,
    }


def _print_needs_contract(board: Board, as_json: bool, states: str | None = None) -> None:
    wanted = {s.strip() for s in states.split(",")} if states else None
    rows = [
        {"id": t["id"], "title": t.get("title", ""), "state": t.get("state"), "problem": contract_problem(t)}
        for t in needs_contract(board)
        if wanted is None or str(t.get("state")) in wanted
    ]
    if as_json:
        print(json.dumps(rows, ensure_ascii=False, indent=2))
    elif not rows:
        print("Every task has a contract.")
    for row in [] if as_json else rows:
        print(f"{row['id']}  [{row['state']}]  {row['title']}  - {row['problem']}")


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="factory.kanvas_sync", description=__doc__.split("\n")[0])
    parser.add_argument("--board", type=Path, help="path to kanvas.json (searched upward by default)")
    parser.add_argument("--as", dest="agent", default=os.environ.get("KANVAS_AGENT", AGENT_NAME))
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("validate", help="validate the board and its contracts")
    r = sub.add_parser("ready", help="unblocked tasks ready to start")
    r.add_argument("--json", action="store_true")
    nc = sub.add_parser("needs-contract", help="tasks without a factory-contract block")
    nc.add_argument("--json", action="store_true")
    nc.add_argument("--state", help="only these states, comma separated (e.g. proposed,todo)")
    c = sub.add_parser("contract", help="extract a task's contract")
    c.add_argument("id")
    c.add_argument("-o", "--output", type=Path)
    p = sub.add_parser("propose", help="propose contracts as new tasks (via kanvas batch)")
    p.add_argument("contracts", nargs="+", type=Path)
    p.add_argument("--group", required=True)
    p.add_argument("--prefix")
    p.add_argument("--dry-run", action="store_true", help="print the batch without writing it")
    s = sub.add_parser("start", help="todo -> doing (via kanvas start)")
    s.add_argument("id")
    s.add_argument("--plan", required=True)
    f = sub.add_parser("finish", help="doing -> review/done (via kanvas finish)")
    f.add_argument("id")
    summary = f.add_mutually_exclusive_group(required=True)
    summary.add_argument("--summary")
    summary.add_argument("--summary-file", type=Path)
    n = sub.add_parser("note", help="append a note (via kanvas note)")
    n.add_argument("id")
    n.add_argument("text")
    a = sub.add_parser("actionable", help="tasks ready to start, or to resume because the human replied")
    a.add_argument("--json", action="store_true")
    pf = sub.add_parser("proposal-feedback", help="proposed tasks with unread human comments")
    pf.add_argument("--json", action="store_true")
    sub.add_parser("runnable", help="exit 0 if a task can run or be contracted, 1 otherwise")
    fb = sub.add_parser("feedback", help="unread human notes on a task")
    fb.add_argument("id")
    fb.add_argument("--json", action="store_true")
    ak = sub.add_parser("ack", help="mark a task's unread human notes as read by the agent")
    ak.add_argument("id")
    m = sub.add_parser("mark-merged", help="mark the task of a merged factory/<TASK-ID> PR as done (idempotent)")
    m.add_argument("--branch", required=True, help="head branch of the merged PR, e.g. factory/QA-02")
    m.add_argument("--pr", type=int, required=True)
    m.add_argument("--sha", default="", help="merge commit")
    m.add_argument("--title", default="", help="PR title, used when the branch is factory/<anything>")
    args = parser.parse_args(argv)

    if args.cmd == "mark-merged":
        return _main_mark_merged(args)
    if args.cmd in ("actionable", "runnable", "feedback", "ack", "proposal-feedback"):
        from factory import feedback

        forwarded = ["--board", str(args.board)] if args.board else []
        forwarded.append(args.cmd)
        if getattr(args, "id", None):
            forwarded.append(args.id)
        if getattr(args, "json", False):
            forwarded.append("--json")
        return feedback.main(forwarded)

    try:
        board_path = args.board or find_board()
        board = load_board(board_path)
        if args.cmd == "validate":
            errors, warnings = validate_board(board)
            for e in errors:
                print(f"error: {e}")
            for wmsg in warnings:
                print(f"warning: {wmsg}")
            if not errors:
                print(f"OK: {len(board['tasks'])} tasks in {len(board['groups'])} groups ({board_path})")
            return 1 if errors else 0
        if args.cmd == "ready":
            cover = yolo_cover(board)
            rows = [_row(t, cover) for t in ready_tasks(board)]
            if args.json:
                print(json.dumps(rows, ensure_ascii=False, indent=2))
            elif not rows:
                print("No tasks ready: ask the human to approve proposals or review tasks in review.")
            for row in [] if args.json else rows:
                yolo = f"  (YOLO via {row['yolo']})" if row["yolo"] else ""
                print(f"{row['id']}  [{row['tier'] or 'no contract'}]  {row['title']}{yolo}")
            return 0
        if args.cmd == "needs-contract":
            _print_needs_contract(board, args.json, args.state)
            return 0
        if args.cmd == "contract":
            task = task_map(board).get(args.id.upper())
            if task is None:
                raise BoardError(f"task {args.id} does not exist")
            found = extract_contract(task)
            if found is None:
                raise BoardError(f"{task['id']} has no factory-contract block")
            data = {"id": task["id"], "title": task.get("title", ""), **found.to_dict()}
            text = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
            if args.output:
                args.output.parent.mkdir(parents=True, exist_ok=True)
                args.output.write_text(text, encoding="utf-8")
                print(f"wrote {args.output}")
            else:
                sys.stdout.write(text)
            return 0
        if args.cmd == "propose":
            spec = proposal_batch([load_contract(p) for p in args.contracts], args.group, args.prefix)
            payload = json.dumps(spec, ensure_ascii=False, indent=2)
            if args.dry_run:
                print(payload)
                return 0
            print(run_kanvas(board_path, ["batch", "--as", args.agent], stdin=payload), end="")
            return 0
        if args.cmd == "start":
            print(run_kanvas(board_path, ["start", args.id, "-m", args.plan, "--as", args.agent]), end="")
            return 0
        if args.cmd == "finish":
            text = args.summary if args.summary is not None else args.summary_file.read_text(encoding="utf-8")
            print(run_kanvas(board_path, ["finish", args.id, "--stdin", "--as", args.agent], stdin=text), end="")
            try:
                from factory.attempts import mark_delivered

                mark_delivered(board_path.parent, args.id)
            except Exception:
                pass
            return 0
        print(run_kanvas(board_path, ["note", args.id, args.text, "--as", args.agent]), end="")
        return 0
    except (BoardError, ContractError, OSError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 1


def _main_mark_merged(args: argparse.Namespace) -> int:
    """No board means the project does not use Kanvas: nothing to do, and not an error."""
    try:
        board_path = args.board or find_board()
    except BoardError:
        print("skip: no kanvas.json; this project does not use Kanvas")
        return 0
    if not board_path.is_file():
        print(f"skip: {board_path} does not exist")
        return 0
    try:
        print(mark_merged(board_path, args.branch, args.pr, args.sha, args.title))
        errors, _ = validate_board(load_board(board_path))
    except (BoardError, OSError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    for msg in errors:
        print(f"error: {msg}", file=sys.stderr)
    return 1 if errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
