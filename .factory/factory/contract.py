"""Task contracts: strict validation and the PROGRESS.md template.

A contract is all an agent needs to work without asking questions: what to
achieve, with what, what to deliver, what it must not do, how to prove it is
done, and how hard the change is to undo.

    python -m factory.contract validate contract.json
    python -m factory.contract progress contract.json -o PROGRESS.md
    python -m factory.contract template
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

TIERS = ("tier-1-auto", "tier-2-review", "tier-3-human")
REQUIRED_FIELDS = ("goal", "inputs", "output", "constraints", "done_when", "reversibility_tier")
OPTIONAL_FIELDS = ("id", "title")
# done_when prefixes: "cmd:" is a command that must exit 0;
# "check:" is an observation on the real surface (UI, API, CLI).
DONE_PREFIXES = ("cmd:", "check:")
TASK_ID_RE = re.compile(r"^[A-Za-z][A-Za-z0-9]*-\d+$")  # same format as Kanvas (DV-03)


class ContractError(ValueError):
    """The contract is invalid; `problems` lists every failure at once."""

    def __init__(self, problems: Sequence[str]) -> None:
        super().__init__("; ".join(problems))
        self.problems = list(problems)


@dataclass(frozen=True)
class Contract:
    goal: str
    inputs: tuple[str, ...]
    output: str
    constraints: tuple[str, ...]
    done_when: tuple[str, ...]
    reversibility_tier: str
    id: str | None = None
    title: str | None = None

    @property
    def commands(self) -> tuple[str, ...]:
        """done_when commands that decide whether the task is done."""
        return tuple(d[len("cmd:") :].strip() for d in self.done_when if d.startswith("cmd:"))

    def to_dict(self) -> dict[str, object]:
        out: dict[str, object] = {}
        if self.id is not None:
            out["id"] = self.id
        if self.title is not None:
            out["title"] = self.title
        out.update(
            goal=self.goal,
            inputs=list(self.inputs),
            output=self.output,
            constraints=list(self.constraints),
            done_when=list(self.done_when),
            reversibility_tier=self.reversibility_tier,
        )
        return out


def _text(data: dict[str, object], key: str, problems: list[str]) -> str:
    value = data.get(key)
    if not isinstance(value, str) or not value.strip():
        problems.append(f"'{key}' must be a non-empty string")
        return ""
    return value.strip()


def _text_list(data: dict[str, object], key: str, problems: list[str], *, min_items: int) -> tuple[str, ...]:
    value = data.get(key)
    if not isinstance(value, list):
        problems.append(f"'{key}' must be a list of strings")
        return ()
    items: list[str] = []
    for i, item in enumerate(value):
        if not isinstance(item, str) or not item.strip():
            problems.append(f"'{key}[{i}]' must be a non-empty string")
        else:
            items.append(item.strip())
    if len(value) < min_items:
        problems.append(f"'{key}' needs at least {min_items} item(s)")
    return tuple(items)


def parse_contract(data: object) -> Contract:
    """Validate `data` and return the contract, or raise ContractError with every problem."""
    if not isinstance(data, dict):
        raise ContractError(["the contract must be a JSON object"])
    problems: list[str] = []
    unknown = sorted(set(data) - set(REQUIRED_FIELDS) - set(OPTIONAL_FIELDS))
    if unknown:
        problems.append(f"unknown fields: {', '.join(unknown)}")
    missing = [k for k in REQUIRED_FIELDS if k not in data]
    if missing:
        problems.append(f"missing fields: {', '.join(missing)}")
        raise ContractError(problems)

    goal = _text(data, "goal", problems)
    output = _text(data, "output", problems)
    inputs = _text_list(data, "inputs", problems, min_items=0)
    constraints = _text_list(data, "constraints", problems, min_items=1)
    done_when = _text_list(data, "done_when", problems, min_items=1)
    for item in done_when:
        if not item.startswith(DONE_PREFIXES) or not item.split(":", 1)[1].strip():
            problems.append(f"done_when '{item}' must start with 'cmd: <command>' or 'check: <observable check>'")
    if done_when and not any(d.startswith("cmd:") for d in done_when):
        problems.append("done_when needs at least one deterministic 'cmd:' (a test or check that exits 0)")

    tier = data.get("reversibility_tier")
    if tier not in TIERS:
        problems.append(f"'reversibility_tier' must be one of {', '.join(TIERS)}")

    task_id = data.get("id")
    if task_id is not None and (not isinstance(task_id, str) or not TASK_ID_RE.match(task_id)):
        problems.append("'id' must use the Kanvas format PREFIX-NN (e.g. QA-03)")
    title = data.get("title")
    if title is not None and (not isinstance(title, str) or not title.strip()):
        problems.append("'title' must be a non-empty string")

    if problems:
        raise ContractError(problems)
    return Contract(
        goal=goal,
        inputs=inputs,
        output=output,
        constraints=constraints,
        done_when=done_when,
        reversibility_tier=str(tier),
        id=task_id if isinstance(task_id, str) else None,
        title=title.strip() if isinstance(title, str) else None,
    )


def load_contract(path: Path) -> Contract:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        raise ContractError([f"{path}: invalid JSON: {e}"]) from None
    return parse_contract(data)


def _bullets(items: Sequence[str]) -> str:
    return "\n".join(f"- {x}" for x in items) or "- (none)"


def render_progress(contract: Contract) -> str:
    """PROGRESS.md template: the agent's durable notepad for this task."""
    heading = " ".join(x for x in (contract.id, contract.title) if x) or "Task"
    checks = "\n".join(f"- [ ] {d}" for d in contract.done_when)
    return f"""# PROGRESS - {heading}

## Contract
- **Goal:** {contract.goal}
- **Output:** {contract.output}
- **Reversibility:** `{contract.reversibility_tier}`

### Inputs
{_bullets(contract.inputs)}

### Constraints
{_bullets(contract.constraints)}

## Done criteria (check them off only with real evidence)
{checks}

## Plan

## Now

## Done (one atomic commit per increment)

## Failed attempts
Stall rule: the same failure twice in a row means stop, note it in Kanvas, and ask for help.

| # | Hypothesis | Command | Result |
|---|------------|---------|--------|

## Evidence

## Learnings (candidates to become a deterministic check)
"""


