"""Read-only HTTP contract exercised against a fresh temporary copy of the training project."""
import json
from urllib.error import HTTPError
from urllib.parse import urlencode, urljoin
from urllib.request import Request

from harness import HTTP
from notes import Notes


def request(url, command, *args, headers=None, method="GET", **params):
    qs = urlencode([("arg", a) for a in args] + list(params.items()))
    query = Request(urljoin(url, "/api/" + command) + "?" + qs,
                    headers=headers or {}, method=method)
    try:
        with HTTP.open(query, timeout=5) as reply:
            return reply.status, reply.headers, reply.read()
    except HTTPError as error:
        with error:
            return error.code, error.headers, error.read()


class Web(Notes):
    def test_sealed_revision(self):
        with self.view("ARCH-003") as ready:
            self.assertEqual(ready["data"]["ref"], "ARCH-003")
            url = ready["data"]["url"]
            code, headers, content = request(url, "status")
            self.assertEqual(code, 200)
            self.assertEqual(json.loads(content)["revision"], self.base)
            etag = headers["ETag"]
            self.assertTrue(etag)
            action = self.example("answer")["data"]
            unchanged = {"If-None-Match": etag}
            self.assertEqual(request(url, "status", headers=unchanged)[0], 304)
            self.assertEqual(json.loads(request(url, "show", "QST-001")[2])["data"]
                             ["items"][0]["state"], "open")
            new = self.cli("apply", action["plan"])["revision"]
            code, headers, content = request(url, "status", headers=unchanged)
            self.assertEqual(code, 200)
            self.assertEqual(json.loads(content)["revision"], new)
            self.assertNotEqual(headers["ETag"], etag)
            for rev, expected in [(new, "resolved"), (self.base, "open")]:
                result = json.loads(request(url, "show", "QST-001", at=rev)[2])
                self.assertEqual(result["revision"], rev)
                self.assertEqual(result["data"]["items"][0]["state"], expected)
            artifact = json.loads(request(url, "show", "ART-001", at=new, asset="true")[2])
            self.assertEqual(artifact["data"], self.data("show", "ART-001", "--asset"))

    def test_read_only(self):
        plan = self.example("answer")["data"]["plan"]
        with self.view() as ready:
            url = ready["data"]["url"]
            for method in ["POST", "PUT", "DELETE"]:
                with self.subTest(method=method):
                    code = request(url, "status", method=method)[0]
                    self.assertTrue(400 <= code < 500, code)
            for command, args in [("apply", [plan]), ("plan", [plan]), ("init", [])]:
                with self.subTest(command=command):
                    code = request(url, command, *args)[0]
                    self.assertTrue(400 <= code < 500, code)
            for headers in [{"Host": "other.invalid"}, {"Origin": "https://other.invalid"}]:
                with self.subTest(headers=headers):
                    code, h, content = request(url, "status", headers=headers)
                    self.assertTrue(400 <= code < 500, code)
                    self.assertNotIn("Access-Control-Allow-Origin", h)
            code, _, content = request(url, "show", "QST-001", plan=plan)
            if code == 200:
                self.assertEqual(json.loads(content)["data"]["items"][0]["state"], "open")
            self.assertEqual(self.current(), self.base)
