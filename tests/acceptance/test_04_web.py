"""Read-only HTTP contract exercised against a fresh temporary copy of the training project."""
import json
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlencode, urljoin, urlsplit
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
    def test_bound_proposal_and_receipt(self):
        plan = self.example("answer")["data"]["plan"]
        other = self.example("answer")["data"]["plan"]
        self.cli("view", "BRD", "--plan", plan, "--no-open", rc=2)
        with self.view("--plan", plan) as ready, self.view("--plan", other) as second, self.view() as normal:
            url = ready["data"]["url"]
            self.assertNotIn(plan, url)
            def session(link):
                return {"X-Mnea-Review": parse_qs(urlsplit(link).query)["review"][0]}
            header = session(url)
            self.assertEqual(request(url, "proposal")[0], 410)
            self.assertEqual(request(url, "proposal", headers=session(second["data"]["url"]))[0], 410)
            self.assertEqual(request(normal["data"]["url"], "proposal")[0], 404)
            self.assertEqual(request(url, "proposal", plan=other, headers=header)[0], 400)
            self.assertEqual(request(url, "apply", plan, headers=header)[0], 404)
            self.assertEqual(request(url, "show", "QST-001", preview="true", at=self.base, headers=header)[0], 400)
            data = request(url, "proposal", headers=header)[2]
            self.assertNotIn(plan.encode(), data)
            self.assertTrue(json.loads(data)["data"]["changes"])
            for flags, expected in [({}, "open"), ({"preview":"true"}, "resolved")]:
                result = request(url, "show", "QST-001", headers=header, **flags)
                self.assertEqual(json.loads(result[2])["data"]["items"][0]["state"], expected)
            saved = self.cli("apply",plan)["revision"]
            self.publish({"op":"update","id":"BRD","set":{"body":"# Later"}})
            for link, expected in [(url,"published"), (second["data"]["url"],"stale")]:
                status = json.loads(request(link, "status", headers=session(link))[2])["data"]["proposal"]
                self.assertEqual(status["state"],expected)
                if expected=="published":
                    self.assertEqual(status["revision"],saved)
                self.assertNotEqual(request(link, "proposal", headers=session(link))[0], 404)
                self.assertFalse(json.loads(request(link, "proposal", headers=session(link))[2])["ok"])
        with self.view("--plan", other, "--port", str(urlsplit(url).port)) as rebound:
            self.assertEqual(request(rebound["data"]["url"], "status", headers=header)[0],410)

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
