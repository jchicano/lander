---
name: execute-contract
description: Autonomously carry out a task approved on the Kanvas board from its contract, with a failing test first, real evidence, atomic commits, and a stall exit. Use it when a ready task (kanvas_sync ready) needs to be implemented.
---

# Execute a contract

The contract is the only source of truth: if something is not in it, you do not do it. You work on a `factory/<ID>` branch inside your worktree.

This runs unattended: **never wait on an interactive prompt**. When you need the human, use
`kanvas.py ask` on the task (and say the same in your final message), then stop. `kanvas_sync
actionable` already leaves out tasks without a contract; the automation asks you to contract them
first when the description is concrete enough (a note signed `factory-planner` on an approved task,
or `edit` on a proposal). If the description is too vague for `done_when` criteria, do not guess:
note the question on the board and stop.

## 0. Pick up the task
First ask the board what is actionable. It lists tasks ready to start and tasks ready to
**resume** because the human replied on the board or sent the task back from review, with the
unread human notes:
```bash
.factory/run kanvas_sync actionable
```
Prefer a task under "Ready to resume". Read every human note listed for it: it is the human's
answer or change request, and it is part of the contract for this run. A task that the loop had
stopped (STALL, BUDGET, BLOCKED) is unblocked by that reply, so `attempts start` works again
with a fresh budget and attempt window; the earlier attempts stay in `.factory/runs/`.

A human correction is different from an answer to a question: when the task came back from
review or has a correction note, `kanvas_sync actionable` marks it `needs_check` (or says
"human correction"). Follow the `correct` skill before changing code: turn the correction
into a deterministic check (architecture/policy, types/lint/CI, or a behavior test) and prove
it fails on the old code. When you record the passing attempt, pass `--check "<check and proof>"`;
the loop rejects a passing attempt without it. A second human correction stops the task with
`REWORK` for a replan (see below).

```bash
.factory/run recover <ID>          # continue an interrupted delivery instead of starting over
.factory/run kanvas_sync ready
.factory/run kanvas_sync contract <ID> -o .factory/work/<ID>/contract.json
.factory/run contract progress .factory/work/<ID>/contract.json -o .factory/work/<ID>/PROGRESS.md
# Reuse the task branch when it already exists (resumed work); create it otherwise.
git fetch origin "factory/<ID>" 2>/dev/null || true
if git show-ref --verify --quiet refs/heads/factory/<ID>; then
  git switch factory/<ID>
elif git show-ref --verify --quiet refs/remotes/origin/factory/<ID>; then
  git switch -c factory/<ID> --track origin/factory/<ID>
else
  git switch -c factory/<ID>
fi
# If the task is still in todo (for example one the human sent back from review),
# move it to doing now, before reading code or changing files, so the board shows
# it in progress. If it is already doing or review (a resumed task, or one the T3
# workflow already claimed), keep its state and do not call start.
.factory/run kanvas_sync --as opencode start <ID> --plan "Plan: <2-3 lines>"
.factory/run lessons list          # known failures and their checks
```
If `recover` reports `wait-for-gate`, `finish-task`, `sync-board`, or `done`, follow that step instead of redoing the work; `recover <ID> --apply` performs the safe ones.

Choose the coding model for this attempt before starting it. The first attempt of a tier-1 task uses `models.coder`; a tier-2 or tier-3 task, or an attempt after a failed one, uses `models.coder_escalated` when it is configured:
```bash
.factory/run model_routing select --role coder --task <ID>
```
The output names the model and the OpenCode agent profile (`factory-coder` or `factory-coder-escalated`) and gives the reason. Record the model with the attempt so the evidence shows which model did the work.

At the start of every attempt, and again before each full `make check`:
```bash
.factory/run attempts start <ID> --model "<model from model_routing, or omit for the OpenCode default>"   # exit 3: stopped (stalled, out of budget, or REWORK/replan); stop
.factory/run attempts check <ID>   # exit 3: the time budget is spent; stop
```
If `attempts start` exits 3 with `replan`, the human corrected this task twice: do not retry.
The board question lists the choices (add a check, split or rewrite the contract, change the
approach or model, or abandon). Wait for the human's reply or `attempts replan <ID>`.```
If the task has no contract or is ambiguous, do not guess: run `.factory/run kanvas_sync note <ID> "Question: ..."` and stop.

When you resume a task, continue from its branch and its `PROGRESS.md`; do not start over.
If the resumed task is in review, address the human notes on the same branch and push; the open
PR updates by itself.

When you have read and acted on the human notes, acknowledge them so they are not offered again:
```bash
.factory/run kanvas_sync ack <ID>
```
Any note you add to the task also marks earlier human notes as answered.

## 1. A contract with PASS/FAIL criteria
The `done_when` entries are your criteria. Every `cmd:` must exit 0; every `check:` needs observable evidence on the real surface (running the CLI, calling the API, opening the UI), not your opinion. Before changing code, run every `cmd:` and record the baseline in `PROGRESS.md`.

## 2. A failing test first
Write the test that demonstrates the requested behavior and check that it **fails for the right reason**. Commit it on its own only if the contract asks for that; otherwise it goes in with the fix.

## 3. The READ -> CHANGE -> RUN -> CLEAN loop
- Small changes. During iteration use the fast, targeted commands documented in `docs/VERIFY.md`; when an increment is done, run the full `make check` exactly as CI does.
- **Never edit, delete, skip, or weaken the test that judges your change** (no `skip`, no `# type: ignore`, no lowering coverage thresholds). The risk gate detects removed assertions and silencers and raises the tier. If you believe the test is wrong, stop and note it in Kanvas.
- Write behavior tests, not tests coupled to the implementation or invented mocks; agents copy the patterns they find. If you spot a brittle test pattern, note it for discovery instead of copying it.
- One atomic commit per green increment: `git commit -m "<ID>: <what changes>"`. No co-author trailers.
- Use `rtk` to read long output; for the final verdict on a failure, use `rtk bypass <command>` so you do not miss any detail.

## 4. Recording attempts, stalling, and budget
After each full `make check` of an attempt, record the result. The loop keeps the history on disk, detects a repeated failure by itself, and posts the stop on the Kanvas board, so you never decide this by memory:
```bash
.factory/run attempts record <ID> --status failed --kind tests --message "<first line of the failure>" --log .factory/work/<ID>/check.log
.factory/run attempts record <ID> --status passed --check "<check added after a human correction and how it was proven>"
.factory/run attempts record <ID> --status blocked --message "<the decision you need>"
```
`--check` is required on a passing attempt after a human correction; after a `correct` skill pass it records what now enforces the correction. Exit code 3 means the task is stopped: STALL (a failure signature already seen in this attempt window), BUDGET (time or attempts spent), BLOCKED, or REWORK/replan (the second human correction: stop and let the human choose how to proceed). The task then shows "waiting for the human" on the board with the reason and the evidence path. **Stop there.** No blind third attempt.

Record every failed attempt in the `PROGRESS.md` table as well. If the contract requires something outside your permissions or outside its scope, record it as `blocked`.

## 5. Wrap up
When every `done_when` passes with evidence, continue with the `verify-and-pr` skill. Do not move the task to review before the PR exists.
