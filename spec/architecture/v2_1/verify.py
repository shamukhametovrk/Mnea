"""Executable examples for the design, not a v2 client. Only disposable projects."""
from contextlib import closing
from copy import deepcopy
from hashlib import sha256
from itertools import product
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
CLEAN = "DELETE FROM plans WHERE plan_id IN (SELECT plan_id FROM temporary_plans WHERE expires_at<=?)"


def check(condition, info):
    if not condition:
        raise AssertionError(info)


def fails(error, op):
    try:
        op()
    except error:
        return
    raise AssertionError(f"expected {error.__name__}")


def migrate(db):
    # executescript() would implicitly commit the caller's transaction.
    sql = ""
    for line in (HERE / "migration.sql").read_text(encoding="utf8").splitlines(True):
        sql += line
        if sqlite3.complete_statement(sql):
            db.execute(sql)
            sql = ""
    check(not sql.strip() and db.in_transaction, "migration broke transaction")


def storage(exe, folder):
    root, restore = folder / "source", folder / "restored"
    root.mkdir()
    (restore / ".docs").mkdir(parents=True)

    def cli(*args, cwd=root, payload=None, expected=0):
        p = subprocess.run([exe, *args, "--json"], cwd=cwd, capture_output=True,
                           input=json.dumps(payload).encode() if payload else b"", timeout=20)
        check(p.returncode == expected, (args, p.returncode, p.stdout, p.stderr))
        return json.loads(p.stdout)

    def plan(base, change):
        return cli("plan", "-", payload={"v": 1, "base": base, "changes": [change]})["data"]["plan"]

    head = cli("init")["revision"]
    asset = bytes(range(256)) * 4096
    (root / "test.fig").write_bytes(asset)
    change = {"op": "create", "type": "ART", "attach": "test.fig",
              "set": {"kind": "mockup", "title": "Screen", "file": "test.fig"}}
    published = plan(head, change)
    head = cli("apply", published)["revision"]
    plans = [plan(head, {"op": "update", "id": "ART-001", "set": {"title": f"Screen {n}"}})
             for n in range(6)]
    check(head == cli("status")["revision"], "plans changed head")
    instructions = (root / "AGENTS.md").read_bytes()
    path = root / ".docs/project.sqlite"
    with closing(sqlite3.connect(path, isolation_level=None)) as db:
        db.execute("PRAGMA foreign_keys=ON")
        db.create_function("mnea_sha256", 1, lambda b: sha256(b).hexdigest())
        read = lambda sql, *a: db.execute(sql, a).fetchall()
        value = lambda sql, *a: read(sql, *a)[0][0]
        before = read("SELECT plan_id,id,op,doc_path,doc,asset_path,asset FROM planned_files ORDER BY 1,2")
        meta = read("SELECT * FROM plans ORDER BY 1")
        history = read("SELECT * FROM revisions ORDER BY seq")
        check(len(before) == 6 and all(row[-1] == asset for row in before), "fixture")
        db.execute("BEGIN IMMEDIATE")
        with closing(sqlite3.connect(path, timeout=0)) as other:
            fails(sqlite3.OperationalError, lambda: other.execute("BEGIN IMMEDIATE"))
            with closing(sqlite3.connect(restore / ".docs/project.sqlite")) as copy:
                other.backup(copy)
                check(copy.execute("PRAGMA integrity_check").fetchone()[0] == "ok", "backup")
                check(not copy.execute("PRAGMA foreign_key_check").fetchall(), "backup keys")
                check(copy.execute("SELECT * FROM plans ORDER BY 1").fetchall() == meta, "backup plans")
        (restore / "AGENTS.md").write_bytes(instructions)
        db.execute("SAVEPOINT fault")
        migrate(db)
        db.execute("ROLLBACK TO fault")
        check(value("PRAGMA user_version") == 1 and len(read("SELECT asset FROM planned_files")) == 6,
              "rollback failed")
        migrate(db)
        after = read("""SELECT p.plan_id,p.id,p.op,p.doc_path,d.content,p.asset_path,a.content
                        FROM planned_files p LEFT JOIN blobs d ON d.hash=p.doc_hash
                        LEFT JOIN blobs a ON a.hash=p.asset_hash ORDER BY 1,2""")
        check(before == after and meta == read("SELECT * FROM plans ORDER BY 1"), "plan bytes")
        check(history == read("SELECT * FROM revisions ORDER BY seq"), "history")
        check(value("SELECT count(*) FROM blobs WHERE content=?", asset) == 1, "deduplication")
        check(value("SELECT count(*) FROM plan_meta WHERE origin='legacy'") == 6, "legacy")
        check(not read("PRAGMA foreign_key_check") and value("PRAGMA integrity_check") == "ok", "integrity")
        check((root / "AGENTS.md").read_bytes() == instructions, "instructions changed")
        db.commit()
        check(value("PRAGMA user_version") == 2, "schema")
        check(cli("status", expected=3)["issues"][0]["code"] == "VERSION_MISMATCH", "old client")
        check(cli("check", cwd=restore)["ok"], "restore")
        check(cli("apply", published, cwd=restore)["revision"] == head, "restored receipt")
        for p in plans:
            check(cli("plan", "--show", p, cwd=restore)["data"]["plan"] == p, "restored preview")

        # Build native v2 fixtures from the original bytes. Never promote a legacy plan.
        db.execute("BEGIN IMMEDIATE")
        db.execute("DELETE FROM plans")
        ops = json.dumps([{"op": "update", "id": "ART-001", "set": {"title": "Changed"}}])
        doc_hash = sha256(before[0][4]).hexdigest()
        asset_hash = sha256(asset).hexdigest()
        for n in range(6):
            key = f"v{n}"
            db.execute("INSERT INTO plans VALUES(?,2,86400,2,'{}')", (key,))
            db.execute("INSERT INTO planned_files VALUES(?,?,'update',?,?,?,?)",
                       (key, "ART-001", before[0][3], doc_hash, before[0][5], asset_hash))
            db.execute("INSERT INTO plan_meta(plan_id,origin,operations,item_keys) VALUES(?,'direct',?,'{}')",
                       (key, ops))
        db.execute("INSERT INTO proposals VALUES('q1','One'), ('q2','Two'), ('q3','Three')")
        db.execute("""INSERT INTO reviews(version,proposal,number,previous,state) VALUES
                    ('v0','q1',1,NULL,'superseded'),('v1','q1',2,'v0','open'),
                    ('v2','q2',1,NULL,'returned'),('v3','q3',1,NULL,'rejected')""")
        fails(sqlite3.IntegrityError, lambda: db.execute("DELETE FROM plans WHERE plan_id='v0'"))
        fails(sqlite3.IntegrityError, lambda: db.execute(
            "INSERT INTO reviews(version,proposal,number,previous,state) VALUES('v4','q1',3,'v1','open')"))
        db.execute("INSERT INTO drafts VALUES('d1',2,1,NULL,NULL,'[]',NULL)")
        db.execute("INSERT INTO draft_files VALUES('u1','d1',?)", (asset_hash,))
        db.execute("DELETE FROM drafts WHERE draft='d1'")
        guards(db)
        db.execute(CLEAN, (86399,))
        check(value("SELECT count(*) FROM plans") == 6, "early expiry")
        db.execute(CLEAN, (86400,))
        check(value("SELECT count(*) FROM plans") == 4, "expiry boundary")
        db.execute(CLEAN, (25 * 3600,))
        kept = read("SELECT content FROM planned_files JOIN blobs ON hash=asset_hash")
        check(len(kept) == 4 and all(row[0] == asset for row in kept), "pinned assets")
        check(not read("PRAGMA foreign_key_check"), "dangling keys")
        db.rollback()
    print("SQLite: rc.4 backup, writer lock, rollback, migration, restore, 6 plans / 1 asset, 25h OK")