TEMPLATE: dict[str, object] = {
    "id": "QA-01",
    "title": "Regression test for VAT rounding",
    "goal": "Order totals with VAT round to the cent the way an invoice requires",
    "inputs": ["src/dummy_service/money.py", "tests/test_money.py"],
    "output": "Regression test that fails without the fix and passes with it",
    "constraints": ["Do not change the public API", "Do not edit or weaken existing tests"],
    "done_when": ["cmd: make check", "check: the new test fails on the commit before the fix"],
    "reversibility_tier": "tier-1-auto",
}


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="factory.contract", description=__doc__.split("\n")[0])
    sub = parser.add_subparsers(dest="cmd", required=True)
    v = sub.add_parser("validate", help="validate one or more JSON contracts")
    v.add_argument("paths", nargs="+", type=Path)
    p = sub.add_parser("progress", help="generate PROGRESS.md from a contract")
    p.add_argument("path", type=Path)
    p.add_argument("-o", "--output", type=Path)
    sub.add_parser("template", help="print an example contract")
    args = parser.parse_args(argv)

    if args.cmd == "template":
        print(json.dumps(TEMPLATE, ensure_ascii=False, indent=2))
        return 0
    if args.cmd == "validate":
        failed = 0
        for path in args.paths:
            try:
                c = load_contract(path)
            except (ContractError, OSError) as e:
                failed += 1
                problems = e.problems if isinstance(e, ContractError) else [str(e)]
                print(f"ERROR {path}:", file=sys.stderr)
                for problem in problems:
                    print(f"  - {problem}", file=sys.stderr)
            else:
                print(f"OK {path} ({c.reversibility_tier}, {len(c.done_when)} criteria)")
        return 1 if failed else 0
    try:
        contract = load_contract(args.path)
    except ContractError as e:
        print(f"ERROR {args.path}: {e}", file=sys.stderr)
        return 1
    text = render_progress(contract)
    if args.output:
        args.output.write_text(text, encoding="utf-8")
        print(f"wrote {args.output}")
    else:
        sys.stdout.write(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
