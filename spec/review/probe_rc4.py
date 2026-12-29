"""Review evidence for 4fb9d4d only, not acceptance criteria for v2.

Run with Python 3.11+ and the rc.4 binary. All CLI writes go to a new
temporary project. SQLite is used solely to inspect the fixture.
"""
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory


def require(condition, details):
    if not condition:
        raise AssertionError(details)


def run(exe, root):
    def cli(command, *args, payload=None, expected=0):
        result = subprocess.run(
            [exe, command, "--json", *args], cwd=root, timeout=20,
            input=json.dumps(payload).encode() if payload else b"", capture_output=True,
        )
        require(result.returncode == expected, (command, result.stdout, result.stderr))
        return json.loads(result.stdout)

    def plan(base, *ops):
        return cli("plan", "-", payload={"v": 1, "base": base, "changes": ops})["data"]

    def requirement(title):
        fields = {"kind": "functional", "title": title, "statement": title}
        return {"op": "create", "type": "REQ", "as": "new_req", "set": fields}

    def guide(ref):
        fields = {"title": "How to pin", "body": "Pin the card.", "related_to": [ref]}
        return {"op": "create", "type": "GUIDE", "set": fields}

    def show(record, key):
        return cli("show", record, "--plan", key)["data"]["items"][0]["record"]

    def read(sql, *args):
        uri = (root / ".docs" / "project.sqlite").as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True)) as db:
            return db.execute(sql, args).fetchall()

    base = cli("init")["revision"]
    a = plan(base, requirement("Export"))
    b = plan(base, requirement("Pin"), guide("@new_req"))
    previous = show("GUIDE-001", b["plan"])["related_to"][0]
    require(previous == a["assigned"][0]["id"], previous)
    require(show(previous, b["plan"])["title"] == "Pin", b)
    head = cli("apply", a["plan"])["revision"]
    failure = cli("apply", b["plan"], expected=6)
    require("STALE_BASE" in [i["code"] for i in failure["issues"]], failure)

    # Explicitly supply two distinct reconstructions. rc.4 does not rebase itself.
    for target, expected in ((previous, "Export"), ("@new_req", "Pin")):
        retry = plan(head, requirement("Pin"), guide(target))
        new_id = retry["assigned"][0]["id"]
        actual = show("GUIDE-001", retry["plan"])["related_to"][0]
        title = show(actual, retry["plan"])["title"]
        require(new_id != previous and title == expected, (previous, new_id, actual, title))
        print("rebuilt with", target, "new record", new_id, "reference", actual, title)

    body = "# Notes\n\n## BR-001. Search\n\nFind notes.\n"
    preview = plan(head, {"op": "update", "id": "BRD", "set": {"body": body}})
    files = read("SELECT id FROM planned_files WHERE plan_id=?", preview["plan"])
    cli("apply", preview["plan"])
    history_ids = cli("history")["data"]["items"][0]["ids"]
    require(files == [("BRD",)] and set(history_ids) == {"BRD", "BR-001"}, history_ids)
    print("BRD stored as", files, "history", history_ids)

    path = root / "screen.fig"
    path.write_bytes(bytes(range(256)) * 4096)
    fields = {"kind": "mockup", "title": "Screen", "file": path.name}
    art = plan(cli("status")["revision"],
               {"op": "create", "type": "ART", "attach": path.name, "set": fields})
    base = cli("apply", art["plan"])["revision"]
    before = read("SELECT count(*) FROM plans")[0][0]
    for i in range(6):
        plan(base, {"op": "update", "id": "ART-001", "set": {"title": f"Name {i}"}})
    delta = read("SELECT count(*) FROM plans")[0][0] - before
    size, variants = read("SELECT sum(length(asset)),count(DISTINCT asset) "
                          "FROM planned_files WHERE id='ART-001'")[0]
    require(delta == 6 and base == cli("status")["revision"], delta)
    require((size, variants) == (6 * path.stat().st_size, 1), (size, variants))
    print("same revision,", delta, "more plans,", size, "asset bytes,", variants, "distinct")
    require(cli("check")["ok"], "invalid fixture")


if __name__ == "__main__":
    with TemporaryDirectory(prefix="mnea-audit-") as folder:
        run(Path(sys.argv[1]).resolve(strict=True), Path(folder).resolve())
