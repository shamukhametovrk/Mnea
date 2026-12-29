import json
import os
from pathlib import Path
import subprocess
import unittest

from harness import EXE, Harness
from notes import Notes

BROWSER = os.environ.get("DOCS_BROWSER") == "1"


def exercise(case, stage):
    with case.view() as ready:
        params = {"url": ready["data"]["url"], "exe": str(EXE),
                  "stage": stage, "names": getattr(case, "names", {})}
        program = Path(__file__).with_name("browser.cjs")
        run = subprocess.run(["node", program], cwd=case.root,
                             input=json.dumps(params).encode(), timeout=100, capture_output=True)
        case.assertEqual(run.returncode, 0, run.stderr.decode("utf8", "replace"))


@unittest.skipUnless(BROWSER, "Set DOCS_BROWSER=1 for Node.js + Playwright")
class BootstrapBrowser(Harness):
    def test_empty_project(self):
        self.cli("init")
        exercise(self, 1)

    def test_live_update(self):
        self.cli("init")
        exercise(self, 2)


@unittest.skipUnless(BROWSER, "Set DOCS_BROWSER=1 for Node.js + Playwright")
class TrainingBrowser(Notes):
    def test_training_project(self):
        exercise(self, 4)