def guards(db):
    """Order pairs against real foreign keys, ownership and draft counters.

    Publication here consumes a plan or marks a version. It deliberately omits
    the Go materializer that writes documents, history and search indices.
    """
    def one(sql, *args):
        return db.execute(sql, args).fetchone()

    def attempt(action):
        if action == "clean":
            db.execute(CLEAN, (90000,))
            return
        if not one("SELECT 1 FROM temporary_plans WHERE plan_id='v4' AND expires_at>?", 86399):
            return False
        if action == "submit":
            db.execute("INSERT INTO proposals VALUES('q4','Four')")
            db.execute("INSERT INTO reviews(version,proposal,number,state) VALUES('v4','q4',1,'open')")
        else:
            db.execute("DELETE FROM plans WHERE plan_id='v4'")
        return True

    for first, last in [("submit", "apply"), ("apply", "submit"),
                        ("submit", "clean"), ("clean", "submit")]:
        db.execute("SAVEPOINT race")
        attempt(first)
        check(not attempt(last), (first, last))
        pinned = one("SELECT asset_hash FROM planned_files JOIN reviews ON version=plan_id WHERE version='v4'")
        check(bool(pinned) == (first == "submit"), (first, last, pinned))
        db.execute("ROLLBACK TO race")
        db.execute("RELEASE race")

    # A returned version v2, an owner draft and a checked plan from that draft.
    db.execute("SAVEPOINT origin")
    db.execute("INSERT INTO drafts VALUES('edit',2,1,'v2','s1','[]',NULL)")
    db.execute("""UPDATE plan_meta SET origin='correction',draft_id='edit',draft_save=1,
                  source_version='v2',source_stamp='s1' WHERE plan_id='v5'""")

    def publish_edit():
        can_use = one("""SELECT r.proposal FROM plan_meta m
                         JOIN drafts d ON d.draft=m.draft_id AND d.save=m.draft_save
                         JOIN reviews r ON r.version=m.source_version
                         JOIN plans p ON p.plan_id=m.plan_id
                         WHERE m.plan_id='v5' AND m.origin='correction'
                           AND d.source_version=r.version AND r.state='returned'
                           AND d.source_stamp=m.source_stamp AND m.source_stamp='s'||r.generation
                           AND d.base=p.base AND p.base=(SELECT max(seq) FROM revisions)""")
        if not can_use:
            return False
        db.execute("UPDATE reviews SET state='superseded',generation=generation+1 WHERE version='v2'")
        db.execute("""INSERT INTO reviews(version,proposal,number,previous,state)
                      VALUES('v5','q2',2,'v2','open')""")
        db.execute("DELETE FROM drafts WHERE draft='edit'")
        return True

    reject = "UPDATE reviews SET state='rejected' WHERE version='v2' AND state='returned'"
    for sql in [reject, "UPDATE reviews SET generation=2 WHERE version='v2'",
                "UPDATE drafts SET save=2", "DELETE FROM drafts WHERE draft='edit'",
                "UPDATE reviews SET state='superseded' WHERE version='v2'"]:
        db.execute("SAVEPOINT interference")
        db.execute(sql)
        check(not publish_edit(), sql)
        db.execute("ROLLBACK TO interference")
        db.execute("RELEASE interference")
    check(publish_edit() and not db.execute(reject).rowcount, "late reject")
    db.execute("ROLLBACK TO origin")
    db.execute("RELEASE origin")
    print("SQL: submit vs apply/cleanup, source and draft guards, late reject OK")


