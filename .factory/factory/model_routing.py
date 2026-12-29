"""Role-based model routing with automatic escalation on tier and retries.

The human configures models once, in the optional `models` section of `factory.policy.json`:

    "models": {
      "planner": "zai/glm-...",
      "coder": "opencode/<free-coding-model>",
      "coder_escalated": "deepseek/...",
      "reviewer": "deepseek/...",
      "escalate_on_tiers": ["tier-2-review", "tier-3-human"],
      "escalate_after_failures": 1
    }

Any model left empty, or a missing section, means "use the OpenCode default model", so existing
projects keep working. An optional `models` object in `opencode.json` overrides the policy.

The selection is deterministic:
- planner and reviewer always use their own model;
- coder uses `coder` on the first attempt of a tier-1 task, and `coder_escalated` when the
  task's contract tier is in `escalate_on_tiers` or when the task already failed
  `escalate_after_failures` attempts in its current attempt window (after a human unblock the
  window starts again).

    .factory/run model_routing select --role coder --task QA-02 [--format json]
    .factory/run model_routing sync-opencode [--check]
    .factory/run model_routing validate
"""

from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Sequence
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

from factory.kanvas_sync import extract_contract, load_board, task_map
from factory.loop_common import LoopError, board_path, check_task_id, project_root, read_json, state_dir

ROLES = ("planner", "coder", "reviewer")
MODEL_KEYS = ("planner", "coder", "coder_escalated", "reviewer")
TIERS = ("tier-1-auto", "tier-2-review", "tier-3-human")
DEFAULT_ESCALATE_TIERS = ("tier-2-review", "tier-3-human")
DEFAULT_ESCALATE_AFTER = 1
PROFILES = {
    "planner": "factory-planner",
    "coder": "factory-coder",
    "coder_escalated": "factory-coder-escalated",
    "reviewer": "factory-reviewer",
}
PROFILE_DESCRIPTIONS = {
    "factory-planner": "Plans work: discovers opportunities and writes task contracts.",
    "factory-coder": "Implements an approved contract (default coding model).",
    "factory-coder-escalated": "Implements a contract after a failed attempt or on a higher tier (stronger model).",
}


@dataclass(frozen=True)
class ModelConfig:
    planner: str = ""
    coder: str = ""
    coder_escalated: str = ""
    reviewer: str = ""
    escalate_on_tiers: tuple[str, ...] = DEFAULT_ESCALATE_TIERS
    escalate_after_failures: int = DEFAULT_ESCALATE_AFTER


@dataclass(frozen=True)
class Selection:
    role: str
    task: str | None
    model: str
    profile: str
    escalated: bool
    tier: str | None
    failed_attempts: int | None
    reason: str

    def to_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data["model"] = self.model or None
        data["uses_opencode_default"] = not self.model
        return data


def policy_path(root: Path, explicit: Path | None = None) -> Path:
    return explicit if explicit is not None else root / "factory.policy.json"


