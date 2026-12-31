"""Crash recovery and delivery idempotency for a task delivered through a GitHub pull request.

A session can die between two steps: after pushing the branch but before opening the PR, after
opening the PR but before finishing the task in Kanvas, or after the merge but before the board
was synced. Running the same step again must not duplicate anything. `recover` looks at what
already exists and says the next step; with `--apply` it performs only the steps that are safe
to repeat and never duplicates a branch push side effect or a PR.

    .factory/run recover QA-02            # report the next step
    .factory/run recover QA-02 --apply    # finish the delivery steps that are missing
    .factory/run recover --all            # every task in doing, e.g. at the start of an automation

Pull requests come from `gh` when it is available and signed in, else from the GitHub REST API
with `GITHUB_TOKEN` or `GH_TOKEN`. Without either, recovery still reports the local and remote
branch state and says that PRs could not be read.

Next steps: `start`, `continue`, `push`, `open-pr`, `wait-for-gate`,
`finish-task`, `sync-board`, `reopened`, `done`, `needs-you`.
Exit codes: 0 ok, 1 needs you (with --exit-nonzero-if-action-needed), 2 error.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
from collections.abc import Sequence
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from factory.kanvas_sync import load_board, mark_merged, task_map
from factory.loop_common import LoopError, board_path, check_task_id, git, kanvas, parse_iso, project_root, surface

BRANCH_PREFIX = "factory/"


@dataclass
class PullRequest:
    number: int
    state: str  # open | closed
    merged: bool
    head: str
    url: str = ""
    merge_sha: str = ""
    merged_at: str = ""


@dataclass
class Plan:
    task: str
    state: str
    next_step: str
    reason: str
    branch: str = ""
    local_branch: bool = False
    remote_branch: bool = False
    unpushed_commits: int = 0
    pull_requests: list[dict[str, Any]] = field(default_factory=list)
    actions: list[str] = field(default_factory=list)
    needs_you: bool = False


def repo_slug(root: Path) -> str | None:
    if os.environ.get("GITHUB_REPOSITORY"):
        return os.environ["GITHUB_REPOSITORY"]
    url = git(root, "remote", "get-url", "origin") or ""
    if "github.com" not in url:
        return None
    tail = url.split("github.com", 1)[1].lstrip(":/")
    return tail[:-4] if tail.endswith(".git") else tail


def fetch_pull_requests(root: Path, branch: str) -> tuple[list[PullRequest] | None, str]:
    slug = repo_slug(root)
    if shutil.which("gh") and slug:
        result = subprocess.run(
            [
                "gh",
                "pr",
                "list",
                "--repo",
                slug,
                "--head",
                branch,
                "--state",
                "all",
                "--limit",
                "20",
                "--json",
                "number,state,mergedAt,headRefName,url,mergeCommit",
            ],
            cwd=root,
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode == 0:
            prs = []
            for item in json.loads(result.stdout or "[]"):
                merge = item.get("mergeCommit") or {}
                prs.append(
                    PullRequest(
                        int(item["number"]),
                        str(item["state"]).lower(),
                        bool(item.get("mergedAt")),
                        str(item.get("headRefName", "")),
                        str(item.get("url", "")),
                        str(merge.get("oid") or ""),
                        str(item.get("mergedAt") or ""),
                    )
                )
            return prs, "gh"
    token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
    if token and slug:
        owner = slug.split("/", 1)[0]
        url = f"https://api.github.com/repos/{slug}/pulls?state=all&head={owner}:{branch}&per_page=20"
        request = urllib.request.Request(
            url, headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json"}
        )
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                data = json.loads(response.read().decode("utf-8"))
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as e:
            return None, f"GitHub API failed: {e}"
        return [
            PullRequest(
                int(p["number"]),
                str(p["state"]),
                bool(p.get("merged_at")),
                str(p["head"]["ref"]),
                str(p.get("html_url", "")),
                str(p.get("merge_commit_sha") or ""),
                str(p.get("merged_at") or ""),
            )
            for p in data
        ], "api"
    return None, "pull requests not read: neither gh nor GITHUB_TOKEN is available"


def branches_for(root: Path, task: str) -> tuple[bool, bool, str]:
    """(local, remote, branch) for factory/<TASK> or factory/<TASK>-suffix."""

    def match(names: list[str]) -> str | None:
        exact = f"{BRANCH_PREFIX}{task}"
        for name in names:
            short = name.split("/", 1)[1] if name.startswith("origin/") else name
            if short.lower() == exact.lower() or short.lower().startswith(exact.lower() + "-"):
                return short
        return None

    local = match((git(root, "for-each-ref", "--format=%(refname:short)", "refs/heads/") or "").splitlines())
    remote = match((git(root, "for-each-ref", "--format=%(refname:short)", "refs/remotes/origin/") or "").splitlines())
    branch = local or remote or f"{BRANCH_PREFIX}{task}"
    return local is not None, remote is not None, branch


def reopened_after_merge(task: dict[str, Any], merged_at: str) -> bool:
    """Whether someone reopened the task for more work after its PR was merged.

    A human note or a new start after the merge is a follow-up request, not a crashed board
    sync: recovery must not mark the task done again.
    """
    merged = parse_iso(merged_at)
    if merged is None:
        return False
    notes = task.get("notes")
    for note in notes if isinstance(notes, list) else []:
        if not isinstance(note, dict) or str(note.get("by", "")).lower() != "human":
            continue
        at = parse_iso(note.get("at"))
        if at is not None and at > merged:
            return True
    started = task.get("started")
    if isinstance(started, dict):
        at = parse_iso(started.get("at"))
        if at is not None and at > merged:
            return True
    return False


def plan_task(
    root: Path,
    board: Path,
    task_id: str,
    base: str,
    prs_override: list[PullRequest] | None = None,
    read_prs: bool = True,
) -> Plan:
    tasks = task_map(load_board(board))
    task = tasks.get(task_id)
    if task is None:
        raise LoopError(f"{task_id} is not on the board")
    state = str(task.get("state"))
    local, remote, branch = branches_for(root, task_id)
    plan = Plan(task_id, state, "continue", "", branch, local, remote)

    if prs_override is not None:
        prs: list[PullRequest] | None = prs_override
    elif read_prs:
        git(root, "fetch", "--quiet", "origin")
        prs, note = fetch_pull_requests(root, branch)
        if prs is None:
            plan.actions.append(note)
    else:
        prs = None
    plan.pull_requests = [asdict(p) for p in prs or [] if p.head == branch or p.head.startswith(branch)]

    if local and remote:
        count = git(root, "rev-list", "--count", f"origin/{branch}..{branch}")
        plan.unpushed_commits = int(count) if count and count.isdigit() else 0

    merged = [p for p in prs or [] if p.merged and (p.head == branch or p.head.startswith(branch))]
    open_prs = [
        p for p in prs or [] if p.state == "open" and not p.merged and (p.head == branch or p.head.startswith(branch))
    ]
    closed = [
        p for p in prs or [] if p.state == "closed" and not p.merged and (p.head == branch or p.head.startswith(branch))
    ]

    if state == "done":
        plan.next_step, plan.reason = "done", "the task is done"
    elif merged:
        pr = merged[-1]
        if state == "done":
            plan.next_step, plan.reason = "done", "merged and done"
        elif reopened_after_merge(task, pr.merged_at):
            plan.next_step = "reopened"
            plan.reason = (
                f"PR #{pr.number} was merged, but {task_id} was reopened after the merge with new work; "
                "do not mark it done"
            )
        else:
            plan.next_step = "sync-board"
            plan.reason = f"PR #{pr.number} is merged but {task_id} is {state}: mark it done"
    elif len(open_prs) > 1:
        plan.next_step, plan.reason, plan.needs_you = "needs-you", "more than one open PR for this branch", True
    elif open_prs:
        if state == "doing":
            plan.next_step = "finish-task"
            plan.reason = f"PR #{open_prs[0].number} is open but {task_id} is still doing: hand it over for review"
        else:
            plan.next_step, plan.reason = "wait-for-gate", f"PR #{open_prs[0].number} is open; the gate or you decide"
    elif closed and not remote:
        plan.next_step, plan.reason, plan.needs_you = (
            "needs-you",
            f"PR #{closed[-1].number} was closed without merging",
            True,
        )
    elif remote and plan.unpushed_commits:
        plan.next_step, plan.reason = "push", f"{plan.unpushed_commits} commit(s) not pushed yet"
    elif remote:
        plan.next_step, plan.reason = "open-pr", "the branch is pushed but no PR exists"
    elif local:
        plan.next_step, plan.reason = "continue", "local branch exists; keep working, then push and open the PR"
    elif state == "doing":
        plan.next_step, plan.reason = "continue", "in progress, no branch yet"
    else:
        plan.next_step, plan.reason = "start", f"{state}: not started"
    if prs is None and remote and plan.next_step in ("open-pr", "wait-for-gate"):
        plan.reason += " (could not check PRs)"
    return plan


def apply_plan(root: Path, board: Path, plan: Plan, base: str) -> list[str]:
    done: list[str] = []
    if plan.next_step == "finish-task":
        pr = next(p for p in plan.pull_requests if p["state"] == "open")
        summary = f"Delivered in PR #{pr['number']}: {pr['url']}".strip()
        ok, out = kanvas(board, "--as", "factory", "finish", plan.task, "-m", summary)
        done.append("task handed over for review" if ok else f"could not finish the task: {out}")
    elif plan.next_step == "sync-board":
        pr = [p for p in plan.pull_requests if p["merged"]][-1]
        done.append(mark_merged(board, plan.branch, int(pr["number"]), str(pr.get("merge_sha") or "")))
    elif plan.next_step == "needs-you":
        done.append(surface(board, plan.task, f"RECOVERY: {plan.reason}"))
    else:
        done.append(f"nothing to apply: next step is {plan.next_step}")
    return done


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="factory.recover", description=__doc__.split("\n")[0])
    parser.add_argument("task", nargs="?", help="task id, e.g. QA-02")
    parser.add_argument("--all", action="store_true", help="every task in doing")
    parser.add_argument("--board", type=Path, help="path to kanvas.json")
    parser.add_argument("--repo", type=Path, default=Path("."), help="git repository")
    parser.add_argument("--base", default="master")
    parser.add_argument("--apply", action="store_true", help="perform the safe, repeatable delivery steps")
    parser.add_argument("--no-github", action="store_true", help="do not look up pull requests")
    parser.add_argument("--prs-json", type=Path, help="pull requests as a JSON list (tests and offline runs)")
    parser.add_argument("--format", choices=("text", "json"), default="text")
    parser.add_argument("--exit-nonzero-if-action-needed", action="store_true")
    args = parser.parse_args(argv)
    if not args.task and not args.all:
        parser.error("give a task id or --all")

    board = board_path(args.board)
    if board is None or not board.is_file():
        print("error: no kanvas.json found", file=sys.stderr)
        return 2
    root = args.repo.resolve() if args.repo != Path(".") else project_root(board)
    try:
        if args.all:
            ids = [str(t["id"]) for t in load_board(board)["tasks"] if t.get("state") == "doing"]
        else:
            ids = [check_task_id(args.task)]
        override = None
        if args.prs_json:
            raw = json.loads(args.prs_json.read_text(encoding="utf-8"))
            override = [
                PullRequest(
                    int(p["number"]),
                    str(p["state"]),
                    bool(p.get("merged", False)),
                    str(p["head"]),
                    str(p.get("url", "")),
                    str(p.get("merge_sha", "")),
                    str(p.get("merged_at", p.get("mergedAt", ""))),
                )
                for p in raw
            ]
        plans = [plan_task(root, board, i, args.base, override, read_prs=not args.no_github) for i in ids]
        applied = {p.task: apply_plan(root, board, p, args.base) for p in plans} if args.apply else {}
    except (LoopError, OSError, ValueError, KeyError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 2

    if args.format == "json":
        print(json.dumps([{**asdict(p), "applied": applied.get(p.task, [])} for p in plans], indent=2))
    elif not plans:
        print("No task in progress: nothing to recover.")
    else:
        for p in plans:
            print(f"{p.task} ({p.state}): next step {p.next_step} - {p.reason}")
            for line in applied.get(p.task, []):
                print(f"  applied: {line}")
    needs = any(p.needs_you for p in plans)
    return 1 if needs and args.exit_nonzero_if_action_needed else 0


if __name__ == "__main__":
    raise SystemExit(main())
