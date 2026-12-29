"""Verdict of the second opinion (Open Code Review) from its SARIF report.

`ocr review --format sarif` emits SARIF 2.1.0. This module counts blocking
findings (by default severity `high` or `critical`, or `level: error`) and exits
with 1 if there are any. The merge gate uses it for tier-2: green CI + a second
opinion with no blocking findings.

    ocr review --from origin/main --format sarif --audience agent > ocr.sarif
    python -m factory.ocr_gate ocr.sarif --block-on high
"""

from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

SEVERITIES = ("low", "medium", "high", "critical")
LEVEL_TO_SEVERITY = {"none": "low", "note": "low", "warning": "medium", "error": "high"}


@dataclass(frozen=True)
class Finding:
    severity: str
    message: str
    location: str


def _severity(result: dict[str, Any]) -> str:
    props = result.get("properties")
    if isinstance(props, dict):
        for key in ("severity", "ocr_severity"):
            value = props.get(key)
            if isinstance(value, str) and value.lower() in SEVERITIES:
                return value.lower()
    return LEVEL_TO_SEVERITY.get(str(result.get("level", "warning")).lower(), "medium")


def _dict(value: object) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _location(result: dict[str, Any]) -> str:
    locations = result.get("locations")
    for loc in locations if isinstance(locations, list) else []:
        phys = _dict(_dict(loc).get("physicalLocation"))
        uri = _dict(phys.get("artifactLocation")).get("uri", "?")
        line = _dict(phys.get("region")).get("startLine")
        return f"{uri}:{line}" if line else str(uri)
    return "?"


def parse_sarif(data: object) -> list[Finding]:
    """Findings of every run. Fails closed: a report that cannot prove the review ran is an error."""
    if not isinstance(data, dict) or not isinstance(data.get("runs"), list):
        raise ValueError("not a SARIF report (missing 'runs')")
    if not data["runs"]:
        raise ValueError("SARIF report has no runs: the review did not run")
    findings: list[Finding] = []
    for i, run in enumerate(data["runs"]):
        if not isinstance(run, dict) or not isinstance(run.get("results"), list):
            raise ValueError(f"SARIF run {i} has no 'results' list: the review did not complete")
        for result in run["results"]:
            if not isinstance(result, dict):
                continue
            message = result.get("message", {})
            text = message.get("text", "") if isinstance(message, dict) else str(message)
            findings.append(Finding(_severity(result), text.strip().splitlines()[0] if text else "", _location(result)))
    return findings


def blocking(findings: Sequence[Finding], block_on: str) -> list[Finding]:
    threshold = SEVERITIES.index(block_on)
    return [f for f in findings if SEVERITIES.index(f.severity) >= threshold]


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="factory.ocr_gate", description=__doc__.split("\n")[0])
    parser.add_argument("sarif", type=Path)
    parser.add_argument("--block-on", choices=SEVERITIES, default="high")
    args = parser.parse_args(argv)
    try:
        findings = parse_sarif(json.loads(args.sarif.read_text(encoding="utf-8")))
    except (OSError, ValueError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 2
    blockers = blocking(findings, args.block_on)
    print(f"{len(findings)} findings, {len(blockers)} blocking (>= {args.block_on})")
    for f in blockers:
        print(f"  [{f.severity}] {f.location} {f.message}")
    return 1 if blockers else 0


if __name__ == "__main__":
    raise SystemExit(main())
