"""Record timings and search output on an isolated data set. No thresholds are implied."""
import json
from pathlib import Path
import platform
import statistics
import subprocess
import time

from harness import EXE, SPEC, json_file
from notes import Notes


def timed(call):
    start = time.perf_counter()
    result = call()
    return result, round(1000 * (time.perf_counter() - start), 1)


def report(case):
    output = {
        "version": subprocess.check_output([EXE, "--version"]).decode().strip(),
        "machine": [platform.platform(), platform.processor()],
        "queries": [],
        "timings_ms": [],
    }
    for path in [SPEC / "cli/search_queries.json", Path(__file__).with_name("blind_queries.json")]:
        for phrase, targets in json_file(path):
            expected = [case.names[key] for key in targets]
            result = case.ids(phrase, "--limit", "5")
            output["queries"].append(dict(
                dataset=path.stem, phrase=phrase, expected=expected, top5=result,
                rank=next((i + 1 for i, key in enumerate(result) if key in expected), None),
            ))
    for added in [0, 100, 500]:
        changes = [{"op": "create", "type": "REQ", "set": {
            "kind": "functional", "title": f"Сохранение положения {added}-{i}",
            "statement": f"Система хранит новые координаты карточки в группе {added}-{i}.",
        }} for i in range(added)]
        base, status_ms = timed(case.current)
        plan_ms = apply_ms = None
        if changes:
            proposal, plan_ms = timed(lambda: case.prepare(*changes, base=base))
            _, apply_ms = timed(lambda: case.cli("apply", proposal["data"]["plan"]))
        search = [timed(lambda: case.ids("координаты карточки", "--limit", "5"))[1]
                  for _ in range(5)]
        output["timings_ms"].append(dict(
            records=case.data("check")["records"], added=added, status_before=status_ms,
            plan=plan_ms, apply=apply_ms, find=search, find_median=statistics.median(search),
            database_bytes=case.db.stat().st_size,
        ))
    return output


if __name__ == "__main__":
    project = Notes()
    try:
        project.setUp()
        print(json.dumps(report(project), ensure_ascii=False, indent=2))
    finally:
        project.doCleanups()
