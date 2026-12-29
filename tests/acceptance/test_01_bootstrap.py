import json
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from urllib.parse import urlsplit

from harness import Harness, HTTP, tree

BEGIN = b"<!-- mnea:begin -->"
END = b"<!-- mnea:end -->"
USER = "# Инструкции владельца\r\nСохранить кириллицу без замены.".encode("utf-8")
NAMES = "BR BRD REQ TERM BRL UC ARCH SRC ART GUIDE QST change record response".split()


def references(schema):
    if isinstance(schema, dict):
        if "$ref" in schema:
            yield schema["$ref"]
        for sub in schema.values():
            yield from references(sub)
    elif isinstance(schema, list):
        for sub in schema:
            yield from references(sub)


class Bootstrap(Harness):
    def test_usage_outside_project(self):
        for args in [("--version",), ("--help",), ("show", "--help")]:
            with self.subTest(args=args):
                result = self.invoke(*args)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertTrue(result.stdout.decode("utf-8").strip())
        self.cli("status", rc=3, issue="NO_PROJECT")
        self.cli("init", "--dry-run", "--dry-run", rc=2)
        self.cli("init", "--unknown", rc=2)
        self.cli("init", "--root", rc=2)
        self.assertFalse(tree(self.root))

    def test_embedded_schemas(self):
        for name in NAMES:
            with self.subTest(name=name):
                data = self.data("schema", name)
                self.assertEqual(data["name"], name)
                obj = data["schema"]
                self.assertTrue(obj)
                self.assertEqual(json.loads(self.invoke("schema", name).stdout), obj)
                for ref in references(obj):
                    self.assertTrue(ref.startswith("#/"), ref)
                    target = obj
                    for segment in ref[2:].split("/"):
                        target = target[segment.replace("~1", "/").replace("~0", "~")]
        self.cli("schema", "req", rc=2)
        self.assertFalse(tree(self.root))

    def test_safe_repeat_init(self):
        self.agents.write_bytes(USER)
        before = tree(self.root)
        dry = self.data("init", "--dry-run")
        self.assertTrue(dry["dry_run"])
        self.assertEqual(tree(self.root), before)
        first = self.data("init")
        self.assertFalse(first["dry_run"])
        self.assertEqual(first["files"], dry["files"])
        self.assertEqual(Path(first["root"]), self.root)
        self.assertTrue(self.db.is_file())
        original = self.agents.read_bytes()
        self.assertEqual(original.count(BEGIN), 1)
        self.assertEqual(original.count(END), 1)
        self.assertTrue(original.startswith(USER))
        self.assertIn(b"mnea status --json", original)
        status = self.cli("status")
        self.assertEqual(status["data"]["instructions"], "ok")
        self.assertEqual(status["data"]["open_questions"], 0)
        self.assertEqual(status["data"]["next_br"], "BR-001")
        again = self.data("init")
        self.assertTrue(all(f["action"] == "unchanged" for f in again["files"]))
        self.assertEqual(status, self.cli("status"))
        self.assertEqual(original, self.agents.read_bytes())
        brd = self.record("BRD")
        self.assertEqual(brd["id"], "BRD")
        self.assertRegex(brd["body"], r"^#\s+\S")
        self.assertNotIn("BR-001", brd["body"])
        self.assertEqual(brd, self.record("BRD", "--at", status["revision"]))
        self.assertFalse((self.root / ".git").exists())

    def test_instructions_repair(self):
        self.cli("init")
        rev = self.current()
        self.agents.write_bytes(USER)
        status = self.cli("status")
        self.assertEqual(status["data"]["instructions"], "missing")
        self.assertTrue(status["issues"])
        self.cli("init")
        original = self.agents.read_bytes()
        self.assertTrue(original.startswith(USER))
        self.assertEqual(rev, self.current())
        for broken in (original.replace(END, b""), original.replace(BEGIN, b""),
                       original.replace(BEGIN, BEGIN + b"\nCHANGED"), original + END):
            with self.subTest(tail=broken[-30:]):
                self.agents.write_bytes(broken)
                self.assertEqual(self.data("status")["instructions"], "modified")
                before = tree(self.root)
                self.cli("init", rc=3, issue="INIT_CONFLICT")
                self.assertEqual(tree(self.root), before)
                self.assertEqual(self.current(), rev)

    def test_setup_warnings(self):
        override = self.root / "AGENTS.override.md"
        override.write_bytes(USER)
        self.assertTrue(self.cli("init", "--dry-run")["issues"])
        self.assertTrue(self.cli("init")["issues"])
        self.assertTrue(self.cli("status")["issues"])
        self.assertEqual(override.read_bytes(), USER)
        override.unlink()
        self.agents.write_bytes(b"Z" * 65536)
        for args in [("init", "--dry-run"), ("init",), ("status",)]:
            with self.subTest(args=args):
                self.assertTrue(self.cli(*args)["issues"])
        self.assertTrue(self.agents.read_bytes().startswith(b"Z" * 65536))

    def test_explicit_nested_root(self):
        self.cli("init")
        parent = self.cli("status")
        child = self.root / "под проект"
        child.mkdir()
        self.assertEqual(parent, self.cli("status", cwd=child))
        self.cli("init", cwd=child, rc=3, issue="INIT_CONFLICT")
        self.cli("status", "--root", child, rc=3, issue="NO_PROJECT")
        self.assertFalse(tree(child))
        self.cli("init", "--root", child)
        self.assertEqual(Path(self.data("status", cwd=child)["root"]), child)
        self.assertEqual(parent, self.cli("status", "--root", self.root, cwd=child))

    def test_unrelated_project_data(self):
        self.db.parent.mkdir()
        self.db.write_bytes(b"not a project")
        before = tree(self.root)
        for flags in [("--dry-run",), ()]:
            self.cli("init", *flags, rc=3, issue="INIT_CONFLICT")
            self.assertEqual(tree(self.root), before)

    def test_concurrent_setup(self):
        self.agents.write_bytes(USER)
        start = Barrier(4)

        def configure(_):
            start.wait(timeout=5)
            result = self.cli("init", rc=(0, 7))
            if not result["ok"]:
                self.assertIn("BUSY", [i["code"] for i in result["issues"]])
            return result["ok"]

        with ThreadPoolExecutor(4) as pool:
            self.assertTrue(any(list(pool.map(configure, range(4)))))
        self.assertTrue(self.agents.read_bytes().startswith(USER))
        self.assertEqual(self.agents.read_bytes().count(BEGIN), 1)
        self.assertEqual(self.data("status")["instructions"], "ok")

    def test_view_is_ready_and_port_is_reserved(self):
        self.cli("init")
        with self.view() as ready:
            self.assertEqual(ready["data"]["ref"], "BRD")
            self.assertEqual(ready["revision"], self.current())
            url = ready["data"]["url"]
            with HTTP.open(url, timeout=4) as res:
                self.assertEqual(res.status, 200)
                self.assertIn("text/html", res.headers["Content-Type"])
                self.assertIn("<html", res.read().decode("utf-8").lower())
            self.cli("view", "--no-open", "--port", str(urlsplit(url).port),
                     rc=7, issue="PORT_IN_USE", timeout=4)
        self.cli("view", "--no-open", "--port", "65536", rc=2, timeout=4)
