"""Изолированные опыты с моделью хранения. Python 3.11+, SQLite с FTS5, PyYAML.
Работают только с временными базами. Это проверка архитектуры, не реализация CLI.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier
import hashlib
import json
import os
import re
import sqlite3
import subprocess
import sys
import time

import yaml


HERE = Path(__file__).resolve().parent
SAMPLES = HERE.parent / "examples"
PLANS = HERE.parent / "cli" / "examples"
SCHEMA = (HERE / "schema.sql").read_text(encoding="utf-8")


def connect(path):
    db = sqlite3.connect(path, isolation_level=None, timeout=5)
    db.execute("PRAGMA foreign_keys=ON")
    db.execute("PRAGMA synchronous=FULL")
    return db


def digest(b):
    return hashlib.sha256(b).hexdigest()


def encode(doc):
    return yaml.safe_dump(doc, allow_unicode=True, sort_keys=False).encode()


def decode(name, content):
    if name == "BRD":
        return {"id": name, "body": content.decode()}
    if name.startswith("GUIDE-"):
        _, header, body = content.decode().split("---\n", 2)
        return {**yaml.safe_load(header), "body": body}
    return yaml.safe_load(content)


def initial():
    yield "BRD", ("BRD.md", "# Личные заметки\n".encode(), None, None)
    for f in sorted([*SAMPLES.rglob("*.yaml"), *SAMPLES.glob("GUIDE-*.md")]):
        body = f.read_text(encoding="utf-8").encode()
        data = decode(f.stem, body)
        asset = f.parent / data["file"] if "file" in data else None
        yield f.stem, (f.relative_to(SAMPLES).as_posix(), body,
                       asset.relative_to(SAMPLES).as_posix() if asset else None,
                       asset.read_bytes() if asset else None)


def install(db, key, seq, files):
    doc_path, data, asset_path, asset = files
    db.execute("INSERT OR IGNORE INTO identities VALUES (?,?)", (key, seq))
    for content in (data, asset):
        if content is not None:
            db.execute("INSERT OR IGNORE INTO blobs VALUES (?,?)", (digest(content), content))
    db.execute("INSERT INTO versions VALUES (?,?,NULL,?,?,?,?)",
               (key, seq, doc_path, digest(data), asset_path,
                digest(asset) if asset is not None else None))


def tip(db):
    return db.execute("SELECT max(seq) FROM revisions").fetchone()[0]


def snapshot(db, seq):
    rows = db.execute("""SELECT v.id,doc_path,d.content,asset_path,a.content
        FROM versions v JOIN blobs d ON d.hash=v.doc_hash LEFT JOIN blobs a ON a.hash=v.asset_hash
        WHERE since<=? AND (until IS NULL OR until>?) ORDER BY v.id""", (seq, seq))
    return {row[0]: row[1:] for row in rows}


def texts(x):
    if isinstance(x, str):
        yield x
    elif isinstance(x, list):
        for item in x:
            yield from texts(item)
    elif isinstance(x, dict):
        for key, value in x.items():
            if key not in {"id", "title", "aliases", "related_to", "file", "url"}:
                yield from texts(value)


def edges(doc):
    for i, target in enumerate(doc.get("related_to", [])):
        yield "/related_to/" + str(i), target
    for i, step in enumerate(doc.get("interactions", [])):
        yield f"/interactions/{i}/target", step["target"]
    for field in ("resolved_by", "withdrawn_by", "system"):
        if field in doc:
            yield "/" + field, doc[field]


def rebuild(db, seq):
    state = snapshot(db, seq)
    db.execute("DELETE FROM edges")
    db.execute("DELETE FROM indexed_items")
    db.execute("DELETE FROM search")
    missing = []
    for key, (_, content, _, asset) in state.items():
        doc = decode(key, content)
        kind = key.split("-")[0]
        qst = None
        if kind == "QST":
            qst = "resolved" if "resolved_by" in doc else "withdrawn" if "withdrawn_by" in doc else "open"
        slot = db.execute("INSERT INTO indexed_items(id,owner,type,kind,state) VALUES (?,?,?,?,?)",
                          (key, key, kind, doc.get("kind"), qst)).lastrowid
        for field, target in edges(doc):
            if target not in state:
                missing.append((key, field, target))
            db.execute("INSERT INTO edges VALUES (?,?,?)", (key, field, target))
        db.execute("INSERT INTO search(rowid,id,title,body,aliases,attachment) VALUES (?,?,?,?,?,?)",
                   (slot, key, doc.get("title", ""), " ".join(texts(doc)), " ".join(doc.get("aliases", [])),
                    (asset or b"").decode("utf-8", errors="replace")))
    if missing:
        raise ValueError(missing)
    db.execute("INSERT OR REPLACE INTO index_state VALUES (1,?,1)", (seq,))


def setup(path):
    with closing(connect(path)) as db:
        db.executescript(SCHEMA)
        db.execute("BEGIN IMMEDIATE")
        db.execute("INSERT INTO project VALUES (1,'sample','ready','demo',NULL,NULL)")
        data = dict(initial())
        db.execute("INSERT INTO revisions VALUES (1,'r1',NULL,NULL,datetime('now'),?)",
                   (json.dumps(list(data)),))
        for key, files in data.items():
            install(db, key, 1, files)
        rebuild(db, 1)
        db.commit()


def cleanup(db, now):
    db.execute("DELETE FROM plans WHERE expires_at<=?", (now,))


def plan_status(db, name, now):
    row = db.execute("SELECT base,expires_at FROM plans WHERE plan_id=?", (name,)).fetchone()
    if not row:
        return "missing", None
    return ("active" if now < row[1] else "expired"), row[0]


def stage(path, name, source, stop=None, *, now=None):
    # Для опытов берём только операции над существующими карточками и их восстановление.
    req = yaml.safe_load((PLANS / (source + ".yaml")).read_text(encoding="utf-8"))
    with closing(connect(path)) as db:
        db.execute("BEGIN IMMEDIATE")
        base = tip(db)
        state = snapshot(db, base)
        now = int(time.time()) if now is None else now
        cleanup(db, now)
        db.execute("INSERT INTO plans VALUES (?,?,?,1,'{}')",
                   (name, base, now+86400 if stop is None else stop))
        for op in req["changes"]:
            key = op["id"]
            if op["op"] == "delete":
                files = (None, None, None, None)
            elif op["op"] == "restore":
                files = snapshot(db, 1)[key]
            else:
                name_in_db, data, asset_path, asset = state[key]
                doc = decode(key, data)
                doc.update(op.get("set", {}))
                for k in op.get("unset", []):
                    doc.pop(k)
                if "attach" in op:
                    asset = (PLANS / op["attach"]).read_bytes()
                files = (name_in_db, encode(doc) if "attach" not in op else data, asset_path, asset)
            db.execute("INSERT INTO planned_files VALUES (?,?,?,?,?,?,?)",
                       (name, key, op["op"], *files))
        db.commit()


def publish(path, name, crash="", gate=None, *, now=None):
    with closing(connect(path)) as db:
        # Малый кеш увеличивает вероятность записи страниц до COMMIT.
        db.execute("PRAGMA cache_size=4")
        if gate:
            gate.wait(timeout=10)
        db.execute("BEGIN IMMEDIATE")
        saved = db.execute("SELECT seq FROM revisions WHERE plan_id=?", (name,)).fetchone()
        if saved:
            return "replay", saved[0]
        now = int(time.time()) if now is None else now
        status, base = plan_status(db, name, now)
        if status != "active":
            return status, tip(db)
        if base != tip(db):
            return "stale", tip(db)
        seq = base + 1
        items = db.execute("""SELECT id,op,doc_path,doc,asset_path,asset FROM planned_files
                              WHERE plan_id=? ORDER BY id""", (name,)).fetchall()
        db.execute("INSERT INTO revisions VALUES (?,?,?,?,datetime('now'),?)",
                   (seq, f"r{seq}", base, name, json.dumps([it[0] for it in items])))
        for key, op, *_ in items:
            if op != "restore":
                assert db.execute("UPDATE versions SET until=? WHERE until IS NULL AND id=?",
                                  (seq, key)).rowcount == 1
        for key, op, *files in items:
            if op != "delete":
                install(db, key, seq, files)
        rebuild(db, seq)
        db.execute("DELETE FROM plans WHERE plan_id=?", (name,))
        cleanup(db, now)
        if crash == "before":
            os._exit(81)
        db.commit()
        if crash == "after":
            os._exit(82)
        return "applied", seq


def verify(path, seq):
    with closing(connect(path)) as db:
        assert tip(db) == seq
        assert db.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
        assert db.execute("SELECT seq FROM index_state").fetchone()[0] == seq
        assert all(digest(b) == h for h, b in db.execute("SELECT hash,content FROM blobs"))
        state = snapshot(db, seq)
        expected = {(k, f, t) for k, v in state.items() for f, t in edges(decode(k, v[1]))}
        assert expected == set(db.execute("SELECT * FROM edges"))
        assert {r[0] for r in db.execute("SELECT id FROM search")} == set(state)
        assert db.execute("""SELECT count(*) FROM search JOIN indexed_items i ON i.slot=search.rowid
                             WHERE i.id=search.id""").fetchone()[0] == len(state)
        return state

def search(db, query, prefix):
    # Минимальная эвристика для сравнения на учебном наборе, без словаря запросов.
    ref = query.strip()
    if re.fullmatch(r"BRD|[A-Z]+-[0-9]+", ref):
        if db.execute("SELECT 1 FROM search WHERE id=?", (ref,)).fetchone():
            return [ref]
    words = re.findall(r"[^\W_]+", query.lower())
    terms = [f'"{w[:-2]}"*' if prefix and len(w) >= 6 else f'"{w}"'
             for w in words if len(w) >= 4 or re.fullmatch(r"[a-z][a-z0-9]*", w)]
    if not terms:
        return []
    return [i[0] for i in db.execute("""SELECT id FROM search WHERE search MATCH ?
            ORDER BY bm25(search,0,5,1,3,0.5),id LIMIT 5""", (" OR ".join(terms),))]


def verify_expiry(folder):
    start = 1_800_000_000
    end = start + 86400
    for trigger in ("stage", "publish"):
        path = folder / (trigger + "-expiry.db")
        setup(path)
        original = verify(path, 1)
        stage(path, "draft", "attach", now=start)
        stage(path, "live", "answer", now=start+10)
        with closing(connect(path)) as db:
            assert plan_status(db, "draft", end-1) == ("active", 1)
            assert plan_status(db, "draft", end) == ("expired", 1)
            assert db.execute("SELECT expires_at FROM plans WHERE plan_id='draft'").fetchone() == (end,)
            archived = folder / (trigger + "-copy.db")
            with closing(sqlite3.connect(archived)) as copy:
                db.backup(copy)
        assert publish(path, "draft", now=end) == ("expired", 1)
        assert verify(path, 1) == original
        if trigger == "stage":
            stage(path, "next", "answer", now=end)
            assert verify(path, 1) == original
            with closing(connect(path)) as db:
                assert plan_status(db, "live", end) == ("active", 1)
        else:
            assert publish(path, "live", now=end) == ("applied", 2)
            assert publish(path, "live", now=end+86400) == ("replay", 2)
            verify(path, 2)
        with closing(connect(path)) as db, closing(connect(archived)) as copy:
            assert plan_status(db, "draft", end) == ("missing", None)
            sql = "SELECT asset FROM planned_files WHERE plan_id='draft'"
            assert db.execute(sql).fetchone() is None
            assert copy.execute(sql).fetchone() == ((PLANS/"regulation-v2.md").read_bytes(),)
        assert publish(path, "draft", now=end+86401)[0] == "missing"
    print("24 h expiry, cleanup on stage and publish, backup and receipt replay OK")


def run(folder):
    verify_expiry(folder)
    dbfile = folder/"notes.db"
    setup(dbfile)
    first = verify(dbfile, 1)
    assert len(first) == 14
    with closing(connect(dbfile)) as db:
        assert db.execute("SELECT count(*) FROM edges").fetchone()[0] == 14
        for phrase in ("перекрытые карточки", "как увидеть запись под другой за вчера",
                       "рабочая область", "холсте", "координаты карточки", "координата",
                       "спрятанная заметка", "карточка перекрыта другой"):
            print(phrase, "=> exact:", search(db, phrase, False), "prefix:", search(db, phrase, True))
        assert search(db, "рабочая область", False)[0] == "TERM-001"
        for phrase in ("перекрытые карточки", "как увидеть запись под другой за вчера"):
            assert set(search(db, phrase, True)) & {"UC-001", "GUIDE-001"}
    stage(dbfile, "x", "broken")
    try:
        publish(dbfile, "x")
        raise AssertionError("dangling references accepted")
    except ValueError as err:
        assert sorted(i[0] for i in err.args[0]) == ["ARCH-003", "ARCH-004", "ART-001"]
    assert verify(dbfile, 1) == first
    stage(dbfile, "expired", "answer", 0)
    assert publish(dbfile, "expired") == ("expired", 1)
    stage(dbfile, "d", "delete")
    assert publish(dbfile, "d") == ("applied", 2)
    assert "REQ-014" not in verify(dbfile, 2)
    stage(dbfile, "r", "restore")
    assert publish(dbfile, "r") == ("applied", 3)
    assert verify(dbfile, 3)["REQ-014"] == first["REQ-014"]
    with closing(connect(dbfile)) as db:
        assert db.execute("SELECT source FROM edges WHERE target='REQ-014'").fetchall() == [("ART-001",)]
        assert snapshot(db, 1) == first
        assert "REQ-014" not in snapshot(db, 2)
    assert publish(dbfile, "d") == ("replay", 2)
    stage(dbfile, "a", "attach")
    assert publish(dbfile, "a") == ("applied", 4)
    new = verify(dbfile, 4)
    assert new["SRC-001"][1] == first["SRC-001"][1]
    assert new["SRC-001"][3] == (PLANS/"regulation-v2.md").read_bytes()
    assert new["SRC-001"][3] != first["SRC-001"][3]
    with closing(connect(dbfile)) as db:
        assert snapshot(db, 1) == first
        print("History and assets OK. Live records:", len(new),
              "versions:", db.execute("SELECT count(*) FROM versions").fetchone()[0],
              "unique contents:", db.execute("SELECT count(*) FROM blobs").fetchone()[0])
    for moment, code, seq in [("before", 81, 1), ("after", 82, 2)]:
        path = folder/(moment + ".db")
        setup(path)
        stage(path, "answer", "answer")
        p = subprocess.run([sys.executable, "-B", str(Path(__file__).resolve()), "--crash", str(path), moment],
                           timeout=30, check=False)
        assert p.returncode == code, p.returncode
        result = verify(path, seq)
        assert ("resolved_by" in decode("QST-001", result["QST-001"][1])) == (seq == 2)
        assert (result["REQ-021"] != first["REQ-021"]) == (seq == 2)
        assert publish(path, "answer") == ("applied" if seq == 1 else "replay", 2)
        verify(path, 2)
        print("Forced exit", moment, "commit => r"+str(seq), "retry => r2")
    with ThreadPoolExecutor(max_workers=2) as pool:
        for i in range(10):
            path = folder/f"race{i}.db"
            setup(path)
            stage(path, "a", "answer")
            stage(path, "b", "delete")
            assert first == verify(path, 1)
            gate = Barrier(2)
            jobs = [pool.submit(publish, path, k, "", gate) for k in ("a", "b")]
            assert sorted(j.result() for j in jobs) == [("applied", 2), ("stale", 2)]
            verify(path, 2)
    print("10 races: one winner, one stale plan each")
    print("OK. SQLite", sqlite3.sqlite_version)


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run without -O")
    if len(sys.argv) == 4 and sys.argv[1] == "--crash":
        publish(Path(sys.argv[2]), "answer", sys.argv[3])
    else:
        with TemporaryDirectory(prefix="docs-storage-") as folder:
            run(Path(folder))
