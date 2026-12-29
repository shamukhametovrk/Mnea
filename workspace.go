package main

import (
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

type localWorkspace struct {
	mu                             sync.Mutex
	project, scope, launch, access string
	deadline                       time.Time
}

func (r *request) startWorkspace(scope, project string) M {
	if r.has("background") {
		exe, e := os.Executable()
		must(e)
		args := append([]string{r.cmd}, r.args...)
		args = append(args, "--root", r.root, "--json")
		if r.has("no-open") {
			args = append(args, "--no-open")
		}
		if r.has("port") {
			args = append(args, "--port", r.flag("port"))
		}
		cmd := exec.Command(exe, args...)
		detachReader(cmd)
		pipe, e := cmd.StdoutPipe()
		must(e)
		defer pipe.Close()
		must(cmd.Start())
		done := false
		defer func() {
			if !done {
				_ = cmd.Process.Kill()
				_ = cmd.Wait()
			}
		}()
		t := time.AfterFunc(20*time.Second, func() { _ = pipe.Close() })
		defer t.Stop()
		var reply struct {
			OK   bool
			Data M
		}
		if json.NewDecoder(io.LimitReader(pipe, 1<<20)).Decode(&reply) != nil || !reply.OK {
			fail(7, "VIEW_START", "Не удалось запустить локальную рабочую область.")
		}
		url, _, _ := strings.Cut(str(reply.Data["url"]), "#")
		client := http.Client{Timeout: 4 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		res, e := client.Head(url)
		must(e)
		res.Body.Close()
		if res.StatusCode != 200 {
			fail(7, "VIEW_START", "Сервер не готов.")
		}
		done = true
		_ = cmd.Process.Release()
		return reply.Data
	}
	r.ws = &localWorkspace{scope: scope, project: project, launch: token("launch"), deadline: clock().Add(10 * time.Minute)}
	return r.view()
}

func (s *localWorkspace) authorize(req *http.Request, login bool, secret string) M {
	s.mu.Lock()
	defer s.mu.Unlock()
	invalid := func() {
		fail(3, "SESSION_EXPIRED", "Откройте рабочую область или получите новую ссылку.")
	}
	if !clock().Before(s.deadline) {
		invalid()
	}
	if login {
		if secret == "" || s.launch != secret {
			invalid()
		}
		s.launch = ""
		s.access = token("session")
		s.deadline = clock().Add(8 * time.Hour)
	} else if s.access == "" || req.Header.Get("Authorization") != "Bearer "+s.access {
		invalid()
	}
	return M{"project": s.project, "scope": s.scope, "token": s.access, "expires_at": s.deadline.UTC().Format(time.RFC3339), "route": s.scope}
}
func httpResult(w http.ResponseWriter, out M, status int) {
	code := 200
	if status != 0 {
		code = map[int]int{1: 500, 2: 400, 3: 403, 4: 404, 5: 422, 6: 409, 7: 500}[status]
		for _, v := range rowsOf(out["issues"]) {
			switch v["code"] {
			case "SESSION_EXPIRED":
				code = 401
			case "STAMP_REQUIRED":
				code = 428
			case "STAMP_CHANGED":
				code = 412
			case "BUSY":
				code = 503
			}
		}
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_, _ = w.Write(asJSON(out))
}
func (s *localWorkspace) api(root, origin string, w http.ResponseWriter, req *http.Request, path string) (handled bool) {
	w.Header().Set("Cache-Control", "no-store")
	defer func() {
		if x := recover(); x != nil {
			handled = true
			f, ok := x.(failure)
			if !ok {
				f = failure{1, []M{issue("INTERNAL", "Не удалось обработать запрос.")}}
			}
			httpResult(w, M{"v": 2, "command": "web", "ok": false, "data": nil, "revision": nil, "issues": f.issues}, f.status)
		}
	}()
	post := req.Method == "POST"
	if !post && req.Method != "GET" && req.Method != "HEAD" {
		http.Error(w, "Method not allowed", 405)
		return true
	}
	if post && (req.Header.Get("Origin") != origin || req.Header.Get("X-Mnea-Client") != "web") {
		forbidden()
	}
	isSession := path == "v2/session"
	if !post || !isSession {
		auth := s.authorize(req, false, "")
		if isSession {
			httpResult(w, M{"v": 2, "command": "session", "ok": true, "issues": []M{}, "data": auth, "revision": nil}, 0)
			return true
		}
	}
	if !strings.HasPrefix(path, "v2/") {
		if s.scope != "workspace" || post {
			forbidden()
		}
		return false
	}
	parts := strings.Split(strings.TrimPrefix(path, "v2/"), "/")
	b := M{}
	var upload []byte
	if post {
		media, _, e := mime.ParseMediaType(req.Header.Get("Content-Type"))
		if e != nil {
			badRequest("Укажите тип данных.")
		}
		if len(parts) == 3 && parts[0] == "drafts" && parts[2] == "files" {
			if s.scope != "workspace" {
				forbidden()
			}
			if media != "application/octet-stream" {
				badRequest("Нужны байты файла.")
			}
			upload, e = io.ReadAll(req.Body)
			must(e)
		} else {
			if media != "application/json" {
				badRequest("Нужен JSON.")
			}
			raw, e := io.ReadAll(req.Body)
			must(e)
			b = strictObject(raw)
		}
		if isSession {
			checkFields(b, "launch")
			httpResult(w, M{"v": 2, "command": "session", "ok": true, "data": s.authorize(req, true, str(b["launch"])), "issues": []M{}, "revision": nil}, 0)
			return true
		}
	}
	call := &request{workspaceProject: s.project, scope: s.scope, flags: map[string][]string{"root": {root}}}
	if slices.Contains([]string{"items", "status", "find", "diff"}, parts[0]) {
		if post {
			forbidden()
		}
		s.readRoute(call, parts, req)
	} else {
		o := &operation{channel: "web", scope: s.scope, write: post, body: b, file: upload, key: req.Header.Get("Idempotency-Key")}
		if raw := req.Header.Get("If-Match"); raw != "" {
			if len(raw) < 3 || raw[0] != '"' || raw[len(raw)-1] != '"' || strings.ContainsAny(raw[1:len(raw)-1], "\",*") {
				badRequest("Нужна одна метка сравнения.")
			}
			o.seen = raw[1 : len(raw)-1]
		}
		if req.URL.RawQuery != "" && !(len(parts) == 1 && parts[0] == "reviews" && !post) {
			badRequest("Лишние параметры.")
		}
		if len(parts) > 1 {
			o.id = parts[1]
		}
		if post {
			o.action = str(b["op"])
			delete(b, "op")
		} else {
			o.action = "show"
		}
		switch parts[0] {
		case "reviews":
			o.group = "review"
			switch {
			case len(parts) == 1 && !post:
				o.action = "list"
				o.body = M{"state": req.URL.Query().Get("state"), "cursor": req.URL.Query().Get("cursor")}
			case len(parts) == 1 && post && o.action == "submit":
			case len(parts) == 3 && parts[2] == "source" && !post:
				o.action = "source"
			case len(parts) == 2 && (!post || slices.Contains([]string{"comment", "resolve", "accept", "reject", "return", "replace", "take", "publish-edit"}, o.action)):
			default:
				badRequest("Неизвестное действие.")
			}
		case "drafts":
			o.group = "draft"
			switch {
			case len(parts) == 1 && !post:
				o.action = "list"
			case len(parts) == 1 && post && o.action == "":
				o.action = "new"
			case len(parts) == 3 && post && parts[2] == "files":
				o.action = "upload"
			case len(parts) == 4 && !post && parts[2] == "files":
				o.action = "file"
				o.body["upload"] = parts[3]
			case len(parts) == 2 && (!post || slices.Contains([]string{"save", "check", "publish", "rebase", "copy", "discard"}, o.action)):
			default:
				badRequest("Неизвестная операция с черновиком.")
			}
		case "receipts":
			if post || len(parts) != 2 {
				forbidden()
			}
			o.group = "receipt"
		case "revisions":
			if len(parts) != 3 || parts[2] != "discussion" || post && o.action != "comment" && o.action != "resolve" {
				forbidden()
			}
			o.group = "discussion"
		default:
			forbidden()
		}
		if s.scope != "workspace" && o.group != "receipt" && (s.scope != o.address() || !slices.Contains([]string{"show", "accept", "reject", "return", "comment"}, o.action)) {
			forbidden()
		}
		call.cmd = o.group
		call.op = o
	}
	out, rc := call.execute(nil)
	out["v"] = 2
	if rc == 0 {
		if !post && call.assetBytes != nil {
			w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": call.filename}))
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Header().Set("X-Mnea-SHA256", digest(call.assetBytes))
			w.Header().Set("Content-Length", strconv.Itoa(len(call.assetBytes)))
			_, _ = w.Write(call.assetBytes)
			return true
		}
		if stamp := str(obj(out["data"])["stamp"]); !post && stamp != "" {
			tag := strconv.Quote(stamp)
			w.Header().Set("ETag", tag)
			if req.Header.Get("If-None-Match") == tag {
				w.WriteHeader(304)
				return true
			}
		}
	}
	httpResult(w, out, rc)
	return true
}

func (s *localWorkspace) readRoute(c *request, parts []string, req *http.Request) {
	q := req.URL.Query()
	for k, v := range q {
		if len(v) != 1 || v[0] == "" || !slices.Contains([]string{"at", "version", "plan", "depth", "q", "from", "to", "id", "type", "kind", "state", "limit", "cursor"}, k) {
			badRequest("Неверный параметр.")
		}
		c.flags[k] = v
	}
	if c.has("at") && c.has("version") || c.has("plan") && (c.has("at") || c.has("version")) {
		badRequest("Выберите один снимок.")
	}
	if s.scope != "workspace" && (parts[0] != "items" || len(parts) < 2 || c.has("plan") || c.has("version") && s.scope != "review:"+c.flag("version") || !c.has("version") && !c.has("at")) {
		forbidden()
	}
	switch parts[0] {
	case "items":
		if len(parts) < 2 || len(parts) > 3 {
			badRequest("Нужна одна запись.")
		}
		c.cmd = "show"
		c.args = []string{parts[1]}
		if len(parts) == 2 {
			c.flags["context"] = []string{"true"}
		} else if parts[2] == "asset" {
			c.rawAsset = true
		} else if parts[2] == "trace" {
			c.cmd = "trace"
		} else {
			badRequest("Неизвестное представление.")
		}
	case "find":
		c.cmd = "find"
		if c.has("q") {
			c.args = []string{c.flag("q")}
		}
	case "status":
		c.cmd = "status"
	case "diff":
		c.cmd = "diff"
		c.args = []string{c.flag("from"), c.flag("to")}
		if c.has("id") {
			c.args = append(c.args, c.flag("id"))
		}
	}
}
func (r *request) authorizeContext() {
	v := strings.TrimPrefix(r.scope, "review:")
	if r.has("at") {
		var base string
		must(r.tx.QueryRow("SELECT b.rev FROM plans p JOIN revisions b ON p.base=b.seq WHERE p.plan_id=?", v).Scan(&base))
		if base != r.flag("at") {
			forbidden()
		}
	}
	var preview string
	must(r.tx.QueryRow("SELECT preview FROM plans WHERE plan_id=?", v).Scan(&preview))
	var data M
	must(json.Unmarshal([]byte(preview), &data))
	all := r.snapshot()
	visible := reachable(all, rowsOf(data["changes"]))
	if !visible[r.args[0]] {
		forbidden()
	}
	r.draft = snapshot{}
	for id, d := range all {
		if visible[id] {
			r.draft[id] = d
		}
	}
}
func reachable(s snapshot, changes []M) map[string]bool {
	seen := map[string]bool{}
	for _, c := range changes {
		seen[str(c["id"])] = true
	}
	edges := s.edges()
	for changed := true; changed; {
		changed = false
		for _, e := range edges {
			a, b := str(e["source"]), str(e["target"])
			if seen[a] != seen[b] {
				changed = true
				seen[a] = true
				seen[b] = true
			}
		}
	}
	return seen
}
