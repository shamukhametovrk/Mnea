"""Architecture experiment only. Use Python 3.11+ and an optional Mnea rc.4 binary.

python spec/architecture/review_experiment.py [bin/mnea.exe]
The binary, if supplied, runs only inside a fresh temporary project. The second
part is an independent SQLite model. No product database is opened by Python.
"""
import json
import sqlite3
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier


def require(ok, detail):
    if not ok:
        raise AssertionError(detail)


def race(left, right):
    ready = Barrier(2, timeout=10)

    def run(action):
        ready.wait()
        return action()

    with ThreadPoolExecutor(2) as workers:
        return list(workers.map(run, (left, right)))


def baseline(exe, root):
    root.mkdir()

    def cli(cmd, *args, change=None):
        raw = json.dumps(change).encode() if change else b""
        result = subprocess.run([exe, cmd, "--json", *args], cwd=root, input=raw,
                                capture_output=True, timeout=20)
        return json.loads(result.stdout)

    base = cli("init")["revision"]

    def prepare(title):
        change = {"op": "create", "type": "REQ", "set": {
            "kind": "functional", "title": title, "statement": title}}
        return cli("plan", "-", change={"v": 1, "base": base, "changes": [change]})["data"]

    a, b = prepare("Pin"), prepare("Unpin")
    require(a["plan"] != b["plan"], "two different plans required")
    ids = [item["assigned"][0]["id"] for item in (a, b)]
    require(ids[0] == ids[1], ids)
    before = len(cli("history")["data"]["items"])
    def apply(p):
        return cli("apply", p["plan"])

    x, y = race(lambda: apply(a), lambda: apply(b))
    if not x["ok"]:
        x, y, a, b = y, x, b, a
    require(x["ok"] and not y["ok"], (x, y))
    require("STALE_BASE" in {i["code"] for i in y["issues"]}, y)
    replay = apply(a)
    require(replay["data"]["replayed"] and x["revision"] == replay["revision"], replay)
    require(len(cli("history")["data"]["items"]) == before + 1, "unexpected revision count")
    print("rc.4: duplicate provisional IDs", ids, "one publication, STALE_BASE, replay OK")


def simulate(path, actions=None):
    # Model one proposal. The guard changes when the discussion or state changes.
    db = sqlite3.connect(path, isolation_level=None, timeout=5)
    db.executescript("""
        CREATE TABLE review(id INTEGER PRIMARY KEY, version INTEGER, state TEXT, guard INTEGER, base INTEGER);
        INSERT INTO review VALUES(1, 1, 'open', 1, 0);
        CREATE TABLE saved(rev INTEGER PRIMARY KEY, version INTEGER UNIQUE);
        CREATE TABLE comments(version INTEGER, text TEXT);
    """)

    def act(action, seen_version=1, seen_guard=1):
        con = sqlite3.connect(path, isolation_level=None, timeout=5)
        try:
            con.execute("BEGIN IMMEDIATE")
            version, state, guard, base = con.execute(
                "SELECT version, state, guard, base FROM review WHERE id=1").fetchone()
            head = con.execute("SELECT coalesce(max(rev),0) FROM saved").fetchone()[0]
            if action == "publish" and con.execute(
                    "SELECT rev FROM saved WHERE version=?", (seen_version,)).fetchone():
                return "receipt"
            if action == "elsewhere":
                con.execute("INSERT INTO saved VALUES(?, 99)", (head + 1,))
            elif (version, state, guard, base) != (seen_version, "open", seen_guard, head):
                return "refresh"
            elif action == "comment":
                con.execute("INSERT INTO comments VALUES(?, 'Please revise')", (version,))
                con.execute("UPDATE review SET guard=guard+1")
            elif action == "replace":
                con.execute("UPDATE review SET version=version+1, guard=guard+1")
            elif action in ("publish", "interrupt"):
                con.execute("INSERT INTO saved VALUES(?, ?)", (head + 1, version))
                if action == "interrupt":
                    return "rollback"
                con.execute("UPDATE review SET state='published',guard=guard+1")
            elif action in ("reject", "request_changes"):
                con.execute("UPDATE review SET state=?,guard=guard+1", (action,))
            else:
                raise ValueError(action)
            con.commit()
            return action
        finally:
            con.close()  # rolls back incomplete actions

    try:
        if actions is None:
            require(act("interrupt") == "rollback", "interruption point")
            require(db.execute("SELECT count(*) FROM saved").fetchone()[0] == 0, "partial result")
            require(act("comment") == "comment", "comment")
            require(act("publish") == "refresh", "unseen comment")
            require(act("replace", seen_guard=2) == "replace", "replacement")
            require(act("publish", seen_guard=3) == "refresh", "old version")
            require(act("elsewhere") == "elsewhere", "parallel publication")
            require(act("publish", 2, 3) == "refresh", "wrong base")
            print("model: rollback, unseen comment, old version and changed base OK")
            return
        result = race(lambda: act(actions[0]), lambda: act(actions[1]))
        state = db.execute("SELECT state FROM review").fetchone()[0]
        count = db.execute("SELECT count(*) FROM saved WHERE version=1").fetchone()[0]
        require(count == int(state == "published"), (actions, result, state))
        if actions[1] in ("reject", "request_changes") and not count:
            require(state == actions[1], (state, result))
        if actions[1] == "replace" and not count:
            require(db.execute("SELECT version FROM review").fetchone()[0] == 2, result)
        require(("publish" in result) == bool(count), (actions, result))
        if actions[1] == "publish":
            require(sorted(result) == ["publish", "receipt"], result)
        else:
            require(result in (["publish", "refresh"], ["refresh", actions[1]]), result)
            comments = db.execute("SELECT count(*) FROM comments").fetchone()[0]
            require(comments == int("comment" in result), "comment lost")
        return result
    finally:
        db.close()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="mnea-architecture-") as tmp:
        folder = Path(tmp)
        if len(sys.argv) > 1:
            baseline(Path(sys.argv[1]).resolve(strict=True), folder / "project")
        print("SQLite", sqlite3.sqlite_version)
        for other in ("publish", "reject", "request_changes", "replace", "comment"):
            for i in range(10):
                simulate(folder / f"{other}-{i}.db", ("publish", other))
            print("model: publish /", other, "10 of 10 OK")
        simulate(folder / "ordered.db")
