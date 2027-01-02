---
name: verify-and-pr
description: Final unfiltered verification, a second opinion from Open Code Review, evidence in the PR, and the risk label. Use it after execute-contract, before moving the task to review in Kanvas.
---

# Verify and open the PR

## 0. Keep the verification loop lean, fast, and robust
Read `docs/VERIFY.md` first. Before the full gate, iterate with the fast, targeted commands it
documents (one test file, one lint/type check) so each change gets a quick signal; the full
`make check` is the gate, never a substitute for the quick loop.

- **Lean tests:** write behavior tests for what the user/caller observes. Do not copy brittle
  patterns (assertions on exact HTML/CSS internals, tautological mocks, fake environments the
  agent invented). Prefer a real E2E or integration test for critical flows.
- **Fast loop:** if `make check` or a check command is slow, do not silently absorb it: note the
  time in the PR and propose a discovery task to speed it up (caching, splitting tests, faster
  tools). Keep `make check` no slower than before unless the contract justifies it.
- **Robust coverage:** when the change protects an invariant that holds for all inputs (money
  parsing, import/export, rounding, validation), add a property or fuzz test if the project
  already has the tool (fast-check, Hypothesis, Go fuzzing) or the contract approves adding it.
  For UI changes, exercise the critical journey in a browser and keep evidence.

## 1. Full verification, uncompressed
RTK summarizes output to save context; here you need every line.
```bash
rtk bypass make check
```
Also run every `cmd:` in the contract with `rtk bypass` and save a short summary of the output (last lines, result) in `.factory/work/<ID>/evidence.md`. Every `check:` needs its evidence: command + output, or a screenshot or short recording for UI behavior (save it under `.factory/work/<ID>/` and reference it in the PR). If the change touches a browser flow, start the app on a free port (section 5), drive the journey from `docs/VERIFY.md` with a headless browser or the project's capture script, and keep the screenshot/recording as evidence.

Check that the tests were not weakened, and record the outcome of the attempt:
```bash
.factory/run judge_check --base "$base" --command "make check"
.factory/run attempts record <ID> --status passed --check "<required after a human correction: check added and how it was proven>"
# or --status failed with the failure
```

## 2. Computed risk, not declared risk
```bash
base=$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD || echo origin/master)
git fetch origin "${base#origin/}"
.factory/run risk_gate --base "$base" --declared-tier <tier from the contract>
```
If the result is `tier-3-human` and the contract said otherwise, say so in the PR: do not hide it by splitting the PR or editing the policy.

## 3. Independent second opinion
```bash
ocr review --from "$base" --audience agent
```
(or `/ocr-review` inside OpenCode, or the `factory-reviewer` subagent). The reviewer runs unattended: it can read the diff and run verification commands, but it must never ask interactive questions; an unverifiable criterion is a FAIL. The reviewer uses the model from `.factory/run model_routing select --role reviewer`, which should differ from the coder model so the second opinion is independent. Fix `high`/`critical` findings and go back to step 1. For findings you dismiss, give the reason in the PR. In CI, the gate repeats this review for tier-2 and blocks auto-merge if any remain.

Ask the independent reviewer to answer every `done_when` criterion on its own line, then give a final verdict:
```text
FACTORY_CRITERION 1: PASS - <evidence>
FACTORY_CRITERION 2: FAIL - <what is missing>
FACTORY_REVIEW: FAIL
```
Check it, fail-closed:
```bash
.factory/run review_check --contract .factory/work/<ID>/contract.json --review .factory/work/<ID>/review.txt --task <ID>
```
A missing criterion, a missing final verdict, or any FAIL fails the review. `review_check` also counts each review round on the open attempt (`--max-review-rounds` on `attempts start`, default **2**). After a failed round below the cap it exits 1; fix the findings and go back to step 1, which runs another review. When the last allowed round fails, it exits **3**, closes the attempt as blocked and stops the task on the board with the findings: **stop there**, do not run a third review or another fix loop, and wait for the human to decide. Keep each round's review output (for example `review-1.txt`, `review-2.txt`) as evidence. For a human decision, the board question carries the reason and evidence path.

## 4. A PR with evidence
```bash
git push -u origin factory/<ID>
gh pr create --base "${base#origin/}" --head factory/<ID> --title "<ID>: <title>" --body-file .factory/work/<ID>/pr.md
```
`pr.md` contains, in this order: what changes for the user; the tier and reasons from `risk_gate`; the `done_when` criteria with their evidence; OCR findings and what was done about them. The gate adds the `factory:tier-*` label in CI. Never run `gh pr merge`: the gate or the human decides the merge.

Before opening a PR, run `.factory/run recover <ID>`: if a PR for this branch already exists (a previous session opened it before crashing), do not open another one.

## 5. Serve it for the review
When the project has a dev server (`dev` script, `make run`, ...), start it from your worktree on a
free port that does not collide with the main checkout, detached from this run:
```bash
lsof -nP -iTCP:5173 -sTCP:LISTEN      # the port the main checkout uses, if any
nohup npm run dev -- --port 5174 > .factory/runs/<ID>/dev-server.log 2>&1 &
```
Adapt the command to the project. Reuse the server when it already runs for this branch. Put the
URL first under "what to check" in the summary and in the PR body. Without a dev server, say how to
review instead (command, tests, screenshots).

## 6. Kanvas
```bash
.factory/run kanvas_sync --as opencode finish <ID> --summary-file .factory/work/<ID>/summary.md
```
The summary starts with what now works, links the PR, and says what the human should check. If the task is under YOLO, Kanvas moves it straight to done; otherwise it stays in review for the human.
