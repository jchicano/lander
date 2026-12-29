"""Deterministic architecture checks: layers and forbidden imports.

Configured under the `architecture` key of `factory.policy.json`:

    "architecture": {
      "package": "src/dummy_service",
      "layers": ["domain", "repository", "service"],
      "forbidden_imports": {"domain": ["sqlite3", "requests"]}
    }

`layers` goes from the lowest layer to the highest: a module may only import
modules in its own layer or lower layers. This way, a rule you correct an agent
on in prose today becomes a CI failure that no agent can ignore.

    python -m factory.architecture --policy factory.policy.json --root .
"""

from __future__ import annotations

import argparse
import ast
import json
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class ArchitectureRules:
    package: Path
    layers: tuple[str, ...]
    forbidden_imports: dict[str, tuple[str, ...]]


def parse_rules(data: object) -> ArchitectureRules:
    if not isinstance(data, dict):
        raise ValueError("'architecture' must be an object")
    package, layers = data.get("package"), data.get("layers")
    if not isinstance(package, str) or not package:
        raise ValueError("architecture.package must be the package path")
    if not isinstance(layers, list) or not layers or not all(isinstance(x, str) for x in layers):
        raise ValueError("architecture.layers must be a list of modules from the lowest layer to the highest")
    raw = data.get("forbidden_imports", {})
    if not isinstance(raw, dict) or not all(isinstance(v, list) for v in raw.values()):
        raise ValueError("architecture.forbidden_imports must map layer -> list of modules")
    return ArchitectureRules(Path(package), tuple(layers), {k: tuple(map(str, v)) for k, v in raw.items()})


def _imports(tree: ast.AST, package_name: str) -> list[tuple[int, str]]:
    """(line, absolute module) of each import; relative imports are resolved inside the package."""
    out: list[tuple[int, str]] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            out.extend((node.lineno, alias.name) for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            if node.level:
                base = f"{package_name}.{node.module}" if node.module else package_name
                names = [base] if node.module else [f"{package_name}.{a.name}" for a in node.names]
                out.extend((node.lineno, n) for n in names)
            elif node.module:
                out.append((node.lineno, node.module))
    return out


def check(root: Path, rules: ArchitectureRules) -> list[str]:
    package_dir = root / rules.package
    if not package_dir.is_dir():
        return [f"package {rules.package} does not exist"]
    pkg = package_dir.name
    rank = {layer: i for i, layer in enumerate(rules.layers)}
    errors: list[str] = []
    for layer in rules.layers:
        if not (package_dir / f"{layer}.py").is_file() and not (package_dir / layer).is_dir():
            errors.append(f"layer '{layer}' does not exist in {rules.package}")
    for path in sorted(package_dir.rglob("*.py")):
        rel = path.relative_to(package_dir)
        layer = rel.parts[0].removesuffix(".py")
        if layer not in rank:
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for line, module in _imports(tree, pkg):
            where = f"{rules.package / rel}:{line}"
            parts = module.split(".")
            if parts[0] == pkg and len(parts) > 1 and parts[1] in rank and rank[parts[1]] > rank[layer]:
                errors.append(f"{where}: layer '{layer}' must not import the higher layer '{parts[1]}'")
            for banned in rules.forbidden_imports.get(layer, ()):
                if module == banned or module.startswith(banned + "."):
                    errors.append(f"{where}: layer '{layer}' must not import '{module}'")
    return errors


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="factory.architecture", description=__doc__.split("\n")[0])
    parser.add_argument("--policy", type=Path, default=Path("factory.policy.json"))
    parser.add_argument("--root", type=Path, default=Path("."))
    args = parser.parse_args(argv)
    try:
        data = json.loads(args.policy.read_text(encoding="utf-8"))
        if "architecture" not in data:
            print("no architecture rules in the policy; nothing to check")
            return 0
        errors = check(args.root, parse_rules(data["architecture"]))
    except (OSError, ValueError, SyntaxError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 2
    for err in errors:
        print(f"error: {err}")
    if not errors:
        print("OK: layered architecture respected")
    return 1 if errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
