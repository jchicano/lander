---
name: correct
description: Turn a human correction or repeated review feedback into a deterministic check so the next agent cannot make the same mistake. Use when a task comes back from review or a human adds a correction note, before changing code.
---

# Correct once, enforce forever

Every human correction is evidence about the environment, not just about this diff. A rule in
prose can be skipped; a check in code cannot. When a task has a human correction, change the
repository so the next agent cannot repeat the mistake, then make that check pass.

## When to run it
- `kanvas_sync actionable` shows a resumed task with `needs_check: true` or a reason saying
  "human correction".
- The task came back from review (`returned from review`) or has an unread human correction note.
- You are fixing a mistake class already in `.factory/lessons.md`, `AGENTS.md`, or docs that
  nothing enforces (it happened again: this is a repeat).

## 1. Find the mistake class
Read the correction note, recent commits, reverts, review notes, `AGENTS.md`, and
`.factory/lessons.md`. Group the correction into a class of mistake (not a one-off wording).
A class counts when it has happened twice; `lessons list` shows the ones already recorded.

## 2. Check whether the rule already exists
Search `AGENTS.md`, docs, and lessons for a rule about this class.
- If the rule exists and nothing enforces it, this is a repeat: fix it at the highest level
  that works, in the same change. Do not just add another sentence.
- If a check already exists and failed to catch it, fix the check or the architecture that
  let the mistake through.

## 3. Fix at the highest level that works
1. **Architecture or policy.** Remove the invalid option: one owner for each piece of state,
   one supported way to do the thing, forbidden imports/layers in `factory.policy.json`.
2. **Types, lint, or CI.** A compiler/type error, a lint rule with an error message that names
   the fix, or a deterministic check in `make check`.
3. **Behavior test.** A regression test that fails on the old behavior and names the behavior,
   not the implementation. Fix or delete any test that would still pass if the behavior broke.
4. **Docs or agent rules last.** Only for judgment calls that cannot be encoded. Keep the rule
   table in `AGENTS.md` pairing each prose rule with what enforces it.

Never weaken the test that judges your change (no skips, no removed assertions, no lowering
thresholds). An exception goes on the offending line with a reason, an expiry date, and a
human's approval.

## 4. Prove the check
Run the new check against the pre-fix code and show it fails for the right reason (leave the
proof in `.factory/work/<ID>/evidence.md`). Then make it pass with the fix. Keep the check in
`make check` or in the contract's `done_when` commands so CI runs the same command.

## 5. Record it
- `attempts record <ID> --status passed --check "<what check was added and how you proved it>"`
  (required for the first passing attempt after a human correction).
- Human correction notes are captured automatically as lesson candidates. For a class you
  found yourself, record it with
  `.factory/run lessons capture --task <ID> --kind review --message "<the class>" --evidence "<PR or run>"`.
- If you keep a prose rule, pair it with the check that enforces it. Drop a rule once the
  mistake can no longer happen.

## 6. Reply
In the task summary and PR, say for each correction: the class, the level you chose
(architecture, policy, types/lint, test, or docs), and why a higher level was not possible.
