"""Prepare symbolic scenarios through the CLI, never by populating SQLite directly."""
import json
from pathlib import Path
import re

from harness import Harness, SPEC, json_file


class Notes(Harness):
    def setUp(self):
        super().setUp()
        self.cli("init")
        fixture = SPEC / "review" / "initial-project.json"
        content = json_file(fixture)
        content["base"] = self.current()
        package = Path(self.tmp.name) / "шаблон"
        package.mkdir()
        for change in content["changes"]:
            if "attach" in change:
                source = fixture.parent / change["attach"]
                (package / source.name).write_bytes(source.read_bytes())
                change["attach"] = source.name
        supplied = package / "initial.json"
        supplied.write_text(json.dumps(content, ensure_ascii=False), encoding="utf-8")
        preview = self.data("plan", supplied)
        self.assertEqual(len(preview["assigned"]), 13)
        self.names = {a["as"].upper().replace("_", "-"): a["id"] for a in preview["assigned"]}
        self.base = self.cli("apply", preview["plan"])["revision"]
        self.req = self.names["REQ-014"]
        self.copy = self.names["REQ-021"]

    def remap(self, text):
        return re.sub(r"\b[A-Z]+-\d{3,}\b", lambda m: self.names.get(m[0], m[0]), text)

    def example(self, name, **kwargs):
        examples = SPEC / "cli" / "examples"
        text = self.remap((examples / f"{name}.yaml").read_text(encoding="utf8"))
        text = text.replace("r_notes_17", self.base).replace("r_notes_18", self.current())
        path = Path(self.tmp.name) / f"{name}.yaml"
        path.write_bytes(text.encode("utf8"))
        if name == "attach":
            self.asset = path.parent / "regulation-v2.md"
            self.asset.write_bytes((examples / self.asset.name).read_bytes())
        return self.cli("plan", path, **kwargs)

    def apply_example(self, name):
        return self.cli("apply", self.example(name)["data"]["plan"])

    def expected(self, name):
        text = (SPEC / "cli" / "expected" / f"{name}.json").read_text(encoding="utf-8")
        return json.loads(self.remap(text))
