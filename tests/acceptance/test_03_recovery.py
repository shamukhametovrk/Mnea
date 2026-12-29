"""Use a separate fault-injection binary; retry each interrupted operation with mnea."""
from datetime import datetime
import json
import os
from pathlib import Path
import subprocess
import time
from urllib.request import urlopen
import unittest

from harness import Harness, EXE
from test_02_pilot import REQ

FAULT = Path(os.environ.get("MNEA_FAULT_EXE", EXE.with_name("fault" + EXE.suffix))).resolve()
T = 2_000_000_000


@unittest.skipUnless(FAULT.is_file(), "Build fault.exe with -tags faulttest")
class Recovery(Harness):
    def test_review_lifecycle(self):
        self.cli("init")
        plan = self.prepare(REQ)["data"]["plan"]
        stale = self.prepare(REQ)["data"]["plan"]

        def start():
            proc = subprocess.run([FAULT, "view", "--plan", plan, "--background", "--no-open", "--json"],
                                  cwd=self.root, env=dict(os.environ, MNEA_IDLE_SECONDS="2"),
                                  timeout=20, capture_output=True)
            return self.decoded("view", proc.stdout, True)["data"]["url"]

        url = start()
        self.assertEqual(start(), url)
        with urlopen(url, timeout=2) as result:
            self.assertEqual(result.status, 200)
        self.cli("apply", plan)
        self.cli("view", "--plan", plan, "--background", "--no-open", rc=4, issue="PLAN_NOT_FOUND")
        self.cli("view", "--plan", stale, "--background", "--no-open", rc=6, issue="STALE_BASE")
        time.sleep(2.6)
        with self.assertRaises(OSError):
            urlopen(url, timeout=2)

    def fault(self, command, *args, point=None, now=None, cwd=None, stdin=None, rc=0, issue=None):
        env = os.environ.copy()
        if point:
            env["MNEA_STOP"] = point
        if now is not None:
            env["MNEA_NOW"] = str(now)
        source = b"" if stdin is None else json.dumps(stdin, ensure_ascii=False).encode("utf8")
        proc = subprocess.run([FAULT, command, "--json", *args], env=env, cwd=cwd or self.root,
                              timeout=15, capture_output=True, input=source)
        self.assertEqual(proc.returncode, 88 if point else rc, (proc.stdout[:400], proc.stderr))
        if point:
            return
        result = self.decoded(command, proc.stdout, rc == 0)
        if issue:
            self.assertIn(issue, [x["code"] for x in result["issues"]])
        return result["data"]

    def test_interrupted_init(self):
        for point in ["before-init", "after-init", "after-instructions"]:
            with self.subTest(point=point):
                root = self.root / point
                root.mkdir()
                instructions = root / "AGENTS.md"
                instructions.write_bytes(b"existing content")
                self.fault("init", point=point, cwd=root)
                self.cli("status", rc=3, cwd=root)
                self.cli("init", cwd=root)
                self.assertTrue(instructions.read_bytes().startswith(b"existing content"))
                self.assertEqual(instructions.read_bytes().count(b"<!-- mnea:begin -->"), 1)
                self.assertEqual(self.data("status", cwd=root)["instructions"], "ok")
                self.assertEqual(self.data("show", "BRD", cwd=root)["items"][0]["record"]["id"], "BRD")

    def test_external_change_during_interrupted_init(self):
        self.agents.write_bytes(b"original")
        self.fault("init", point="after-init")
        self.agents.write_bytes(b"written by another process")
        self.cli("init", rc=3, issue="INIT_CONFLICT")
        self.assertEqual(self.agents.read_bytes(), b"written by another process")

    def test_commit_boundary(self):
        self.cli("init")
        for n, point in enumerate(["before-commit", "after-commit"], start=1):
            with self.subTest(point=point):
                base = self.current()
                proposal = self.prepare(REQ, base=base)["data"]
                self.fault("apply", proposal["plan"], point=point)
                committed = point == "after-commit"
                self.assertEqual(self.current() != base, committed)
                self.assertEqual(len(self.data("history")["items"]), n + committed)
                self.assertEqual(len(self.ids("--type", "REQ")), n + committed - 1)
                replay = self.data("apply", proposal["plan"])
                self.assertEqual(replay["replayed"], committed)
                self.assertEqual(len(self.data("history")["items"]), n + 1)
                self.assertEqual(self.record(f"REQ-{n:03}")["title"], REQ["set"]["title"])
                self.cli("check")

    def test_deadline_and_cleanup(self):
        self.cli("init")
        (self.root / "doc.txt").write_text("unpublished material", encoding="utf-8")
        snapshot = {"v": 1, "base": self.current(),
                    "changes": [{"op": "create", "type": "SRC", "set": {
                        "title": "Материал", "file": "source.txt"}, "attach": "doc.txt"}]}
        old = self.fault("plan", "-", now=T, stdin=snapshot)
        self.assertEqual(datetime.fromisoformat(old["expires_at"]).timestamp(), T + 86400)
        self.assertEqual(self.fault("plan", "--show", old["plan"], now=T + 86399), old)
        for cmd in [("plan", "--show", old["plan"]),
                    ("show", "SRC-001", "--plan", old["plan"]), ("apply", old["plan"])]:
            self.fault(*cmd, now=T + 86400, rc=6, issue="PLAN_EXPIRED")
        self.assertEqual(self.ids("--type", "SRC"), [])
        self.assertEqual(self.current(), snapshot["base"])
        another = self.fault("plan", "-", now=T + 86401, stdin=snapshot)
        self.fault("apply", old["plan"], now=T + 86401, rc=4, issue="PLAN_NOT_FOUND")
        last = self.fault("plan", "-", now=T + 87000, stdin=snapshot)
        self.fault("apply", last["plan"], now=T + 86401 + 86400)
        self.fault("apply", another["plan"], now=T + 86401 + 86400,
                   rc=4, issue="PLAN_NOT_FOUND")
        replay = self.fault("apply", last["plan"], now=T + 86400 * 4)
        self.assertTrue(replay["replayed"])
        self.assertEqual(len(self.data("history")["items"]), 2)
