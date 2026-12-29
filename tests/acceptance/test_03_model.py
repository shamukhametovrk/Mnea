import base64
import hashlib

from notes import Notes


class Model(Notes):
    def test_all_records_and_trace(self):
        checked = self.data("check")
        self.assertEqual(checked["links"], 14)
        self.assertEqual(checked["records"], 14)
        self.assertCountEqual(self.ids(), ["BRD", *self.names.values()])
        expected = self.expected("trace")["data"]
        incoming = self.data("trace", self.req, "--direction", "in")
        for key in ("edges", "nodes"):
            self.assertCountEqual(incoming[key], expected[key])
        graph = self.data("trace", "UC-001", "--depth", "2")
        depths = {n["id"]: n["depth"] for n in graph["nodes"]}
        self.assertEqual(len(graph["nodes"]), len(depths))
        for address in ["BRL-003", "ART-001", "ARCH-003", "ARCH-004"]:
            self.assertEqual(depths[self.names[address]], 2)
        self.assertEqual(self.ids(self.req)[0], self.req)
        for term in ("API", "C4", "'", "координаты*", "(", "OR"):
            self.cli("find", term)
        self.assertEqual(self.ids("--state", "open"), ["QST-001"])
        self.assertEqual(self.ids("--type", "REQ", "--type", "BRL", "--limit", "1"),
                         [self.names["BRL-003"]])
        requested = ["REQ-021", "ARCH-002", "QST-001", "REQ-014"]
        refs = [self.names[x] for x in requested]
        self.assertEqual([s["record"]["id"] for s in self.data("show", *refs)["items"]], refs)
        missing = self.cli("show", self.req, "REQ-777", "REQ-778", rc=4)
        self.assertTrue(all(any(name in str(i) for i in missing["issues"])
                            for name in ("REQ-777", "REQ-778")))
        self.cli("show", self.req, "--asset", rc=4, issue="NO_ASSET")

    def test_glossary(self):
        for phrase in ["рабочая область", "рабочей области"]:
            self.assertIn("TERM-001", self.ids(phrase)[:5])
        mentions = self.data("trace", "TERM-001", "--mentions")["mentions"]
        self.assertTrue(any(m["id"] == "UC-001" and m["match"].lower() == "холсте"
                            and m["snippet"] and m["field"].startswith("/") for m in mentions))
        self.assertNotIn("TERM-001", self.record("UC-001").get("related_to", []))
        self.cli("trace", "TERM-001", "--mentions", "--depth", "2", rc=2)
        self.publish({"op": "create", "type": "TERM",
                      "set": {"title": "Область", "definition": "Пространство."}},
                     {"op": "update", "id": "BRD", "set": {"body": "# Пример\nРабочая область."}})
        for tid, seen in (("TERM-001", True), ("TERM-002", False)):
            hits = self.data("trace", tid, "--mentions")["mentions"]
            self.assertEqual(any(m["id"] == "BRD" for m in hits), seen)

    def test_cursor_consistency(self):
        old_ids = self.ids("--type", "REQ")
        args = ["--type", "REQ", "--limit", "1"]
        first = self.data("find", *args)
        self.assertEqual([i["id"] for i in first["items"]], old_ids[:1])
        old_history = self.data("history")["items"]
        hist = self.data("history", "--limit", "1")
        self.apply_example("create")
        second = self.cli("find", *args, "--cursor", first["next_cursor"])
        self.assertEqual(second["revision"], self.base)
        self.assertEqual([i["id"] for i in second["data"]["items"]], old_ids[1:])
        self.assertIsNone(second["data"]["next_cursor"])
        self.assertEqual(self.data("history", "--limit", "1", "--cursor",
                                   hist["next_cursor"])["items"], old_history[1:])
        self.cli("find", "--type", "ARCH", "--limit", "1", "--cursor", first["next_cursor"],
                 rc=(2, 6))

    def test_answer_and_reopen(self):
        result = self.example("answer")
        plan = result["data"]
        sample = self.expected("plan")["data"]
        self.assertEqual(result["revision"], self.base)
        self.assertCountEqual(plan["changes"], sample["changes"])
        self.assertEqual(plan["affected"], sample["affected"])
        self.assertEqual(plan["assigned"], [])
        self.assertEqual(plan["review_questions"], [])
        self.assertEqual(self.ids("--state", "open"), ["QST-001"])
        self.assertEqual(self.data("show", "QST-001", "--plan", plan["plan"])["items"][0]["state"],
                         "resolved")
        self.assertEqual(self.data("plan", "--show", plan["plan"]), plan)
        for name in ["apply", "replay"]:
            sample = self.expected(name)["data"]
            receipt = self.data("apply", plan["plan"])
            self.assertEqual(receipt["base"], self.base)
            self.assertEqual(receipt["plan"], plan["plan"])
            self.assertCountEqual(receipt["ids"], sample["ids"])
            self.assertEqual(receipt["replayed"], sample["replayed"])
        self.assertEqual(self.data("status")["open_questions"], 0)
        self.assertEqual(self.ids("--state", "resolved"), ["QST-001"])
        self.assertEqual(self.data("check")["links"], 15)
        self.assertEqual(len(self.data("history")["items"]), 3)
        edges = self.data("trace", "QST-001", "--direction", "out")["edges"]
        self.assertCountEqual([e["field"] for e in edges], ["/resolved_by", "/related_to/0"])
        typo = self.prepare({"op": "update", "id": self.copy, "set": {"title": "Копирование"}})
        self.assertEqual(typo["data"]["review_questions"], ["QST-001"])
        old = self.record("QST-001")
        action = self.example("reopen")["data"]
        self.assertEqual(action["review_questions"], ["QST-001"])
        self.cli("apply", action["plan"])
        old.pop("resolved_by")
        self.assertEqual(self.record("QST-001"), old)
        self.assertEqual(self.ids("--state", "open"), ["QST-001"])

    def test_withdraw_or_resolve(self):
        change = {"op": "update", "id": "QST-001"}
        for fields in ({"resolved_by": self.req, "withdrawn_by": self.copy},
                       {"withdrawn_by": "QST-001"}, {"state": "resolved"}):
            with self.subTest(fields=fields):
                self.prepare({**change, "set": fields}, rc=(2, 5))
        self.publish({**change, "set": {"withdrawn_by": self.copy}})
        self.assertEqual(self.ids("--state", "withdrawn"), ["QST-001"])
        self.publish({**change, "unset": ["withdrawn_by"]})
        self.assertEqual(self.ids("--state", "open"), ["QST-001"])

    def test_remove_dual_qst_target(self):
        self.apply_example("answer")
        delete = {"op": "delete", "id": self.copy}
        update = {"op": "update", "id": "QST-001", "unset": ["resolved_by"]}
        error = self.prepare(delete, update, rc=5, issue="BROKEN_REF")
        self.assertTrue(any(i.get("id") == "QST-001" for i in error["issues"]))
        valid = self.prepare(delete, {**update, "unset": ["resolved_by", "related_to"]})["data"]
        self.assertEqual(valid["review_questions"], ["QST-001"])
        self.cli("apply", valid["plan"])
        self.assertEqual(self.ids("--state", "open"), ["QST-001"])

    def test_delete_restore(self):
        old = self.record(self.req)
        failure = self.example("broken", rc=5)
        self.assertEqual(failure["revision"], self.base)
        def summary(errors):
            return [(i["code"], i["id"], i["field"], i["target"]) for i in errors]
        self.assertCountEqual(summary(failure["issues"]), summary(self.expected("broken")["issues"]))
        self.assertEqual(self.current(), self.base)
        plan = self.example("delete")["data"]
        self.assertCountEqual([i["id"] for i in plan["changes"]],
                              [self.req, "ART-001", "ARCH-003", "ARCH-004"])
        deleted = self.cli("apply", plan["plan"])["revision"]
        self.assertNotIn(self.req, self.ids("--type", "REQ"))
        self.cli("show", self.req, rc=4, issue="NOT_FOUND")
        self.assertEqual(self.data("history", self.req)["items"][0]["revision"], deleted)
        self.assertEqual(self.record(self.req, "--at", self.base), old)
        self.assertEqual(self.record("ART-001")["related_to"], ["ARCH-003", "ARCH-004"])
        self.assertEqual(self.data("check", "--at", self.base)["links"], 14)
        self.assertEqual(self.data("check")["links"], 9)
        self.apply_example("restore")
        self.assertEqual(self.record(self.req), old)
        self.assertEqual(self.data("check")["links"], 12)
        edges = self.data("trace", self.req, "--direction", "in")["edges"]
        self.assertEqual([e["source"] for e in edges], ["ART-001"])
        self.assertEqual(len(self.data("history", self.req)["items"]), 3)
        self.assertEqual(self.data("diff", self.base, "current", self.req)["changes"], [])
        self.assertEqual(len(self.data("diff", self.base, deleted, self.req)["changes"]), 1)

    def test_created_ids(self):
        initial = self.example("create")["data"]
        self.assertEqual(initial["assigned"], [{"id": "REQ-003", "as": "hint", "index": 0},
                                              {"id": "TERM-002", "as": "stack", "index": 1}])
        self.cli("apply", initial["plan"])
        self.assertEqual(self.record("REQ-003")["related_to"], ["UC-001", "TERM-002"])
        self.publish({"op": "delete", "id": "REQ-003"})
        next_req = self.prepare({"op": "create", "type": "REQ", "set": {
            "kind": "data", "statement": "Тест", "title": "@stack"}})["data"]
        self.assertEqual(next_req["assigned"][0]["id"], "REQ-004")
        self.assertEqual(self.record("REQ-004", "--plan", next_req["plan"])["title"], "@stack")

    def test_question(self):
        self.assertEqual(self.apply_example("question")["data"]["ids"], ["QST-002"])
        self.assertCountEqual(self.ids("--state", "open"), ["QST-001", "QST-002"])

    def test_brd_and_guide(self):
        self.apply_example("documents")
        self.assertEqual(self.record("BR-001")["title"], "Чтение прошлых записей")
        self.assertIn("Перетащите", self.record("GUIDE-002")["body"])
        self.assertEqual(self.data("status")["next_br"], "BR-002")
        brd = self.record("BRD")["body"]
        self.prepare({"op": "update", "id": "BRD", "set": {"body": "# Пусто"}}, rc=5,
                     issue="BROKEN_REF")
        self.prepare({"op": "update", "id": "BRD", "set": {"body": brd + "\n" + brd}}, rc=5)
        changed = brd + "\n~~~\n### BR-002. Пример\n~~~\n\n## Далее\nКонец.\n"
        self.publish({"op": "update", "id": "BRD", "set": {"body": changed}})
        self.assertNotIn("Конец.", self.record("BR-001")["body"])
        self.assertEqual(self.data("status")["next_br"], "BR-002")
        self.cli("show", "BR-002", rc=4)
        self.assertEqual(self.data("trace", "BR-001")["edges"][0]["source"], "GUIDE-002")
        self.assertIn("BR-001", self.ids("прошлых записей", "--type", "BR"))
        self.assertTrue(self.data("history", "BR-001")["items"])
        self.assertEqual(self.data("diff", self.base, "current", "BR-001")["changes"][0]["id"],
                         "BR-001")

    def test_asset_pinning(self):
        old = self.data("show", "SRC-001", "--asset")
        action = self.example("attach")["data"]
        self.assertEqual(action["changes"][0]["fields"], [])
        new = self.asset.read_bytes()
        self.asset.write_bytes(b"NOT THE APPROVED FILE")
        preview = self.data("show", "SRC-001", "--asset", "--plan", action["plan"])
        self.assertEqual(preview["encoding"], "utf8")
        self.assertEqual(preview["content"].encode("utf8"), new)
        self.assertEqual(self.data("show", "SRC-001", "--asset"), old)
        self.cli("apply", action["plan"])
        self.assertEqual(self.data("show", "SRC-001", "--asset"), preview)
        self.assertEqual(self.data("show", "SRC-001", "--asset", "--at", self.base), old)
        metadata = self.data("show", "SRC-001")["items"][0]["asset"]
        self.assertEqual(metadata["sha256"], hashlib.sha256(new).hexdigest())
        self.assertEqual(metadata["bytes"], len(new))
        self.assertEqual(self.data("diff", self.base, "current", "SRC-001")["changes"],
                         action["changes"])

    def test_mockup_versions(self):
        original = b"\xff\x00layout-one"
        file = self.root / "screen.fig"
        file.write_bytes(original)
        layout = {"kind": "mockup", "file": file.name, "title": "Макет перемещения",
                  "related_to": [self.req, self.names["ARCH-003"]]}
        attach = {"op": "create", "type": "ART", "attach": file.name}
        for kind in ("sequence", "openapi"):
            self.prepare({**attach, "set": {**layout, "kind": kind}}, rc=5, issue="INVALID_ASSET")
        first = self.publish({**attach, "set": layout})["revision"]
        self.assertIn("ART-002", self.ids("Макет"))
        replacement = original.replace(b"one", b"two")
        file.write_bytes(replacement)
        change = self.prepare({"op": "update", "id": "ART-002", "attach": file.name})["data"]
        delta = change["changes"][0]["asset"]
        self.assertEqual(delta["before"]["bytes"], delta["after"]["bytes"])
        self.assertNotEqual(delta["before"]["sha256"], delta["after"]["sha256"])
        file.unlink()
        second = self.cli("apply", change["plan"])["revision"]
        self.publish({"op": "delete", "id": "ART-002"})
        self.assertNotIn("ART-002", self.ids("Макет"))
        for rev, expected in [(first, original), (second, replacement)]:
            stored = self.data("show", "ART-002", "--asset", "--at", rev)
            self.assertEqual(base64.b64decode(stored["content"]), expected)

    def test_assets_and_paths(self):
        binary = bytes(range(256))
        (self.root / "raw.bin").write_bytes(binary)
        source = {"op": "create", "type": "SRC", "attach": "raw.bin"}
        for path in ("../outside.bin", "materials/regulation.md", "/absolute.bin", "C:/a.bin"):
            with self.subTest(path=path):
                self.prepare({**source, "set": {"title": "test", "file": path}}, rc=5)
        self.publish({**source, "set": {"title": "test", "file": "raw.bin"}})
        result = self.data("show", "SRC-002", "--asset")
        self.assertEqual(result["encoding"], "base64")
        self.assertEqual(base64.b64decode(result["content"]), binary)
        self.publish({"op": "update", "id": "SRC-002", "set": {"file": "renamed.bin"}})
        self.assertEqual(self.data("show", "SRC-002", "--asset"), result)
        self.publish({"op": "update", "id": "SRC-002", "unset": ["file"],
                      "set": {"url": "https://example.invalid/report.html"}})
        self.cli("show", "SRC-002", "--asset", rc=4, issue="NO_ASSET")
        self.assertEqual(self.record("SRC-002")["url"], "https://example.invalid/report.html")

    def test_asset_cannot_replace_card(self):
        (self.root / "import.txt").write_bytes(b"source text")
        for file in ("SRC-001.yaml", "SRC-002.yaml", "SRC-001.yaml/nested.txt",
                     "src-001.yaml", "materials/REGULATION.md"):
            with self.subTest(file=file):
                self.prepare({"op": "create", "type": "SRC", "attach": "import.txt",
                              "set": {"title": "Материал", "file": file}},
                             base=self.base, rc=5, issue="INVALID_ASSET")
        self.assertEqual(self.current(), self.base)
        # ART-001 and SRC-002 have different parent directories in the logical tree.
        artifact = self.data("show", "ART-001", "--asset")
        self.publish({"op": "create", "type": "SRC", "attach": "import.txt",
                      "set": {"title": "Материал", "file": "save-card.mmd"}})
        self.assertEqual(self.data("show", "ART-001", "--asset"), artifact)
        self.assertEqual(self.data("show", "SRC-002", "--asset")["content"], "source text")

    def test_invalid_arch_and_use_case(self):
        for address, fields in [
                ("ARCH-003", {"system": "ARCH-002"}), ("ARCH-001", {"technology": "X"}),
                ("ARCH-003", {"interactions": [{"target": "ARCH-690", "label": "missing"}]}),
                ("UC-001", {"main_flow": [{"id": "S1", "action": "A"}, {"id": "S1", "action": "B"}]}),
                ("UC-001", {"main_flow": [{"id": "S2", "action": "Нет S1"}]})]:
            with self.subTest(address=address, fields=fields):
                self.prepare({"op": "update", "id": address, "set": fields}, rc=5)
        self.assertEqual(self.current(), self.base)
