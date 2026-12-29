"""Test-only server for web_probe.cjs, bound to a temporary sample project."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
import json
import re
import sys

from check import closing, connect, decode, publish, setup, snapshot, stage, tip


# One data block for two records. No writes over HTTP.
PAGE = r"""<!doctype html><meta charset=utf-8><title>Revision test</title>
<main></main>
<script>
let current = 0, etag = '', busy = false, failures = 0, unchanged = 0;
const snapshots = [];
async function refresh() {
  if (busy || document.hidden) return;
  busy = true;
  try {
    const h = await fetch('/api/head', {headers:etag ? {'If-None-Match':etag} : {},cache:'no-store'});
    if (h.status === 304) { unchanged++; return; }
    if (!h.ok) throw Error(h.status);
    const n = (await h.json()).seq;
    if (n <= current) return;
    const p = await fetch('/api/r/' + n + '/panel', {cache:'no-store'});
    if (!p.ok) throw Error(p.status);
    const v = await p.json();
    if (v.seq !== n) throw Error('snapshot mismatch');
    document.querySelector('main').textContent = JSON.stringify(v);
    snapshots.push(v);
    current = n;
    etag = h.headers.get('ETag');
  } catch (_) { failures++; }
  finally { busy = false; }
}
document.addEventListener('visibilitychange', refresh);
window.addEventListener('online', refresh);
setInterval(refresh, 1000);
refresh();
</script>""".encode()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send(self, payload, kind="application/json", tag=None):
        self.send_response(200)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        if tag:
            self.send_header("ETag", tag)
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        if self.path == "/":
            self.send(PAGE, "text/html; charset=utf-8")
            return
        if self.path == "/api/head":
            with closing(connect(self.server.db)) as db:
                n = tip(db)
            tag = f'"r{n}"'
            if self.headers.get("If-None-Match") == tag:
                self.send_response(304)
                self.end_headers()
                return
            self.send(json.dumps({"seq": n}).encode(), tag=tag)
            return
        match = re.fullmatch(r"/api/r/([0-9]+)/panel", self.path)
        if not match:
            self.send_error(404)
            return
        n = int(match[1])
        with closing(connect(self.server.db)) as db:
            db.execute("BEGIN")
            if not 1 <= n <= tip(db):
                db.rollback()
                state = None
            else:
                state = snapshot(db, n)
        if state is None:
            self.send_error(404)
            return
        obj = {"seq": n, "question": decode("QST-001", state["QST-001"][1]),
               "requirement": decode("REQ-021", state["REQ-021"][1])}
        self.send(json.dumps(obj).encode())


def start():
    with TemporaryDirectory(prefix="mnea-web-") as folder:
        path = Path(folder)/"notes.db"
        setup(path)
        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
            server.db = path
            worker = Thread(target=server.serve_forever, daemon=True)
            worker.start()
            print(f"http://127.0.0.1:{server.server_port}/", flush=True)
            try:
                for line in sys.stdin:
                    action = line.strip()
                    if action == "plan":
                        stage(path, "a", "answer")
                    elif action == "apply":
                        assert publish(path, "a") == ("applied", 2)
                    elif action == "reopen":
                        stage(path, "b", "reopen")
                        assert publish(path, "b") == ("applied", 3)
                    elif action == "quit":
                        break
                    else:
                        raise ValueError(action)
                    print("ok", flush=True)
            finally:
                server.shutdown()
                worker.join()


if __name__ == "__main__":
    start()
