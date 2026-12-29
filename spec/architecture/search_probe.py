"""Compare local retrieval on a fixed sample. No agent run and no network.
The small suffix rules are a control experiment, not a full morphological analyser.
"""
import json
import re
from pathlib import Path
from tempfile import TemporaryDirectory

import check

QUERIES = Path(__file__).resolve().parents[1] / "cli" / "search_queries.json"
SKIP = set("с в на из у к и о а по под ли бы от что как или есть его ее за до то если где".split())
ENDINGS = sorted(set("""
    иями ями ами ях ах ям ам иях ию ия ий ие ием ению
    ой ого ему ому его ую юю ая ое ые ых их ым им ый ыми ими
    ать ять ить еть ают яют ит ут ют ет ила или ла ло ли ал
    ов ев ей ем ом ью я ю ы и а е о у ь
""".split()), key=lambda s: (-len(s), s))


def words(text):
    return re.findall(r"[^\W_]+", text.casefold().replace("ё", "е"))


def stem(word):
    if len(word) >= 5 and re.fullmatch("[а-я]+", word):
        for tail in ENDINGS:
            if len(word) - len(tail) >= 3 and word.endswith(tail):
                return word[:-len(tail)]
    return word


def tokens(text):
    return tuple(stem(w) for w in words(text) if w not in SKIP)


def prepare(db):
    db.execute("CREATE VIRTUAL TABLE temp.forms USING fts5(id UNINDEXED,title,body,aliases,asset)")
    for key, *columns in db.execute("SELECT * FROM search"):
        db.execute("INSERT INTO forms VALUES (?,?,?,?,?)",
                   [key] + [" ".join(tokens(v)) for v in columns])
    aliases = {}
    docs = check.snapshot(db, check.tip(db))
    for key, (_, content, _, _) in docs.items():
        if not key.startswith("TERM-"):
            continue
        doc = check.decode(key, content)
        forms = [tokens(t) for t in [doc["title"], *doc.get("aliases", [])]]
        for variant in forms:
            if variant:
                aliases.setdefault(variant, []).append(forms)
    return aliases


def expand(seq, aliases):
    # Longest phrase first. Equal spellings with different meanings remain unexpanded.
    keys = sorted(aliases, key=lambda k: (-len(k), k))
    pos = 0
    while pos < len(seq):
        match = next((k for k in keys if seq[pos:pos+len(k)] == k), None)
        if match is None:
            yield (seq[pos],)
            pos += 1
        else:
            if len(aliases[match]) == 1:
                yield from aliases[match][0]
            else:
                yield match
            pos += len(match)


def find(db, query, aliases, doc_type=None):
    ref = query.strip()
    if db.execute("SELECT 1 FROM indexed_items WHERE id=? AND (? IS NULL OR type=?)",
                  (ref, doc_type, doc_type)).fetchone():
        return [ref]
    phrases = list(dict.fromkeys(expand(tokens(query), aliases)))
    if not phrases:
        return []
    expr = " OR ".join('"'+ " ".join(p) +'"' for p in phrases)
    return [row[0] for row in db.execute("""SELECT id FROM forms WHERE forms MATCH ?
            AND (? IS NULL OR id IN (SELECT id FROM indexed_items WHERE type=?))
            ORDER BY bm25(forms,0,5,1,3,0.5),id LIMIT 5""", (expr, doc_type, doc_type))]


def explore(db, start, depth):
    layers = [set(start)]
    links = db.execute("SELECT source,target FROM edges").fetchall()
    for _ in range(depth):
        neighbors = set()
        for a, b in links:
            if a in layers[-1]:
                neighbors.add(b)
            if b in layers[-1]:
                neighbors.add(a)
        layers.append(neighbors - set.union(*layers))
    return layers


def main():
    queries = json.loads(QUERIES.read_text(encoding="utf-8"))
    with TemporaryDirectory(prefix="mnea-find-") as folder:
        path = Path(folder) / "notes.sqlite"
        check.setup(path)
        with check.closing(check.connect(path)) as db:
            aliases = prepare(db)
            counts = [0, 0, 0]
            for query, expected in queries:
                results = (check.search(db, query, False), check.search(db, query, True),
                           find(db, query, aliases))
                for i, result in enumerate(results):
                    counts[i] += bool(set(result) & set(expected))
                print("+" if set(results[-1]) & set(expected) else "-", query, results[-1])
            print("Hits in top 5, exact / prefix / forms + glossary:", counts, "of", len(queries))
            assert find(db, "REQ-014", aliases) == ["REQ-014"]
            for short in ("C4", "API", "…"):
                assert isinstance(find(db, short, aliases), list)
            assert "TERM-001" in find(db, "рабочей области", aliases)
            assert ("холст",) in list(expand(tokens("рабочей области"), aliases))
            assert tokens("холсте") == tokens("холст")
            assert not explore(db, ["GUIDE-001"], 1)[1]
            # The query and type filter are supplied by the test. IDs come from the response.
            start = find(db, "карточка перекрыта другой", aliases, "UC")
            layers = explore(db, start, 2)
            print("UC then two steps:", [sorted(s) for s in layers])
            assert "REQ-014" in layers[1] and "BRL-003" in layers[2]
            devices = find(db, "удвоится ли содержимое при входе с двух устройств", aliases)
            neighbors = explore(db, devices, 1)
            print("Device question, direct and neighbors:", [sorted(s) for s in neighbors])
            assert "QST-001" in set.union(*neighbors)


if __name__ == "__main__":
    main()
