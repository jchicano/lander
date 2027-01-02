"""Needs you: one digest of everything waiting on a human decision.

From the Kanvas board (`kanvas.json`):
- proposals waiting for approval (`proposed`), including any unread comments for the planner,
- finished work waiting for review (`review`),
- work in progress with no update for `--stale-days` (default 3),
- tasks whose agent is waiting for your answer (a Kanvas question),
- tasks the loop stopped: stalled (the same failure twice), out of time or attempts
  (budget), blocked, or waiting on crash recovery (`.factory/state/attempts/`),
- deliveries a crash left half done (an open PR whose task is still in progress, or two
  open PRs for one task), when the pull requests are read.

From open pull requests (via `gh pr list`, or `--prs-json` for offline runs and tests):
- PRs rejected by test integrity (a failed `test-integrity` check),
- PRs whose checks failed,
- `factory:tier-3-human` PRs, which only a human can merge,
- `factory:tier-2-review` PRs that are stuck (failing checks, conflicts) or older than `--stale-days`,
- any other factory PR (`factory:*` label or `factory/*` branch) that is stuck or stale.

If `gh` is missing or not signed in, the digest says so and still reports the board.

    python -m factory.needs_you
    python -m factory.needs_you --stale-days 5 --format json
    python -m factory.needs_you --prs-json prs.json --exit-nonzero-if-action-needed
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
from collections.abc import Sequence
from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from factory.kanvas_sync import BoardError, contract_problem, find_board, load_board

PR_FIELDS = "number,title,url,headRefName,labels,createdAt,updatedAt,isDraft,mergeStateStatus,statusCheckRollup"
STUCK_STATES = frozenset({"BLOCKED", "DIRTY", "UNSTABLE", "BEHIND"})
FAILED_CONCLUSIONS = frozenset({"FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"})
FAILED_STATES = frozenset({"FAILURE", "ERROR"})
INTEGRITY_LABEL = "factory:test-integrity-failed"
TIER2 = "factory:tier-2-review"
TIER3 = "factory:tier-3-human"
NOTHING = "Nothing needs your attention right now."


@dataclass(frozen=True)
class Item:
    kind: str  # approve | review | stalled | sign-off | tier-2 | factory-pr
    ref: str  # task id or "#<pr>"
    title: str
    why: str
    age_days: int | None = None
    stale: bool = False
    url: str = ""


@dataclass
class Digest:
    items: list[Item] = field(default_factory=list)
    notes: list[str] = field(default_factory=list)

    @property
    def action_needed(self) -> bool:
        return bool(self.items)

    def to_dict(self) -> dict[str, Any]:
        return {"action_needed": self.action_needed, "items": [asdict(i) for i in self.items], "notes": self.notes}


def parse_time(value: object) -> datetime | None:
    """ISO 8601 timestamps as Kanvas and GitHub write them (`2026-12-17T09:00:27Z`)."""
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def last_update(task: dict[str, Any]) -> datetime | None:
    """Most recent timestamp on a task: creation, start, or any note."""
    stamps = [parse_time(task.get("at"))]
    started = task.get("started")
    if isinstance(started, dict):
        stamps.append(parse_time(started.get("at")))
    notes = task.get("notes")
    for note in notes if isinstance(notes, list) else []:
        if isinstance(note, dict):
            stamps.append(parse_time(note.get("at")))
    known = [s for s in stamps if s is not None]
    return max(known) if known else None


def _age(since: datetime | None, now: datetime) -> int | None:
    return None if since is None else max(0, (now - since) // timedelta(days=1))


def proposal_comment_note(root: Path, task: dict[str, Any]) -> str:
    from factory.feedback import pending_notes

    notes = pending_notes(root, task)
    if not notes:
        return ""
    quote = " ".join(str(notes[-1].get("text", "")).split())
    if len(quote) > 160:
        quote = quote[:157] + "..."
    return f'; {len(notes)} unread comment(s) for the planner: "{quote}"'


def board_items(board: dict[str, Any], now: datetime, stale_days: int, root: Path | None = None) -> list[Item]:
    items: list[Item] = []
    for task in board["tasks"]:
        state = task.get("state")
        age = _age(last_update(task), now)
        stale = age is not None and age >= stale_days
        title = str(task.get("title", ""))
        problem = contract_problem(task)
        if state == "proposed":
            why = "proposal waiting for your approval"
            if problem:
                why += f" ({problem}: the planner can add or fix it)"
            if root is not None:
                why += proposal_comment_note(root, task)
            items.append(Item("approve", task["id"], title, why, age, stale))
        elif state == "todo" and problem:
            items.append(
                Item("contract", task["id"], title, f"cannot run: {problem}; add or fix it in the board", age, stale)
            )
        elif state == "review":
            items.append(Item("review", task["id"], title, "finished work waiting for your review", age, stale))
        elif state == "doing" and open_question(task):
            items.append(
                Item("question", task["id"], title, "waiting for your answer: " + open_question(task), age, stale)
            )
        elif state == "doing" and stale:
            items.append(Item("stalled", task["id"], title, f"in progress with no update for {age} days", age, True))
    return items


def open_question(task: dict[str, Any]) -> str:
    """The question an agent asked on a task in progress, while it waits (same rule as Kanvas)."""
    notes = task.get("notes")
    if task.get("state") != "doing" or not isinstance(notes, list) or not notes:
        return ""
    last = notes[-1]
    if not isinstance(last, dict) or last.get("by") == "human":
        return ""
    text = str(last.get("text", ""))
    return text[len("Question:") :].strip()[:300] if text.startswith("Question:") else ""


STOPPED_LABELS = {
    "stall": "stalled: the same failure happened twice in this attempt window",
    "budget": "out of time budget",
    "attempts": "out of attempts",
    "blocked": "blocked: the agent needs a decision",
    "replan": "needs replan: the human corrected this task twice",
}


def stopped_items(root: Path, board: dict[str, Any] | None, answered: set[str] | None = None) -> list[Item]:
    """Tasks the loop stopped, from the persisted attempt state."""
    from factory.attempts import all_records

    tasks = (board or {}).get("tasks", [])
    titles = {str(t.get("id", "")).upper(): str(t.get("title", "")) for t in tasks}
    states = {str(t.get("id", "")).upper(): t.get("state") for t in tasks}
    items = []
    for record in all_records(root):
        stopped = record.get("stopped")
        task = str(record.get("task", "")).upper()
        decision = str(stopped.get("decision", "")) if isinstance(stopped, dict) else ""
        if not isinstance(stopped, dict) or states.get(task) == "done":
            continue
        if states.get(task) == "review" and decision != "replan":
            continue
        if answered and task in answered:
            continue
        why = str(stopped.get("reason", "")) or STOPPED_LABELS.get(decision, decision)
        items.append(Item("stopped", task, titles.get(task, ""), why))
    return items


def _labels(pr: dict[str, Any]) -> list[str]:
    labels = pr.get("labels")
    out = []
    for label in labels if isinstance(labels, list) else []:
        name = label.get("name") if isinstance(label, dict) else label
        if isinstance(name, str):
            out.append(name)
    return out


def failed_checks(pr: dict[str, Any]) -> list[tuple[str, str]]:
    """(name, link) of the checks that failed on the PR head, from `statusCheckRollup`."""
    rollup = pr.get("statusCheckRollup")
    out: list[tuple[str, str]] = []
    for check in rollup if isinstance(rollup, list) else []:
        if not isinstance(check, dict):
            continue
        conclusion = str(check.get("conclusion") or check.get("state") or "").upper()
        if conclusion in FAILED_CONCLUSIONS or conclusion in FAILED_STATES:
            name = str(check.get("name") or check.get("context") or "check")
            out.append((name, str(check.get("detailsUrl") or check.get("targetUrl") or "")))
    return out


def pr_items(prs: Sequence[dict[str, Any]], now: datetime, stale_days: int) -> list[Item]:
    items: list[Item] = []
    for pr in prs:
        labels = _labels(pr)
        branch = str(pr.get("headRefName", ""))
        is_factory = branch.startswith("factory/") or any(n.startswith("factory:") for n in labels)
        if not is_factory or pr.get("isDraft"):
            continue
        age = _age(parse_time(pr.get("createdAt")), now)
        stale = age is not None and age >= stale_days
        merge_state = str(pr.get("mergeStateStatus") or "").upper()
        stuck = merge_state in STUCK_STATES
        ref, title, url = f"#{pr.get('number')}", str(pr.get("title", "")), str(pr.get("url", ""))
        problem = f"merge state {merge_state.lower()}" if stuck else f"open for {age} days"
        failed = failed_checks(pr)
        if INTEGRITY_LABEL in labels or any("integrity" in name.lower() for name, _ in failed):
            link = next((u for name, u in failed if "integrity" in name.lower() and u), url)
            items.append(
                Item(
                    "integrity",
                    ref,
                    title,
                    "test integrity rejected this PR: its tests do not prove the change or were weakened "
                    "(see the factory-gate comment for the reason)",
                    age,
                    stale,
                    link,
                )
            )
            continue
        if failed:
            names = ", ".join(name for name, _ in failed)
            items.append(Item("ci-failed", ref, title, f"checks failed: {names}", age, stale, failed[0][1] or url))
            continue
        if TIER3 in labels:
            items.append(Item("sign-off", ref, title, "tier-3: only a human can merge it", age, stale, url))
        elif TIER2 in labels:
            if stuck or stale:
                items.append(Item("tier-2", ref, title, f"tier-2 {problem}", age, stale, url))
        elif stuck or stale:
            items.append(Item("factory-pr", ref, title, f"factory PR {problem}", age, stale, url))
    return items


def fetch_prs() -> tuple[list[dict[str, Any]] | None, str | None]:
    """Open PRs through `gh`; (None, reason) when GitHub cannot be read."""
    if shutil.which("gh") is None:
        return None, "GitHub: gh is not installed, so pull requests were not checked."
    cmd = ["gh", "pr", "list", "--state", "open", "--limit", "100", "--json", PR_FIELDS]
    try:
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=60, check=False)
    except (OSError, subprocess.TimeoutExpired) as e:
        return None, f"GitHub: could not run gh ({e}), so pull requests were not checked."
    if result.returncode != 0:
        reason = (result.stderr or result.stdout).strip().splitlines()
        first = reason[0] if reason else f"exit code {result.returncode}"
        return None, f"GitHub: gh failed ({first}), so pull requests were not checked."
    return _pr_list(json.loads(result.stdout or "[]")), None


def _pr_list(data: object) -> list[dict[str, Any]]:
    if not isinstance(data, list) or not all(isinstance(x, dict) for x in data):
        raise ValueError("pull requests must be a JSON list of objects (gh pr list --json)")
    return data


SECTIONS = (
    ("approve", "Proposals to approve"),
    ("contract", "Tasks waiting for a contract"),
    ("review", "Finished work to review"),
    ("question", "Questions waiting for your answer"),
    ("recovery", "Deliveries interrupted by a crash"),
    ("resume", "Answered by you, waiting for the agent to resume"),
    ("stopped", "Tasks the loop stopped (stalled, out of budget, blocked)"),
    ("stalled", "Stalled in progress"),
    ("integrity", "Pull requests rejected by test integrity"),
    ("ci-failed", "Pull requests with failing checks"),
    ("sign-off", "Pull requests that need your sign-off (tier-3)"),
    ("tier-2", "Tier-2 pull requests that are stuck or stale"),
    ("factory-pr", "Other factory pull requests that are stuck or stale"),
)


def render_markdown(digest: Digest, stale_days: int) -> str:
    lines: list[str] = []
    if digest.action_needed:
        lines.append(f"# Needs you ({len(digest.items)})")
        for kind, heading in SECTIONS:
            group = [i for i in digest.items if i.kind == kind]
            if not group:
                continue
            lines += ["", f"## {heading}"]
            for i in group:
                ref = f"[{i.ref}]({i.url})" if i.url else i.ref
                age = f", {i.age_days} days" if i.age_days is not None else ""
                flag = f" **(waiting {stale_days}+ days)**" if i.stale and i.kind not in ("stalled",) else ""
                lines.append(f"- {ref} {i.title}: {i.why}{age}{flag}")
    else:
        lines.append(NOTHING)
    if digest.notes:
        lines.append("")
        lines += [f"> {n}" for n in digest.notes]
    return "\n".join(lines) + "\n"


TASK_IN_BRANCH_RE = re.compile(r"^factory/([A-Za-z][A-Za-z0-9]*-\d+)(?:-|$)")


def recovery_items(board: dict[str, Any], prs: list[dict[str, Any]]) -> list[Item]:
    """Deliveries a crash left half done, read from the board and the open PRs.

    A session can die after opening the PR but before handing the task over: the PR is open
    while the task is still in progress. Two open PRs for the same task are a duplicate delivery.
    """
    states = {str(t.get("id", "")).upper(): str(t.get("state", "")) for t in board.get("tasks", [])}
    titles = {str(t.get("id", "")).upper(): str(t.get("title", "")) for t in board.get("tasks", [])}
    by_task: dict[str, list[dict[str, Any]]] = {}
    for pr in prs:
        match = TASK_IN_BRANCH_RE.match(str(pr.get("headRefName", "")))
        if match and not pr.get("isDraft"):
            by_task.setdefault(match.group(1).upper(), []).append(pr)
    items = []
    for task, task_prs in sorted(by_task.items()):
        url = str(task_prs[0].get("url", ""))
        numbers = ", ".join(f"#{p.get('number')}" for p in task_prs)
        if len(task_prs) > 1:
            items.append(
                Item(
                    "recovery", task, titles.get(task, ""), f"more than one open PR for this task ({numbers})", url=url
                )
            )
        elif states.get(task) == "doing":
            items.append(
                Item(
                    "recovery",
                    task,
                    titles.get(task, ""),
                    f"PR {numbers} is open but the task is still in progress: the delivery was interrupted; "
                    f"run recover {task} --apply to hand it over",
                    url=url,
                )
            )
    return items


def resume_items(root: Path, board_path: Path, board: dict[str, Any]) -> list[Item]:
    """Tasks the human answered or sent back, waiting for the agent to pick them up again."""
    from factory.feedback import actionable

    try:
        resume = actionable(root, board_path)["resume"]
    except Exception:
        return []
    titles = {str(t.get("id", "")).upper(): str(t.get("title", "")) for t in board.get("tasks", [])}
    items = []
    for item in resume:
        task_id = str(item["id"]).upper()
        notes = item.get("notes") or []
        quote = f': "{str(notes[-1]["text"]).strip()[:160]}"' if notes else ""
        items.append(
            Item(
                "resume",
                task_id,
                titles.get(task_id, str(item.get("title", ""))),
                f"you replied; waiting for the agent to resume on {item['branch']} ({item['reason']}){quote}",
            )
        )
    return items


def build(board_path: Path | None, prs: list[dict[str, Any]] | None, now: datetime, stale_days: int) -> Digest:
    digest = Digest()
    if board_path is None:
        digest.notes.append("Kanvas: no kanvas.json found, so the board was not checked.")
    else:
        board = load_board(board_path)
        root = board_path.parent
        digest.items += board_items(board, now, stale_days, root)
        digest.items += resume_items(root, board_path, board)
        answered = {i.ref for i in digest.items if i.kind == "resume"}
        asked = {i.ref for i in digest.items if i.kind == "question"}
        digest.items += [i for i in stopped_items(root, board, answered) if i.ref not in asked]
        if prs is not None:
            recovered = recovery_items(board, prs)
            ids = {i.ref for i in recovered}
            digest.items = [i for i in digest.items if not (i.kind in ("question", "stalled") and i.ref in ids)]
            digest.items += recovered
        digest.notes += doctor_notes(board_path)
    if prs is not None:
        digest.items += pr_items(prs, now, stale_days)
    return digest


def doctor_notes(board: Path) -> list[str]:
    """Broken project setup, as the doctor sees it, so the digest shows it without a separate command."""
    try:
        from factory.doctor import run_checks
        from factory.loop_common import project_root

        checks = run_checks(project_root(board), board)
    except Exception as e:  # the digest must still be produced if the doctor cannot run
        return [f"Doctor: could not run ({e})."]
    setup = {"engine", "board", "lessons"}
    return [f"Doctor: {c.name}: {c.detail}" for c in checks if c.status == "fail" and c.name in setup]


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="factory.needs_you", description=__doc__.split("\n")[0])
    parser.add_argument("--board", type=Path, help="path to kanvas.json (searched upward by default)")
    parser.add_argument("--stale-days", type=int, default=3, help="days without updates before something is stale")
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--prs-json", type=Path, help="open PRs as `gh pr list --json` output, instead of calling gh")
    source.add_argument("--no-github", action="store_true", help="only read the Kanvas board")
    parser.add_argument("--format", choices=("markdown", "json"), default="markdown")
    parser.add_argument("--now", help="reference time (ISO 8601), for reproducible runs")
    parser.add_argument(
        "--exit-nonzero-if-action-needed", action="store_true", help="exit 1 when something needs you (for automations)"
    )
    args = parser.parse_args(argv)
    if args.stale_days < 0:
        parser.error("--stale-days must be zero or more")
    now = parse_time(args.now) if args.now else datetime.now(timezone.utc)
    if now is None:
        parser.error(f"--now is not an ISO 8601 time: {args.now}")

    try:
        try:
            board_path: Path | None = args.board or find_board()
        except BoardError:
            board_path = None
        prs: list[dict[str, Any]] | None = None
        note: str | None = None
        if args.prs_json:
            prs = _pr_list(json.loads(args.prs_json.read_text(encoding="utf-8")))
        elif not args.no_github:
            prs, note = fetch_prs()
        digest = build(board_path, prs, now, args.stale_days)
    except (BoardError, OSError, ValueError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 2
    if note:
        digest.notes.append(note)

    if args.format == "json":
        print(json.dumps(digest.to_dict(), ensure_ascii=False, indent=2))
    else:
        sys.stdout.write(render_markdown(digest, args.stale_days))
    return 1 if args.exit_nonzero_if_action_needed and digest.action_needed else 0


if __name__ == "__main__":
    raise SystemExit(main())
