"""Line coverage that only goes up, until it reaches the target.

    python tools/coverage_floor.py check                       # CI: every total against its floor
    python tools/coverage_floor.py raise frontend=95.4 api=95.1  # move floors up after a better run

coverage-floors.json beside the repository root holds a floor per area and
the target they climb to. The test stages write each area's measured total
(a bare percentage) to coverage-totals/<area>.txt; `check` fails when any
total is under its floor or missing, and when a total has risen past its
floor it prints the `raise` command that moves the floor up to it, rounded
down to a tenth and never past the target. A floor is never lowered here:
lowering one is a decision, made by editing the file in a reviewed change.

Standard library only.
"""

from __future__ import annotations

import json
import math
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FLOORS = ROOT / "coverage-floors.json"
TOTALS = ROOT / "coverage-totals"


def load(path: Path = FLOORS) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def raised(floor: float, measured: float, target: float) -> float:
    """Where the floor can move to: the measured total, a tenth down, capped at the target."""
    return max(floor, min(math.floor(measured * 10) / 10, target))


def check(floors: dict, totals: Path = TOTALS) -> tuple[bool, list[str], list[str]]:
    """(passed, report lines, `area=value` pairs a raise could take)."""
    target = floors["target"]
    ok, lines, ups = True, [], []
    for area, floor in floors.items():
        if area == "target":
            continue
        path = totals / f"{area}.txt"
        if not path.is_file():
            ok = False
            lines.append(f"{area:9} no total measured ({path.name} missing)")
            continue
        measured = float(path.read_text(encoding="utf-8").strip().rstrip("%"))
        verdict = "BELOW FLOOR" if measured < floor else ("at target" if measured >= target else "ok")
        ok = ok and measured >= floor
        lines.append(f"{area:9} {measured:6.2f}%  floor {floor:g}  target {target:g}  {verdict}")
        new = raised(floor, measured, target)
        if new > floor:
            ups.append(f"{area}={new:g}")
    return ok, lines, ups


def main(argv: list[str]) -> int:
    if argv[:1] == ["check"] and len(argv) == 1:
        ok, lines, ups = check(load())
        print("\n".join(lines))
        if ups:
            print("coverage rose - lock it in: python tools/coverage_floor.py raise " + " ".join(ups))
        return 0 if ok else 1
    if argv[:1] == ["raise"] and len(argv) > 1:
        floors = load()
        for pair in argv[1:]:
            area, _, value = pair.partition("=")
            if area not in floors or area == "target":
                print(f"no such area: {area}", file=sys.stderr)
                return 2
            floors[area] = raised(floors[area], float(value), floors["target"])
        FLOORS.write_text(json.dumps(floors, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(floors))
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
