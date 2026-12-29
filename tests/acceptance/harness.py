"""Black-box harness. Requires only Python 3.11+, a compiled mnea executable and spec/."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from urllib.request import build_opener, ProxyHandler

ROOT = Path(__file__).resolve().parents[2]
SPEC = ROOT / "spec"
EXE = Path(os.environ.get("MNEA_EXE", ROOT / "bin" /
                          ("mnea.exe" if os.name == "nt" else "mnea"))).resolve()
HTTP = build_opener(ProxyHandler({}))  # all requests target loopback


def json_file(file):
    return json.loads(file.read_text(encoding="utf-8"))


def tree(path):
    return {p.relative_to(path).as_posix(): None if p.is_dir() else p.read_bytes()
            for p in path.rglob("*")}


class Harness(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="mnea-")
        self.addCleanup(self.cleanup_project)
        self.root = Path(self.tmp.name) / "Личные заметки"
        self.root.mkdir()
        self.agents = self.root / "AGENTS.md"
        self.db = self.root / ".docs" / "project.sqlite"

    def cleanup_project(self):
        # On Windows the last mapped executable can be released just after wait().
        deadline = time.monotonic() + 3
        while True:
            try:
                return self.tmp.cleanup()
            except PermissionError as exc:
                if os.name != "nt" or time.monotonic() >= deadline or not str(exc.filename).endswith(".exe"):
                    raise
                time.sleep(0.1)

    def invoke(self, *args, cwd=None, stdin=b"", timeout=20):
        if not isinstance(stdin, bytes):
            if not isinstance(stdin, str):
                stdin = json.dumps(stdin, ensure_ascii=False)
            stdin = stdin.encode("utf-8")
        return subprocess.run([EXE, *args], cwd=cwd or self.root, timeout=timeout,
                              capture_output=True, input=stdin)

    def decoded(self, command, output, success):
        result = json.loads(output.decode("utf-8"))
        self.assertEqual(result["v"], 1)
        self.assertEqual(result["command"], command)
        self.assertIs(result["ok"], success)
        self.assertIsInstance(result["issues"], list)
        for problem in result["issues"]:
            self.assertIn(problem["severity"], ("warning", "error"))
            self.assertRegex(problem["code"], r"^[A-Z][A-Z_0-9]*$")
            self.assertTrue(problem["message"].strip())
            if "field" in problem:
                self.assertTrue(problem["field"].startswith("/"))
        self.assertEqual(any(i["severity"] == "error" for i in result["issues"]), not success)
        if success:
            self.assertIsInstance(result["data"], dict)
        else:
            self.assertIsNone(result["data"])
        rev = result["revision"]
        if (success and command not in ("init", "schema")) or rev is not None:
            self.assertNotEqual(rev, "current")
            self.assertRegex(rev, r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")
        return result

    def cli(self, command, *args, rc=0, issue=None, **kwargs):
        proc = self.invoke(command, "--json", *args, **kwargs)
        self.assertIn(proc.returncode, rc if isinstance(rc, tuple) else (rc,),
                      (proc.args, proc.stdout.decode("utf8", "replace")[:1100],
                       proc.stderr.decode("utf8", "replace")[:500]))
        result = self.decoded(command, proc.stdout, proc.returncode == 0)
        if issue:
            self.assertIn(issue, [i["code"] for i in result["issues"]], result)
        return result

    def data(self, *args, **kwargs):
        return self.cli(*args, **kwargs)["data"]

    def record(self, ref, *flags):
        return self.data("show", ref, *flags)["items"][0]["record"]

    def current(self):
        return self.cli("status")["revision"]

    def prepare(self, *changes, base=None, **kwargs):
        return self.cli("plan", "-", stdin={"v": 1, "base": base or self.current(),
                                            "changes": changes}, **kwargs)

    def publish(self, *changes):
        plan = self.prepare(*changes)["data"]["plan"]
        return self.cli("apply", plan)

    def ids(self, *args):
        return [hit["id"] for hit in self.data("find", *args)["items"]]

    @contextmanager
    def view(self, *args, executable=EXE, cwd=None, env=None):
        with subprocess.Popen([executable, "view", "--no-open", "--json", *args],
                              cwd=cwd or self.root, env=env,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              stdin=subprocess.DEVNULL) as proc, ThreadPoolExecutor(1) as pool:
            try:
                line = pool.submit(proc.stdout.readline).result(timeout=10)
                self.assertTrue(line, "view process exited before readiness")
                result = self.decoded("view", line, True)
                self.assertRegex(result["data"]["url"], r"^http://127\.0\.0\.1:[0-9]+/")
                yield result
            finally:
                if proc.poll() is None:
                    proc.terminate()
                proc.wait(timeout=10)
