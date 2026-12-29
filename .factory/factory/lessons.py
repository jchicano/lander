"""Lessons: a curated, versioned memory of what went wrong, captured from evidence.

`.factory/lessons.md` is committed with the project. Each lesson cites the evidence it comes
from (a PR, a CI run, a task, or a run folder), has a status (`active` or `superseded`) and
dates. Agents never write free-form notes there: failures are collected as *candidates* in
`.factory/state/lesson-candidates.json`, grouped by failure signature. When the same failure
has happened in two different tasks, or three times, it becomes a lesson automatically, with
every piece of evidence attached.

A lesson that keeps coming back should become a deterministic check (a test, a policy rule, a
lint). `lessons check-candidates` lists the active lessons that qualify, so discovery can
propose that check.

    .factory/run lessons list
    .factory/run lessons validate
    .factory/run lessons capture --task QA-02 --kind tests --message "..." --evidence .factory/runs/QA-02/a2
    .factory/run lessons supersede L-003 --by "tests/test_gate.py" --date 2026-12-18
    .factory/run lessons check-candidates
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from factory.attempts import signature
from factory.loop_common import LoopError, board_path, project_root, read_json, state_dir, utc_now, write_json

LESSONS_FILE = ".factory/lessons.md"
PROMOTE_TASKS = 2
PROMOTE_OCCURRENCES = 3
CHECK_THRESHOLD = 3
LESSON_RE = re.compile(r"^## (L-\d{3,})\s*$")
FIELD_RE = re.compile(r"^- (Status|Created|Superseded|Evidence|Lesson|Check):\s*(.*)$")
STATUSES = ("active", "superseded")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


@dataclass
class Lesson:
    id: str
    status: str = ""
    created: str = ""
    superseded: str = ""
    evidence: list[str] = field(default_factory=list)
    lesson: str = ""
    check: str = ""


def lessons_path(root: Path) -> Path:
    return root / LESSONS_FILE


def candidates_path(root: Path) -> Path:
    return state_dir(root) / "lesson-candidates.json"


def parse(text: str) -> tuple[list[Lesson], list[str]]:
    lessons: list[Lesson] = []
    problems: list[str] = []
    current: Lesson | None = None
    for number, line in enumerate(text.splitlines(), start=1):
        match = LESSON_RE.match(line)
        if match:
            current = Lesson(match.group(1))
            lessons.append(current)
            continue
        if current is None:
            continue
        field_match = FIELD_RE.match(line)
        if not field_match:
            if line.strip() and not line.startswith("#"):
                problems.append(f"line {number}: unexpected text in {current.id}: {line.strip()[:60]}")
            continue
        key, value = field_match.group(1), field_match.group(2).strip()
        if key == "Evidence":
            current.evidence = [e.strip() for e in value.split(";") if e.strip()]
        elif key == "Status":
            current.status = value
        elif key == "Created":
            current.created = value
        elif key == "Superseded":
            current.superseded = value
        elif key == "Lesson":
            current.lesson = value
        elif key == "Check":
            current.check = value
    ids = [lesson.id for lesson in lessons]
    for lesson in lessons:
        if lesson.status not in STATUSES:
            problems.append(f"{lesson.id}: status must be active or superseded")
        if not DATE_RE.match(lesson.created):
            problems.append(f"{lesson.id}: created must be a date (YYYY-MM-DD)")
        if lesson.status == "superseded" and not lesson.superseded:
            problems.append(f"{lesson.id}: superseded lessons need a Superseded date or reason")
        if not lesson.evidence:
            problems.append(f"{lesson.id}: every lesson needs evidence (a PR, CI run, task, or run folder)")
        if not lesson.lesson:
            problems.append(f"{lesson.id}: the lesson text is empty")
    duplicates = sorted({i for i in ids if ids.count(i) > 1})
    problems += [f"{i}: duplicate id" for i in duplicates]
    return lessons, problems


DEFAULT_INTRO = """# Lessons