class Model:
    """One serialized writer. Opaque stamps are represented by a counter in this example."""
    def __init__(self):
        self.head = "r1"
        self.rows = {}
        self.log = {}
        self.stamps = 0
        self.publications = 0
        self.comments = []

    def touch(self, row):
        self.stamps += 1
        row["stamp"] = f"s{self.stamps}"

    def add(self, key):
        row = dict(version=key, base=self.head, state="open")
        self.rows[key] = row
        self.touch(row)
        return row

    def run(self, v, body, key, stamp):
        op = body["op"]
        row = self.rows.get(v)
        if op == "show":
            return {**row, "head": self.head}
        fingerprint = (v, body, stamp)
        if key in self.log:
            old, result = self.log[key]
            return result if old == fingerprint else "KEY_CONFLICT"

        if op == "submit":
            if body["plan"] in self.rows:
                return "CLOSED"
            row = self.add(body["plan"])
            result = dict(proposal="q1", version=row["version"], state="open", number=1)
        elif op == "accept" and row["state"] == "published":
            result = dict(version=v, state="published", revision=row["revision"])
        elif row["state"] not in ("open", "returned"):
            return "CLOSED"
        elif row["state"] == "returned" and op in ("accept", "return"):
            return "INVALID_TRANSITION"
        elif not stamp:
            return "STAMP_REQUIRED"
        elif stamp != row["stamp"]:
            return "STAMP_CHANGED"
        elif op == "accept" and row["base"] != self.head:
            return "STALE_BASE"
        elif op == "return" and not (body.get("reason") or body.get("comments")):
            return "REASON_REQUIRED"
        else:
            result = {"version": v}
            self.touch(row)
            if op == "comment":
                self.comments.append((v, body["text"]))
                result["comment"] = f"c{len(self.comments)}"
            elif op == "replace":
                row["state"] = "superseded"
                self.add(body["plan"])
                result = dict(previous=v, proposal="q1", version=body["plan"], number=2, state="open")
            else:
                if op == "accept":
                    self.publications += 1
                    self.head = row["revision"] = result["revision"] = "r2"
                row["state"] = result["state"] = dict(
                    accept="published", reject="rejected", **{"return": "returned"})[op]
        self.log[key] = (fingerprint, result)
        return result


def decode_cli(argv):
    args = list(argv)
    check(args[:2] == ["mnea", "review"] and args.pop() == "--json", argv)
    args = args[2:]

    def pop(flag):
        if flag in args:
            i = args.index(flag)
            args.pop(i)
            return args.pop(i)

    key, stamp = pop("--key"), pop("--if-seen")
    op, v = args.pop(0), args.pop(0)
    if op == "decide":
        op = args.pop(0)
    body = {"op": op}
    if op == "submit":
        body.update(plan=v, title=pop("--title"))
        v = None
    if op == "replace":
        body.update(plan=args.pop(0))
    if op == "comment":
        body.update(text=pop("--text"), target=pop("--target"))
    if "--comment" in args:
        body.update(comments=[pop("--comment")])
    check(not args, args)
    return v, body, key, stamp


