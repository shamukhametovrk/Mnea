import json
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from threading import Barrier

from harness import Harness

TITLE = "Перемещение карточек прошедших дней"
STATEMENT = "Система должна позволять перемещать карточки прошедших дней без изменения текста."
REQ = {"op": "create", "type": "REQ",
       "set": {"kind": "functional", "title": TITLE, "statement": STATEMENT}}
QST = {"op": "create", "type": "QST", "set": {"question": "Какая дата?"}}


class Pilot(Harness):
    def setUp(self):
        super().setUp()
        self.cli("init")
        self.base = self.current()

    def test_pilot(self):
        initial = self.data("history")["items"]
        self.assertEqual(len(initial), 1)
        self.assertIsNone(initial[0]["parent"])
        before = datetime.now().timestamp()
        result = self.prepare(REQ, base=self.base)
        after = datetime.now().timestamp()
        self.assertEqual(result["revision"], self.base)
        plan = result["data"]
        deadline = datetime.fromisoformat(plan["expires_at"]).timestamp()
        self.assertTrue(before - 1 <= deadline - 86400 <= after + 1)
        self.assertEqual(plan["assigned"], [{"index": 0, "id": "REQ-001"}])
        self.assertEqual(plan["affected"], {"before": [], "after": []})
        self.assertEqual(plan["review_questions"], [])
        self.assertEqual(self.data("plan", "--show", plan["plan"]), plan)
        preview = self.record("REQ-001", "--plan", plan["plan"])
        self.assertEqual(preview, {"id": "REQ-001", **REQ["set"]})
        self.assertEqual(self.current(), self.base)
        self.assertEqual(self.data("history")["items"], initial)
        self.assertEqual(self.ids("--type", "REQ"), [])
        self.cli("show", "REQ-001", rc=4, issue="NOT_FOUND")
        self.cli("show", "REQ-001", "--at", self.base, "--plan", plan["plan"], rc=2)
        amended = {"given": "Карточка видна.", "when": "Владелец её двигает.",
                   "then": "Текст остаётся прежним."}
        new = self.prepare({**REQ, "set": {**REQ["set"], "acceptance_criteria": [amended]}})["data"]
        self.assertNotEqual(plan["plan"], new["plan"])
        self.assertEqual(new["assigned"], plan["assigned"])
        receipt = self.cli("apply", new["plan"])
        self.assertFalse(receipt["data"]["replayed"])
        self.assertEqual(receipt["data"]["ids"], ["REQ-001"])
        self.assertEqual(receipt["data"]["base"], self.base)
        self.assertNotEqual(receipt["revision"], self.base)
        self.assertEqual(self.current(), receipt["revision"])
        self.assertEqual(self.record("REQ-001"), {**preview, "acceptance_criteria": [amended]})
        self.assertEqual(self.ids("REQ-001")[0], "REQ-001")
        self.assertIn("REQ-001", self.ids("Можно ли двигать карточки за вчера?")[:5])
        self.assertEqual(self.ids("--type", "REQ", "--at", self.base), [])
        diff = self.data("diff", self.base, "current")
        self.assertEqual(diff["changes"], new["changes"])
        self.assertEqual(diff["to"], receipt["revision"])
        self.assertEqual(self.data("diff", "current", "current")["changes"], [])
        self.assertEqual(self.data("check")["links"], 0)
        self.cli("apply", plan["plan"], rc=6, issue="STALE_BASE")
        self.cli("plan", "--show", new["plan"], rc=4, issue="PLAN_NOT_FOUND")
        self.assertTrue(self.data("apply", new["plan"])["replayed"])
        self.assertEqual(len(self.data("history")["items"]), 2)
        self.assertEqual(self.data("history", "REQ-001")["items"][0]["revision"], receipt["revision"])

    def test_all_requirement_kinds_and_rule(self):
        kinds = ["functional", "data", "quality", "interface", "constraint"]
        rule = {"op": "create", "type": "BRL", "as": "date",
                "set": {"title": "Единый часовой пояс", "rule": "Даты определяют по UTC."}}
        batch = [{**REQ, "set": {**REQ["set"], "kind": k, "related_to": ["@date"]}}
                 for k in kinds]
        self.publish(*batch, rule, QST)
        for i, k in enumerate(kinds, start=1):
            with self.subTest(kind=k):
                self.assertEqual(self.ids("--type", "REQ", "--kind", k), [f"REQ-{i:03}"])
        self.assertEqual(self.data("status")["open_questions"], 1)
        self.assertEqual(self.ids("--state", "open"), ["QST-001"])
        incoming = self.data("trace", "BRL-001", "--direction", "in")
        self.assertEqual(len(incoming["edges"]), 5)
        self.assertEqual(incoming["edges"][0]["field"], "/related_to/0")
        self.assertEqual(self.data("check")["links"], 5)
        self.cli("find", "--type", "BRL", "--state", "open", rc=2)
        self.cli("find", "--type", "REQ", "--kind", "person", rc=2)
        self.cli("find", "--limit", "0", rc=2)
        self.cli("trace", "REQ-001", "--depth", "6", rc=2)
        self.cli("trace", "REQ-001", "--mentions", rc=2)
        self.assertEqual(self.ids("--", "--bad-argument"), [])

    def test_strict_yaml_and_json(self):
        valid = f"""v: 1
base: {self.base}
changes:
  - op: create
    type: QST
    set:
      question: Наступило завтра?
"""
        self.cli("plan", "-", stdin=valid)
        obj = json.dumps({"v": 1, "base": self.base, "changes": [QST]}, ensure_ascii=False)
        errors = [valid + valid, valid + "---\n" + valid, valid.replace("v: 1", "v: !!int 1"),
                  valid.replace("set:", "set: &example"), valid.replace("1\n", "1\nv: 1\n"),
                  valid.replace("Наступило завтра?", "*ref"),
                  valid.replace("question:", "question: Что?\n      question:"),
                  obj.replace('"v": 1', '"v": 1, "v": 1'),
                  obj.replace('"question":', '"question": "Что?", "question":'),
                  obj.replace(self.base, "current"), obj + "\n{}"]
        for i, source in enumerate(errors):
            with self.subTest(case=i):
                self.cli("plan", "-", stdin=source, rc=(2, 5))
        self.assertEqual(self.current(), self.base)

    def test_bad_changes(self):
        self.publish(REQ)
        rev = self.current()
        wrong = [{"set": {"title": None}}, {"unset": ["rule"]}, {"unset": ["titel"]},
                 {"set": {"id": "REQ-111"}}, {"set": {"related_to": ["@nothing"]}},
                 {"set": {"statement": "new"}, "unset": ["statement"]},
                 {"set": {"unknown": "x"}}, {"set": {"acceptance_criteria": [{"when": "?"}]}}]
        for patch in wrong:
            with self.subTest(patch=patch):
                self.prepare({"op": "update", "id": "REQ-001", **patch}, base=rev, rc=(2, 5))
        self.prepare({"op": "update", "id": "REQ-001", "set": {"title": TITLE}},
                     base=rev, rc=5, issue="NO_CHANGES")
        self.prepare({"op": "delete", "id": "BRD"}, base=rev, rc=(2, 5))
        self.prepare({"op": "update", "id": "REQ-001", "set": {"title": "Новая"}},
                     {"op": "delete", "id": "REQ-001"}, base=rev, rc=(2, 5))
        self.prepare({**REQ, "as": "a"}, {**QST, "as": "a"}, base=rev, rc=(2, 5))
        self.assertEqual(self.current(), rev)
        self.assertEqual(self.record("REQ-001")["title"], TITLE)

    def test_same_plan_on_different_project(self):
        plan = self.prepare(REQ)["data"]["plan"]
        other = self.root.parent / "Пустая"
        other.mkdir()
        self.cli("init", cwd=other)
        rev = self.cli("status", cwd=other)["revision"]
        self.cli("apply", plan, "--root", other, rc=4, issue="PLAN_NOT_FOUND")
        self.assertEqual(self.cli("status", cwd=other)["revision"], rev)
        self.assertEqual(self.current(), self.base)

    def test_two_writers(self):
        plans = [self.prepare(c, base=self.base)["data"]["plan"] for c in (REQ, QST)]
        start = Barrier(2)

        def apply(plan):
            start.wait(timeout=5)
            return self.cli("apply", plan, rc=(0, 6))

        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(apply, plans))
        self.assertEqual(sum(r["ok"] for r in results), 1, results)
        winner = next(r for r in results if r["ok"])
        loser = next(r for r in results if not r["ok"])
        self.assertIn("STALE_BASE", [i["code"] for i in loser["issues"]])
        self.assertEqual(loser["revision"], winner["revision"])
        self.assertEqual(len(self.data("history")["items"]), 2)
        self.publish(QST)
        replay = self.cli("apply", winner["data"]["plan"])
        self.assertTrue(replay["data"]["replayed"])
        self.assertEqual(replay["revision"], winner["revision"])
        self.assertEqual(len(self.data("history")["items"]), 3)
