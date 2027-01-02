---
name: discover-opportunities
description: Scan the repository and propose small tasks on the Kanvas board, each with a contract and a risk tier. Use it when the factory (or the human) asks to discover work, improvements, bugs, or technical debt. It does not edit code.
---

# Discover opportunities

Your output is **proposals** on the Kanvas board, never code. The human approves them on the board; you do not carry out anything you propose in this session.

## 0. Model for planning
Planning uses the planner model configured in `factory.policy.json` (`models.planner`):
```bash
.factory/run model_routing select --role planner
```
When the session runs through OpenCode, it should use the `factory-planner` agent profile, which carries that model. If no planner model is configured, the OpenCode default model is used.

## 1. Read the current state before proposing
```bash
.factory/run kanvas_sync validate
python .agents/skills/kanvas/kanvas.py status
```
Do not propose anything already on the board (in any state) or anything a human rejected in the task notes. Answer unread human comments on proposals first (section 1a), before proposing new work.

## 1a. Answer unread comments on proposals
The human comments on proposals before approving them. List those comments:
```bash
.factory/run kanvas_sync proposal-feedback
```
For every proposed task listed there, read the task, its contract, and the code it references, then
answer the human:
- A **question**: reply on the board with `python .agents/skills/kanvas/kanvas.py --as opencode-discover note <ID> --stdin` and the answer and its evidence.
- A **requested change**: revise the proposal's description and contract while keeping the human's
  text (`kanvas.py edit <ID> --desc ... -m "Updated proposal from human feedback"`), or explain why
  the current contract already satisfies it.
- If the comment makes the proposal pointless, explain that on the board and ask the human whether
  to withdraw it. Never approve, start, edit code for, or silently drop a proposal.
After replying or editing, acknowledge the comments: `.factory/run kanvas_sync ack <ID>` (a new
agent note also marks earlier human notes as answered).

## 1b. Give a contract to proposals the human created
A task created from the board panel has no `factory-contract` block, and the factory cannot run it.
List them: `.factory/run kanvas_sync needs-contract --json`.
For every task in state `proposed` (never `todo`, `doing` or `review`: approved tasks belong to the
human), derive the contract from its title and description, validate it
(`.factory/run contract validate <file>`), and write it back into the proposal while keeping the
human's text:
```bash
python .agents/skills/kanvas/kanvas.py edit <ID> --desc "<human text + factory-contract block>" -m "Added factory-contract from the description"
```
Use `--stdin` or `--file` for a long description. If the description is too vague to write
`done_when` criteria, do not guess: add a note asking the human what finished means. At most 5 per
session.

Read the lessons (`.factory/run lessons list`). Do not propose work that an active lesson already rules out, and cite the lesson or decision a proposal relies on in its constraints, for example "Based on L-002". Then run `.factory/run lessons check-candidates`: each lesson listed there keeps coming back and should become a deterministic check, which is a good proposal.

## 2. Look for evidence, not ideas
Every proposal starts from something you can point to with a file:line or the output of a command:
- `make check` or its coverage report: untested branches, type or lint warnings.
- Reproducible bugs: a case that currently gives a wrong result (write down the command that shows it).
- Rules that keep coming up in reviews or in `AGENTS.md` but are not yet a deterministic check (these are the most valuable: they turn prose into CI). `lessons check-candidates` lists the active lessons that recur; human review corrections are captured automatically as candidates.
- Duplication or coupling that breaks the layers in `factory.policy.json`.
- **Loop speed:** time `make check` and its component steps (`make test`, lint, typecheck) on the
  current machine. If it is slow for the project size (for example tens of seconds when tests are
  mostly unit tests), or `docs/VERIFY.md` has no fast targeted commands, propose speeding up the
  inner loop: caching, splitting/sharding tests, parallelizing independent steps, or upgrading a
  slow legacy tool. Record the before/after measurement in the contract.
- **Test-suite gardening (lean):** scan the tests for brittle patterns: assertions tightly
  coupled to implementation details or exact markup, mocks that pretend to be the real
  environment, tautological tests, and low-value coverage of internal tools. Agents copy what
  they see. A pruning proposal must first keep or add behavior/E2E coverage for the critical
  flows in `docs/VERIFY.md`, prove the trimmed suite still catches regressions (for example
  plant a known bug or use a mutation), and remember that removing assertions is tier-2.
- **Robust verification gaps:** invariants that only have hand-written edge-case tests where a
  property/fuzz test would fit (fast-check in JS, Hypothesis in Python, Go fuzzing); and critical
  UI journeys in `docs/VERIFY.md` with no browser QA flow or captured evidence. Mention TLA+ only
  for genuinely concurrent core state machines, not for ordinary app code.

Drop anything cosmetic and anything you cannot verify with a command.

## 3. Write one contract per task
One JSON file per proposal in `.factory/work/proposals/` (not committed):
```json
{
  "title": "Reject order lines with quantity 0",
  "goal": "Adding a line with quantity 0 fails with a clear domain error",
  "inputs": ["src/app/domain.py", "tests/test_domain.py"],
  "output": "Domain validation + regression test",
  "constraints": ["Do not change the public API", "Do not edit existing tests"],
  "done_when": ["cmd: make check", "check: the new test fails before the fix"],
  "reversibility_tier": "tier-1-auto"
}
```
Validate before proposing: `.factory/run contract validate .factory/work/proposals/*.json`

Choose the tier by how hard the change is to undo, not by how hard it is to make:
- `tier-1-auto`: a revert undoes it (docs, tests, local refactors).
- `tier-2-review`: undoing it takes cleanup (shared helpers, dependencies, internal APIs).
- `tier-3-human`: it cannot be undone, or it touches something sensitive (migrations, auth, security, money, deletions, CI).
When in doubt, pick the higher tier. The risk gate never lowers the tier you declare.

For a task that changes tests, CI, linting, or tooling, include a non-functional time criterion
alongside the behavior criterion, for example
`"cmd: make check"` plus `"check: make check finishes in under 60s on this machine (before: 102s; after: 17.5s)"`.
A change that makes the agent's inner loop slower needs a measured reason.

## 4. Propose everything at once and stop
```bash
.factory/run kanvas_sync --as opencode-discover propose .factory/work/proposals/*.json --group "Quality" --prefix QA
```
At most 5 proposals per session, ordered by value. If one depends on another, add the dependency with `python .agents/skills/kanvas/kanvas.py depend ID ON`. Finish with a one-line summary per proposal.