Curated memory of the factory, versioned with the project. Each lesson cites its evidence and is
`active` or `superseded` (with the date). A lesson that keeps coming back should become a
deterministic check: a test, a `factory.policy.json` rule, or a lint. Proposals may cite the
lesson they rely on, for example "Based on L-002".

Managed by `.factory/run lessons`; edit by hand only to curate."""


def render(lessons: Sequence[Lesson], intro: str) -> str:
    out = [intro.rstrip(), ""]
    for lesson in lessons:
        out += [f"## {lesson.id}", f"- Status: {lesson.status}", f"- Created: {lesson.created}"]
        if lesson.superseded:
            out.append(f"- Superseded: {lesson.superseded}")
        out += [f"- Evidence: {'; '.join(lesson.evidence)}", f"- Lesson: {lesson.lesson}"]
        if lesson.check:
            out.append(f"- Check: {lesson.check}")
        out.append("")
    return "\n".join(out).rstrip() + "\n"


def split_intro(text: str) -> str:
    index = text.find("\n## L-")
    return text if index < 0 else text[:index]


def load(root: Path) -> tuple[str, list[Lesson], list[str]]:
    path = lessons_path(root)
    if not path.is_file():
        return DEFAULT_INTRO, [], []
    text = path.read_text(encoding="utf-8")
    lessons, problems = parse(text)
    return split_intro(text), lessons, problems


def next_id(lessons: Sequence[Lesson]) -> str:
    numbers = [int(lesson.id[2:]) for lesson in lessons]
    return f"L-{(max(numbers) + 1) if numbers else 1:03d}"


def capture(root: Path, task: str, kind: str, message: str, evidence: str, today: str) -> dict[str, Any]:
    """Record a failure as a candidate; promote it to a lesson when it repeats."""
    path = candidates_path(root)
    data = read_json(path) or {"candidates": {}}
    candidates: dict[str, Any] = data.setdefault("candidates", {})
    sig = signature(kind, message)
    entry = candidates.setdefault(sig, {"kind": kind, "message": message.strip()[:300], "tasks": [], "evidence": []})
    entry["occurrences"] = int(entry.get("occurrences", 0)) + 1
    if task not in entry["tasks"]:
        entry["tasks"].append(task)
    if evidence and evidence not in entry["evidence"]:
        entry["evidence"].append(evidence)
    entry["last_seen"] = today

    intro, lessons, problems = load(root)
    if problems:
        write_json(path, data)
        return {"candidate": sig, "promoted": None, "warning": "lessons file is invalid: " + "; ".join(problems)}
    existing = next((lesson for lesson in lessons if lesson.check == f"signature:{sig}"), None)
    promoted = None
    repeated = len(entry["tasks"]) >= PROMOTE_TASKS or entry["occurrences"] >= PROMOTE_OCCURRENCES
    if existing is not None:
        for item in entry["evidence"]:
            if item not in existing.evidence:
                existing.evidence.append(item)
        lessons_path(root).write_text(render(lessons, intro), encoding="utf-8")
        entry["lesson"] = existing.id
    elif repeated:
        lesson = Lesson(
            id=next_id(lessons),
            status="active",
            created=today,
            evidence=list(entry["evidence"]) or [f"task {t}" for t in entry["tasks"]],
            lesson=f"Repeated failure ({kind}): {entry['message']}",
            check=f"signature:{sig}",
        )
        lessons.append(lesson)
        lessons_path(root).parent.mkdir(parents=True, exist_ok=True)
        lessons_path(root).write_text(render(lessons, intro), encoding="utf-8")
        entry["lesson"] = lesson.id
        promoted = lesson.id
    write_json(path, data)
    return {"candidate": sig, "occurrences": entry["occurrences"], "tasks": entry["tasks"], "promoted": promoted}


def check_candidates(root: Path) -> list[dict[str, Any]]:
    """Active lessons seen often enough that they should become a deterministic check."""
    _, lessons, _ = load(root)
    data = read_json(candidates_path(root)) or {"candidates": {}}
    by_lesson = {v.get("lesson"): v for v in data.get("candidates", {}).values() if v.get("lesson")}
    out = []
    for lesson in lessons:
        if lesson.status != "active":
            continue
        entry = by_lesson.get(lesson.id, {})
        count = max(len(lesson.evidence), int(entry.get("occurrences", 0)))
        if count >= CHECK_THRESHOLD:
            out.append({"id": lesson.id, "lesson": lesson.lesson, "evidence": lesson.evidence, "seen": count})
    return out


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="factory.lessons", description=__doc__.split("\n")[0])
    parser.add_argument("--board", type=Path, help="path to kanvas.json (the project root is its folder)")
    parser.add_argument("--format", choices=("text", "json"), default="text")
    sub = parser.add_subparsers(dest="cmd", required=True)
    p_list = sub.add_parser("list", help="print lessons (active ones by default)")
    p_list.add_argument("--all", action="store_true", help="include superseded lessons")
    sub.add_parser("validate", help="exit 1 if the lessons file is malformed")
    p_cap = sub.add_parser("capture", help="record a failure as a candidate; promote it when it repeats")
    p_cap.add_argument("--task", required=True)
    p_cap.add_argument("--kind", default="other")
    p_cap.add_argument("--message", required=True)
    p_cap.add_argument("--evidence", default="", help="PR, CI run, or run folder")
    p_cap.add_argument("--date", help="YYYY-MM-DD (default: today, UTC)")
    p_sup = sub.add_parser("supersede", help="mark a lesson superseded")
    p_sup.add_argument("id")
    p_sup.add_argument("--by", required=True, help="what replaced it: a check, a PR, or a newer lesson")
    p_sup.add_argument("--date", help="YYYY-MM-DD (default: today, UTC)")
    sub.add_parser("check-candidates", help="active lessons that should become a deterministic check")
    args = parser.parse_args(argv)
    root = project_root(board_path(args.board))
    today = utc_now().strftime("%Y-%m-%d")

    try:
        intro, lessons, problems = load(root)
        if args.cmd == "validate":
            for problem in problems:
                print(f"error: {problem}", file=sys.stderr)
            if not problems:
                if lessons_path(root).is_file():
                    print(f"OK: {len(lessons)} lesson(s) in {LESSONS_FILE}")
                else:
                    print(f"OK: no {LESSONS_FILE} yet")
            return 1 if problems else 0
        if args.cmd == "list":
            shown = [lesson for lesson in lessons if args.all or lesson.status == "active"]
            if args.format == "json":
                print(json.dumps([lesson.__dict__ for lesson in shown], indent=2, ensure_ascii=False))
            elif not shown:
                print("No active lessons.")
            else:
                for lesson in shown:
                    print(f"{lesson.id} [{lesson.status}, {lesson.created}] {lesson.lesson}")
                    print(f"    evidence: {'; '.join(lesson.evidence)}")
            return 0
        if args.cmd == "check-candidates":
            found = check_candidates(root)
            if args.format == "json":
                print(json.dumps(found, indent=2, ensure_ascii=False))
            elif not found:
                print("No lesson needs a deterministic check yet.")
            else:
                for item in found:
                    print(f"{item['id']} (seen {item['seen']} times): {item['lesson']}")
            return 0
        if args.cmd == "capture":
            result = capture(root, args.task.upper(), args.kind, args.message, args.evidence, args.date or today)
            if args.format == "json":
                print(json.dumps(result, indent=2))
            else:
                print(f"promoted to {result['promoted']}" if result.get("promoted") else "recorded as a candidate")
            return 0
        if problems:
            raise LoopError("lessons file is invalid: " + "; ".join(problems))
        target = next((lesson for lesson in lessons if lesson.id == args.id.upper()), None)
        if target is None:
            raise LoopError(f"no lesson {args.id}")
        target.status = "superseded"
        target.superseded = f"{args.date or today} by {args.by}"
        lessons_path(root).write_text(render(lessons, intro), encoding="utf-8")
        print(f"{target.id} superseded")
        return 0
    except (LoopError, OSError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