def _models_object(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        raise LoopError(f"cannot read {path}: {e}") from None
    models = data.get("models") if isinstance(data, dict) else None
    if models is None:
        return {}
    if not isinstance(models, dict):
        raise LoopError(f"{path}: 'models' must be an object")
    return models


def validate_models(models: dict[str, Any], source: str) -> tuple[list[str], list[str]]:
    errors: list[str] = []
    warnings: list[str] = []
    for key, value in models.items():
        if key in MODEL_KEYS:
            if not isinstance(value, str):
                errors.append(f"{source}: models.{key} must be a string")
            elif value and ("/" not in value or value.strip() != value or " " in value):
                warnings.append(f"{source}: models.{key} = {value!r} does not look like 'provider/model'")
        elif key == "escalate_on_tiers":
            if not isinstance(value, list) or not all(v in TIERS for v in value):
                errors.append(f"{source}: models.escalate_on_tiers must be a list of tiers: {', '.join(TIERS)}")
        elif key == "escalate_after_failures":
            if not isinstance(value, int) or isinstance(value, bool) or value < 1:
                errors.append(f"{source}: models.escalate_after_failures must be an integer >= 1")
        else:
            warnings.append(f"{source}: unknown key models.{key}")
    coder, reviewer = models.get("coder", ""), models.get("reviewer", "")
    if isinstance(coder, str) and isinstance(reviewer, str) and coder and coder == reviewer:
        warnings.append(
            f"{source}: reviewer uses the same model as coder ({coder}); the second opinion is less independent"
        )
    escalated = models.get("coder_escalated", "")
    if isinstance(coder, str) and isinstance(escalated, str) and coder and coder == escalated:
        warnings.append(f"{source}: coder_escalated is the same model as coder ({coder}); escalation changes nothing")
    return errors, warnings


def load_config(root: Path, policy: Path | None = None, opencode: Path | None = None) -> ModelConfig:
    merged: dict[str, Any] = {}
    merged.update(_models_object(policy_path(root, policy)))
    override = _models_object(opencode if opencode is not None else root / "opencode.json")
    merged.update({k: v for k, v in override.items() if v not in ("", None)})
    errors, _ = validate_models(merged, "models")
    if errors:
        raise LoopError("; ".join(errors))
    tiers = merged.get("escalate_on_tiers", list(DEFAULT_ESCALATE_TIERS))
    return ModelConfig(
        planner=str(merged.get("planner", "") or ""),
        coder=str(merged.get("coder", "") or ""),
        coder_escalated=str(merged.get("coder_escalated", "") or ""),
        reviewer=str(merged.get("reviewer", "") or ""),
        escalate_on_tiers=tuple(tiers),
        escalate_after_failures=int(merged.get("escalate_after_failures", DEFAULT_ESCALATE_AFTER)),
    )


def task_tier(board: Path | None, task_id: str) -> str | None:
    if board is None or not board.is_file():
        return None
    task = task_map(load_board(board)).get(task_id.upper())
    if task is None:
        raise LoopError(f"task {task_id} is not on the board")
    try:
        contract = extract_contract(task)
    except Exception:
        return None
    return contract.reversibility_tier if contract else None


def failed_attempts(root: Path, task_id: str) -> int:
    """Failed attempts in the task's current window (since the last human unblock)."""
    record = read_json(state_dir(root) / "attempts" / f"{task_id.upper()}.json")
    if not record:
        return 0
    start = int(record.get("window_start", 0) or 0)
    return sum(1 for a in record.get("attempts", [])[start:] if a.get("status") in ("failed", "blocked"))


def select(config: ModelConfig, role: str, task: str | None, tier: str | None, failures: int | None) -> Selection:
    if role not in ROLES:
        raise LoopError(f"unknown role {role!r}: use one of {', '.join(ROLES)}")
    if role in ("planner", "reviewer"):
        model = getattr(config, role)
        reason = f"role={role} -> {role}" + ("" if model else " (OpenCode default model)")
        return Selection(role, task, model, PROFILES[role], False, None, None, reason)
    attempt = (failures or 0) + 1
    why = ""
    if tier is not None and tier in config.escalate_on_tiers:
        why = f"escalated: tier={tier}"
    elif failures is not None and failures >= config.escalate_after_failures:
        why = f"escalated: {failures} prior failed attempt{'s' if failures != 1 else ''}"
    escalated = bool(why)
    key = "coder_escalated" if escalated else "coder"
    model = getattr(config, key)
    context = f"role=coder tier={tier or 'unknown'} attempt={attempt}"
    if escalated:
        reason = f"{context} -> {why}"
        if not model:
            # No stronger model configured: keep the default coder rather than failing.
            model = config.coder
            reason += "; no coder_escalated configured, using " + ("coder" if model else "the OpenCode default model")
    else:
        reason = f"{context} -> default coder" + ("" if model else " (OpenCode default model)")
    return Selection(role, task, model, PROFILES[key], escalated, tier, failures, reason)


def resolve(root: Path, board: Path | None, role: str, task: str | None, policy: Path | None = None) -> Selection:
    config = load_config(root, policy)
    tier = failures = None
    if task and role == "coder":
        tier = task_tier(board, task)
        failures = failed_attempts(root, task)
    return select(config, role, task.upper() if task else None, tier, failures)


# --- sync-opencode -------------------------------------------------------------------------------


def opencode_config_format(data: dict[str, Any]) -> str:
    """Return 'v2', 'v1', or 'unknown' for a parsed opencode.json object."""
    if "permissions" in data or "agents" in data:
        return "v2"
    if "permission" in data or "agent" in data:
        return "v1"
    return "unknown"


def sync_opencode(root: Path, opencode: Path, policy: Path | None, check: bool) -> tuple[int, list[str]]:
    """Write the configured models into the factory agent profiles, keeping everything else."""
    config = load_config(root, policy, opencode=None)
    if not opencode.is_file():
        raise LoopError(f"{opencode} not found")
    original = opencode.read_text(encoding="utf-8")
    data = json.loads(original)
    # OpenCode v2 stores profiles under "agents"; keep syncing legacy v1 files under "agent".
    agents_key = "agent" if ("agent" in data and "agents" not in data) else "agents"
    agents = data.setdefault(agents_key, {})
    changes: list[str] = []
    template_agents = _template_agents()
    for key, profile in PROFILES.items():
        entry = agents.get(profile)
        if not isinstance(entry, dict):
            entry = dict(template_agents.get(profile, {"mode": "subagent"}))
            agents[profile] = entry
            changes.append(f"add agent {profile}")
        model = getattr(config, key)
        if model:
            if entry.get("model") != model:
                changes.append(f"{profile}: model {entry.get('model') or '(default)'} -> {model}")
                entry["model"] = model
        elif "model" in entry:
            changes.append(f"{profile}: model {entry['model']} -> (OpenCode default)")
            del entry["model"]
    if changes and not check:
        indent = 2
        opencode.write_text(json.dumps(data, indent=indent, ensure_ascii=False) + "\n", encoding="utf-8")
    return (1 if check and changes else 0), changes


def _template_agents() -> dict[str, Any]:
    """Profiles to create when opencode.json lacks them: the template's, or built-in copies."""
    candidates = [
        Path(__file__).resolve().parents[1] / "templates" / "opencode" / "opencode.json",
        Path(__file__).resolve().parent / "opencode.json",
    ]
    for path in candidates:
        if path.is_file():
            data = json.loads(path.read_text(encoding="utf-8"))
            agents = data.get("agents") or data.get("agent") or {}
            if isinstance(agents, dict) and agents:
                return agents
    return {
        "factory-planner": {
            "description": PROFILE_DESCRIPTIONS["factory-planner"],
            "mode": "primary",
            "system": "You plan work for this repository. Follow the discover-opportunities skill.",
        },
        "factory-coder": {
            "description": PROFILE_DESCRIPTIONS["factory-coder"],
            "mode": "primary",
            "system": "You implement one approved Kanvas task. Follow the execute-contract skill.",
        },
        "factory-coder-escalated": {
            "description": PROFILE_DESCRIPTIONS["factory-coder-escalated"],
            "mode": "primary",
            "system": "You implement one approved Kanvas task after a failed attempt or on a higher tier.",
        },
        "factory-reviewer": {
            "description": "Independent second opinion; cannot edit.",
            "mode": "subagent",
            "permissions": [{"action": "edit", "resource": "*", "effect": "deny"}],
        },
    }


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="factory.model_routing", description=__doc__.split("\n")[0])
    parser.add_argument("--board", type=Path, help="path to kanvas.json")
    parser.add_argument("--policy", type=Path, help="path to factory.policy.json")
    sub = parser.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("select", help="choose the model and agent profile for a role")
    s.add_argument("--role", choices=ROLES, required=True)
    s.add_argument("--task", help="task id, to read its tier and failed attempts")
    s.add_argument("--format", choices=("text", "json"), default="text")
    y = sub.add_parser("sync-opencode", help="write the configured models into the OpenCode agent profiles")
    y.add_argument("--opencode", type=Path, help="path to opencode.json (default: next to the board)")
    y.add_argument("--check", action="store_true", help="exit 1 if opencode.json is out of sync, without writing")
    sub.add_parser("validate", help="check the models configuration")
    args = parser.parse_args(argv)

    board = board_path(args.board)
    root = project_root(board)
    try:
        if args.cmd == "select":
            task = check_task_id(args.task) if args.task else None
            result = resolve(root, board, args.role, task, args.policy)
            if args.format == "json":
                print(json.dumps(result.to_dict(), indent=2, ensure_ascii=False))
            else:
                print(f"model: {result.model or '(OpenCode default)'}")
                print(f"profile: {result.profile}")
                print(f"reason: {result.reason}")
            return 0
        if args.cmd == "sync-opencode":
            opencode = args.opencode or root / "opencode.json"
            code, changes = sync_opencode(root, opencode, args.policy, args.check)
            if not changes:
                print(f"OK: {opencode} matches the models configuration")
            for change in changes:
                print(("would change " if args.check else "changed ") + change)
            return code
        problems = 0
        warnings: list[str] = []
        for path in (policy_path(root, args.policy), root / "opencode.json"):
            errors, warns = validate_models(_models_object(path), path.name)
            for e in errors:
                print(f"error: {e}", file=sys.stderr)
            problems += len(errors)
            warnings += warns
        for w in warnings:
            print(f"warning: {w}")
        if problems:
            return 1
        config = load_config(root, args.policy)
        shown = ", ".join(f"{k}={getattr(config, k) or 'default'}" for k in MODEL_KEYS)
        print(
            f"OK: {shown}; escalate on {', '.join(config.escalate_on_tiers) or 'no tier'} "
            f"or after {config.escalate_after_failures} failed attempt(s)"
        )
        return 0
    except (LoopError, OSError, ValueError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
