"""Сравнение работы с FTS5 и графом при изменении 1 из 1000 учебных требований.
Синтетическая нагрузка, без оценки скорости будущей Go-реализации.
"""
from statistics import median
from time import perf_counter
from check import (closing, sqlite3, decode, encode, edges, texts, initial, search)


def timed(call):
    start = perf_counter()
    result = call()
    return (perf_counter() - start) * 1000, result


def sample(count=1000):
    doc = decode("REQ-014", dict(initial())["REQ-014"][1])
    records = []
    for n in range(1, count + 1):
        name = f"REQ-{n:03d}"
        records.append((n, name, encode({**doc, "id": name, "title": doc["title"] + f" {n}"})))
    return records


def fill(db, records):
    for n, key, content in records:
        d = decode(key, content)
        db.execute("INSERT INTO search(rowid,id,title,body) VALUES (?,?,?,?)",
                   (n, key, d["title"], " ".join(texts(d))))
        db.executemany("INSERT INTO edges VALUES (?,?,?)", [(key, f, target) for f, target in edges(d)])


def run():
    records = sample()
    with closing(sqlite3.connect(":memory:")) as db:
        db.executescript("""CREATE VIRTUAL TABLE search USING fts5(
          id UNINDEXED,title,body,aliases,attachment,tokenize='unicode61');
          CREATE TABLE edges(source TEXT,field TEXT,target TEXT,PRIMARY KEY(source,field));
          CREATE INDEX incoming ON edges(target,source);""")
        elapsed, _ = timed(lambda: fill(db, records))
        db.commit()
        def incremental():
            n, key, raw = records[13]
            db.execute("DELETE FROM search WHERE rowid=?", (n,))
            db.execute("DELETE FROM edges WHERE source=?", (key,))
            fill(db, [(n, key, raw.replace(b" 14\n",b" 14x\n"))])
            db.commit()
        times = [timed(incremental)[0] for _ in range(15)]
        read = [timed(lambda: search(db, "перекрытые карточки", True))[0] for _ in range(15)]
        assert db.execute("SELECT count(*) FROM search").fetchone()[0] == len(records)
        assert db.execute("SELECT count(*) FROM edges").fetchone()[0] == len(records)*2
        print(f"{len(records)} YAML inputs, memory DB. First build {elapsed:.1f} ms.")
        print(f"Median of 15 runs: one reindex {median(times):.2f} ms, find {median(read):.2f} ms.")


if __name__=="__main__":
    run()
