"""Criterion-by-criterion review verdict, fail-closed.

An independent reviewer answers every `done_when` criterion of the contract with one line,
then gives a final verdict:

    FACTORY_CRITERION 1: PASS - tests/test_totals.py covers it
    FACTORY_CRITERION 2: FAIL - no evidence that the rule is documented
    FACTORY_REVIEW: FAIL

The review passes only if the reviewer exited cleanly, every criterion has a verdict, every
criterion is PASS, and the final verdict is PASS. Anything missing, duplicated, or contradictory
fails. A failed review is posted on the Kanvas task as a question, with the evidence path, so it
shows on the panel.

    ocr review ... > review.txt    # or the factory-reviewer subagent's answer
    .factory/run review_check --contract .factory/work/QA-02/contract.json --review review.txt --task QA-02

Exit codes: 0 pass, 1 fail, 2 usage error.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path

from factory.contract import ContractError, load_contract
from factory.loop_common import board_path, surface

CRITERION_RE = re.compile(r"^\s*(?:[-*]\s*)?`?FACTORY_CRITERION\s+(\d+)`?\s*:\s*`?(PASS|FAIL)`?\b\s*[-:]?\s*(.*)$")
VERDICT_RE = re.compile(r"^\s*(?:[-*]\s*)?`?FACTORY_REVIEW`?\s*:\s*`?(PASS|FAIL)`?\b")


@dataclass
class ReviewResult:
    passed: bool
    problems: list[str] = field(default_factory=list)
    criteria: dict[int, str] = field(default_factory=dict)
    verdict: str | None = None

    def to_dict(self) -> dict[str, object]:
        return {
            "passed": self.passed,
            "verdict": self.verdict,
            "criteria": {str(k): v for k, v in sorted(self.criteria.items())},
            "problems": self.problems,
        }


def evaluate(review_text: str, done_when: Sequence[str], reviewer_exit: int = 0) -> ReviewResult:
    problems: list[str] = []
    criteria: dict[int, str] = {}
    verdicts: list[str] = []
    if reviewer_exit != 0:
        problems.append(f"the reviewer exited with {reviewer_exit}")
    for line in review_text.splitlines():
        match = CRITERION_RE.match(line)
        if match:
            number = int(match.group(1))
            if number in criteria:
                problems.append(f"criterion {number} was answered twice")
            criteria[number] = match.group(2)
            continue
        verdict = VERDICT_RE.match(line)
        if verdict:
            verdicts.append(verdict.group(1))
    if not done_when:
        problems.append("the contract has no done_when criteria")
    expected = set(range(1, len(done_when) + 1))
    missing = sorted(expected - set(criteria))
    extra = sorted(set(criteria) - expected)
    if missing:
        problems.append("no verdict for criterion " + ", ".join(map(str, missing)))
    if extra:
        problems.append("verdict for unknown criterion " + ", ".join(map(str, extra)))
    failed = sorted(n for n, v in criteria.items() if v == "FAIL" and n in expected)
    for n in failed:
        problems.append(f"criterion {n} failed: {done_when[n - 1]}")
    if not verdicts:
        problems.append("the reviewer gave no final FACTORY_REVIEW verdict")
    elif len(set(verdicts)) > 1:
        problems.append("the reviewer gave contradictory final verdicts")
    final = verdicts[-1] if verdicts else None
    if final == "FAIL":
        problems.append("the final verdict is FAIL")
    if final == "PASS" and failed:
        problems.append("the final verdict is PASS but some criteria failed")
    return ReviewResult(not problems, problems, criteria, final)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="factory.review_check", description=__doc__.split("\n")[0])
    parser.add_argument("--contract", type=Path, required=True, help="contract JSON (kanvas_sync contract <ID> -o ...)")
    parser.add_argument("--review", type=Path, required=True, help="the reviewer's output ('-' for stdin)")
    parser.add_argument("--reviewer-exit", type=int, default=0, help="exit code of the reviewer")
    parser.add_argument("--task", help="Kanvas task to post a failed review on")
    parser.add_argument("--board", type=Path, help="path to kanvas.json")
    parser.add_argument("--evidence", default="", help="evidence path or link to include in the board message")
    parser.add_argument("--format", choices=("text", "json"), default="text")
    args = parser.parse_args(argv)

    try:
        contract = load_contract(args.contract)
        text = sys.stdin.read() if str(args.review) == "-" else args.review.read_text(encoding="utf-8")
    except (ContractError, OSError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 2
    result = evaluate(text, contract.done_when, args.reviewer_exit)
    posted = None
    if not result.passed and args.task:
        reason = "REVIEW: the independent review did not pass: " + "; ".join(result.problems)
        if args.evidence:
            reason += f". Evidence: {args.evidence}"
        posted = surface(board_path(args.board), args.task.upper(), reason)
    if args.format == "json":
        print(json.dumps({**result.to_dict(), "posted": posted}, indent=2, ensure_ascii=False))
    elif result.passed:
        print(f"PASS: {len(contract.done_when)} criterion(s) passed and the final verdict is PASS")
    else:
        print("FAIL: the review does not pass", file=sys.stderr)
        for problem in result.problems:
            print(f"  - {problem}", file=sys.stderr)
        if posted:
            print(f"  - {posted}", file=sys.stderr)
    return 0 if result.passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
