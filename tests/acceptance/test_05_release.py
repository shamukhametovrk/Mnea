from contextlib import closing
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import unittest

from harness import SPEC, EXE, HTTP, Harness, json_file, tree
from notes import Notes
from test_04_web import request


class SearchIsolation(Harness):
    def test_no_diary_synonyms_in_bank(self):
        self.cli("init")
        def card(title, statement):
            return {"op": "create", "type": "REQ",
                    "set": {"kind": "functional", "title": title, "statement": statement}}
        self.publish(card("Карточки банка", "Банк может заблокировать кредитную карточку."),
                     card("Выписка по счёту", "Клиент банка получает выписку по счёту."),
                     card("Рабочая область", "Начальник отдела назначает операторов."))
        self.assertIn("REQ-001", self.ids("кредитная карточка"))
        for phrase in ["листок", "листки", "стопка", "холст", "спрятанная заметка",
                       "как достать нижний листок из стопки"]:
            with self.subTest(phrase=phrase):
                self.assertEqual(self.ids(phrase), [])
        self.publish(card("Больничный листок", "Бухгалтер проверяет листки нетрудоспособности."))
        self.assertEqual(self.ids("листок"), ["REQ-004"])
        self.assertEqual(self.ids("карточка"), ["REQ-001"])


@unittest.skipUnless((EXE.parent / "example" / ".docs").is_dir(),
                     "Set MNEA_EXE to the unpacked distribution to test example/")
class UnpackedDistribution(Harness):
    def test_fresh_machine(self):
        package = self.root.parent / "Пакет с примером"
        shutil.copytree(EXE.parent, package)
        binary = package / EXE.name
        project = package / "example"
        env = dict(os.environ, PATH="")
        for name in ("GOPATH", "GOROOT", "NODE_PATH", "JAVA_HOME", "PYTHONPATH"):
            env.pop(name, None)

        def run(folder, command, *args):
            output = subprocess.run([binary, command, "--json", *args], cwd=folder, env=env,
                                    capture_output=True, timeout=15)
            self.assertEqual(output.returncode, 0, output.stdout or output.stderr)
            return self.decoded(command, output.stdout, True)["data"]

        self.assertEqual(Path(run(self.root, "init")["root"]), self.root)
        self.assertEqual(run(self.root, "check")["records"], 1)
        initial = run(project, "check")
        self.assertEqual(initial["records"], 15)
        self.assertEqual(initial["links"], 16)
        layout = run(project, "show", "ART-002")["items"][0]["record"]
        self.assertEqual(layout["kind"], "mockup")
        self.assertIn("ARCH-003", layout["related_to"])
        self.assertEqual(run(project, "show", "ART-002", "--asset")["encoding"], "base64")
        self.assertIn("Личные заметки", run(project, "show", "BRD")["items"][0]["record"]["body"])
        self.assertIn("sequenceDiagram", run(project, "show", "ART-001", "--asset")["content"])
        for folder in (self.root, project):
            with self.view(executable=binary, cwd=folder, env=env) as ready:
                url = ready["data"]["url"]
                with HTTP.open(url, timeout=5) as page:
                    self.assertIn("text/html", page.headers["Content-Type"])
                code, _, body = request(url, "show", "BRD")
                self.assertEqual(code, 200)
                self.assertEqual(json.loads(body)["data"], run(folder, "show", "BRD"))