def examples():
    steps = json.loads((HERE / "cases.json").read_text(encoding="utf8"))["steps"]
    model = Model()
    for i, case in enumerate(steps, 1):
        cli = decode_cli(case["cli"])
        http = case["http"]
        headers = http["headers"]
        v = cli[0]
        check(http["path"] == "/api/v2/reviews" + ("/" + v if v else ""), i)
        check(http["method"] == ("GET" if cli[1]["op"] == "show" else "POST"), i)
        check(http.get("body", {"op": "show"}) == cli[1], i)
        check(headers.get("Idempotency-Key") == cli[2], i)
        check(headers.get("If-Match") == (f'"{cli[3]}"' if cli[3] else None), i)
        result, expected = model.run(*cli), case["expected"]
        status, exit_code = 200, 0
        if isinstance(result, str):
            check(expected.get("code") == result, (i, result))
            status = {"STAMP_REQUIRED": 428, "STAMP_CHANGED": 412, "REASON_REQUIRED": 422}.get(result, 409)
            exit_code = 5 if status == 422 else 6
        else:
            check(expected["data"].items() <= result.items(), (i, result))
        check((status, exit_code) == (expected["http"], expected["exit"]), i)
    check(model.publications == 1 and len(model.comments) == 1, "retry duplicated result")
    print(f"Protocol: {len(steps)} pairs, lost response and key reuse OK")


def matrix():
    actions = ("comment", "accept", "return", "reject", "replace")
    allowed = {"open": set(actions), "returned": {"comment", "reject", "replace"},
               "published": {"accept"}, "rejected": set(), "superseded": set()}

    def command(op, number):
        return {"op": op, "reason": "fix", "plan": f"p{number}", "text": "note"}

    for state, stale, op in product(allowed, (False, True), actions):
        model = Model()
        row = model.add("p0")
        row.update(state=state, revision="r1")
        if stale:
            model.head = "r3"
            model.touch(row)
        result = model.run("p0", command(op, 1), "a", row["stamp"])
        ok = op in allowed[state] and not (op == "accept" and stale and state == "open")
        check(isinstance(result, dict) == ok, (state, stale, op, result))
        if ok and op == "replace":
            check(model.rows["p1"]["base"] == model.head, "wrong base")
        if state == "published" and op == "accept":
            check(result["revision"] == "r1" and not model.publications, "repeat")

    # Both serialization orders of every pair with the same originally displayed stamp.
    for a, b in product(actions, repeat=2):
        model = Model()
        shown = model.add("p0")["stamp"]
        first = model.run("p0", command(a, 1), "a", shown)
        second = model.run("p0", command(b, 2), "b", shown)
        check(isinstance(first, dict), a)
        if a == b == "accept":
            check(first == second and model.publications == 1, "double publication")
        else:
            check(isinstance(second, str), (a, b, second))
        if a == "comment":
            check(second == "STAMP_CHANGED", "silent refresh")
        if a == "replace":
            check(set(model.rows) == {"p0", "p1"}, "two successors")
    print("Review: 50 state/base/action cases, 25 ordered action pairs OK")


def origins():
    # These are guard tests, not an implementation of the draft editor.
    initial = dict(source="v1", state="returned", stamp="s1", head="r1", save=2)
    plan = deepcopy(initial)

    def permitted(current, op):
        return (op == "publish-edit" and current["state"] == "returned"
                and all(current[k] == plan[k] for k in ("source", "stamp", "head", "save")))

    for field, value in (("source", "v2"), ("state", "rejected"), ("stamp", "s2"),
                         ("head", "r2"), ("save", 3), ("save", None)):
        check(not permitted({**initial, field: value}, "publish-edit"), field)
    check(not permitted(initial, "apply"), "apply bypass")
    for first in ("reject", "publish-edit"):
        row = initial.copy()
        if first == "reject":
            row["state"] = "rejected"
            check(not permitted(row, "publish-edit"), first)
        else:
            check(permitted(row, first), first)
            row.update(state="superseded", source="v2", save=None)
            check(row["state"] not in ("open", "returned"), "reject after publish")
    print("Draft: origin, changed source, deletion, save counter, direct apply and both decision orders OK")


if __name__ == "__main__":
    examples()
    matrix()
    origins()
    with TemporaryDirectory(prefix="mnea-v21-") as name:
        storage(Path(sys.argv[1]).resolve(strict=True), Path(name).resolve())