class Release(Notes):
    def test_executable_on_isolated_path(self):
        binary = self.root.parent / "Утилиты" / EXE.name
        binary.parent.mkdir()
        shutil.copyfile(EXE, binary)
        env = dict(os.environ, PATH=str(binary.parent), MNEA_STOP="before-init")
        fresh = self.root.parent / "С нуля % & #"
        fresh.mkdir()
        for args, folder in [(("init",), fresh), (("show", "BRD"), fresh),
                             (("show", self.copy), self.root), (("check",), self.root)]:
            proc = subprocess.run([binary, *args, "--json"], capture_output=True, timeout=12,
                                  env=env, cwd=folder)
            self.assertEqual(proc.returncode, 0, proc.stderr or proc.stdout)
            self.decoded(args[0], proc.stdout, True)

    def test_search(self):
        with self.view() as ready:
            url = ready["data"]["url"]
            for source in (SPEC / "cli" / "search_queries.json",
                           Path(__file__).with_name("blind_queries.json")):
                for phrase, targets in json_file(source):
                    expected = [self.names[t] for t in targets]
                    with self.subTest(dataset=source.stem, phrase=phrase, expected=expected):
                        cli = self.ids(phrase, "--limit", "5")
                        via_web = json.loads(request(url, "find", phrase, limit=5)[2])
                        self.assertEqual(via_web["revision"], self.base)
                        web = [hit["id"] for hit in via_web["data"]["items"]]
                        self.assertEqual(cli, web)
                        self.assertLessEqual(len(web), 5)
                        self.assertTrue(set(cli).intersection(expected), f"Actual top five: {cli}")

    def test_copy_after_close(self):
        receipt = self.apply_example("answer")
        pending = self.example("reopen")["data"]
        target = self.root.parent / "Другое расположение"
        shutil.copytree(self.root, target)
        status = self.cli("status", cwd=target)
        self.assertEqual(Path(status["data"]["root"]), target)
        self.assertEqual(status["revision"], receipt["revision"])
        for args in [("history",), ("check",), ("find", "перемещение"),
                     ("trace", self.req, "--depth", "2"), ("show", "ART-001", "--asset"),
                     ("show", "SRC-001", "--asset", "--at", self.base),
                     ("plan", "--show", pending["plan"])]:
            self.assertEqual(self.cli(*args), self.cli(*args, cwd=target))
        replay = self.data("apply", receipt["data"]["plan"], cwd=target)
        self.assertTrue(replay["replayed"])
        self.cli("apply", pending["plan"], cwd=target)
        self.assertEqual(self.current(), receipt["revision"])
        self.assertNotEqual(self.current(), self.cli("status", cwd=target)["revision"])

    def test_live_backup(self):
        pending = self.example("attach")["data"]["plan"]
        target = self.root.parent / "Восстановление"
        (target / ".docs").mkdir(parents=True)
        shutil.copyfile(self.agents, target / "AGENTS.md")
        with self.view():
            with closing(sqlite3.connect(self.db.as_uri() + "?mode=ro", uri=True)) as src:
                with closing(sqlite3.connect(target / ".docs" / "project.sqlite")) as dst:
                    src.backup(dst)
        self.assertEqual(self.data("check", cwd=target), self.data("check"))
        self.assertEqual(self.current(), self.cli("status", cwd=target)["revision"])
        expected = self.data("show", "SRC-001", "--plan", pending, "--asset")
        self.asset.unlink()
        self.cli("apply", pending, cwd=target)
        self.assertEqual(self.data("show", "SRC-001", "--asset", cwd=target), expected)
        self.assertNotEqual(self.data("show", "SRC-001", "--asset"), expected)

    @unittest.skipUnless(os.name == "nt" and (EXE.parent / "Backup-Mnea.ps1").exists(),
                         "Requires an unpacked Windows release")
    def test_packaged_backup_script(self):
        pending = self.example("attach")["data"]["plan"]
        target = self.root.parent / "Копия при открытом просмотре"
        shell = shutil.which("pwsh") or shutil.which("powershell")
        cmd = [shell, "-NoProfile", "-NonInteractive", "-File", EXE.parent / "Backup-Mnea.ps1",
               "-Root", self.root, "-Destination", target]
        with self.view():
            first = subprocess.run(cmd, capture_output=True, timeout=45)
            self.assertEqual(first.returncode, 0, first.stderr)
            duplicate = subprocess.run(cmd, capture_output=True, timeout=45)
            self.assertNotEqual(duplicate.returncode, 0)
        for args in [("check",), ("history",), ("show","ART-001","--asset"),
                     ("show","SRC-001","--asset","--plan",pending)]:
            self.assertEqual(self.cli(*args), self.cli(*args,cwd=target))
        self.assertEqual(self.agents.read_bytes(),(target / "AGENTS.md").read_bytes())

    def test_future_version(self):
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("PRAGMA user_version = 2147483647")
            db.commit()
        original = tree(self.root)
        for command in ("status", "init", "check"):
            with self.subTest(command=command):
                self.cli(command, rc=3, issue="VERSION_MISMATCH")
                self.assertEqual(tree(self.root), original)
