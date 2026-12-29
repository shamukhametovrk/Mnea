package main

import (
	"embed"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"time"
)

//go:embed all:web/dist
var site embed.FS

func (r *request) view() M {
	ref := "BRD"
	plan := r.flag("plan")
	if len(r.args) > 0 {
		ref = r.args[0]
	}
	if plan != "" {
		if r.proposalState(plan)["state"] == "unavailable" {
			fail(4, "PLAN_NOT_FOUND", "Предложение не найдено.")
		}
		ref = "proposal"
	} else if r.ws == nil && r.snapshot()[ref] == nil {
		fail(4, "NOT_FOUND", "Запись не найдена.")
	}
	l, e := net.Listen("tcp4", "127.0.0.1:"+strconv.Itoa(r.number("port", 0, 1, 65535)))
	if e != nil {
		fail(7, "PORT_IN_USE", e.Error())
	}
	host := l.Addr().String()
	origin := "http://" + host
	address := origin + "/#" + ref
	if r.ws != nil {
		address = origin + "/#launch=" + r.ws.launch
	}
	session := ""
	var idle *time.Timer
	var cleanup func()
	if plan != "" {
		// A stale tab must never show another plan if a port is reused.
		session = token("review")
		if os.Getenv("MNEA_REVIEW_CHILD") == "1" {
			session = reviewSession(r.root, plan)
			cleanup = r.trackReview(l.Addr().(*net.TCPAddr).Port)
			idle = time.AfterFunc(reviewIdle, func() { _ = l.Close() })
		}
		address = reviewURL(host, session)
	}
	dir, e := fs.Sub(site, "web/dist")
	must(e)
	static := http.FileServer(http.FS(dir))
	handler := http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src blob: data:; connect-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
		w.Header().Set("Referrer-Policy", "no-referrer")
		if req.Host != host || req.Header.Get("Origin") != "" && req.Header.Get("Origin") != origin || req.Header.Get("Sec-Fetch-Site") == "cross-site" {
			http.Error(w, "Forbidden", 403)
			return
		}
		if r.ws != nil && strings.HasPrefix(req.URL.Path, "/api/") && r.ws.api(r.root, origin, w, req, strings.TrimPrefix(req.URL.Path, "/api/")) {
			return
		}
		if req.Method != "GET" && req.Method != "HEAD" {
			http.Error(w, "Method not allowed", 405)
			return
		}
		cmd, api := strings.CutPrefix(req.URL.Path, "/api/")
		if !api {
			if idle != nil && req.Method == "HEAD" && req.URL.Path == "/" {
				w.Header().Set("X-Mnea-Binding", reviewBinding(r.root, plan))
			}
			static.ServeHTTP(w, req)
			return
		}
		if req.Header.Get("X-Mnea-Review") != session {
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(http.StatusGone)
			w.Write(asJSON(M{"ok": false, "issues": []M{issue("REVIEW_CLOSED", "Откройте новую ссылку из чата.")}}))
			return
		}
		if idle != nil {
			idle.Reset(reviewIdle)
		}
		switch cmd {
		case "status", "show", "find", "trace", "check", "diff", "history":
		case "proposal":
			if plan == "" {
				http.NotFound(w, req)
				return
			}
		default:
			http.NotFound(w, req)
			return
		}
		if cmd == "diff" && r.ws == nil {
			for _, a := range req.URL.Query()["arg"] {
				if strings.Contains(a, ":") {
					http.Error(w, "Forbidden", 403)
					return
				}
			}
		}
		args := []string{"--root", r.root}
		q := req.URL.Query()
		preview := q.Has("preview")
		recordsOnly := q.Has("records")
		if recordsOnly && (cmd != "show" || q.Has("asset") || q.Has("context") || len(q["records"]) != 1 || q.Get("records") != "true") {
			http.Error(w, "Bad request", 400)
			return
		}
		if preview && (plan == "" || (cmd != "show" && cmd != "trace" && cmd != "find") || q.Has("at") || len(q["preview"]) != 1 || q.Get("preview") != "true") {
			http.Error(w, "Bad request", 400)
			return
		}
		for k, v := range q {
			if k == "arg" || k == "preview" || k == "records" {
				continue
			}
			if r.ws == nil && (k == "version" || k == "plan") || k == "root" || k == "json" || k == "" || strings.HasPrefix(k, "-") {
				http.Error(w, "Bad request", 400)
				return
			}
			for _, a := range v {
				args = append(args, "--"+k)
				if k != "asset" && k != "context" && k != "mentions" {
					args = append(args, a)
				}
			}
		}
		args = append(args, "--")
		args = append(args, q["arg"]...)
		call := &request{cmd: cmd, browser: true, boundPlan: plan, preview: preview, recordsOnly: recordsOnly}
		if r.ws != nil {
			call.workspaceProject = r.ws.project
		}
		if cmd == "proposal" {
			call.cmd = "status"
			call.proposalPage = true
		}
		out, rc := call.execute(args)
		out["command"] = cmd
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		if cmd == "proposal" && rc == 0 && req.Method == "HEAD" {
			w.Header().Set("X-Mnea-Base", call.rev)
			return
		}
		if cmd == "status" && rc == 0 {
			key := call.rev
			if r.ws != nil {
				key += "." + fmt.Sprint(obj(out["data"])["activity"])
			}
			if plan != "" {
				key += "." + digest(asJSON(obj(out["data"])["proposal"]))
			}
			tag := strconv.Quote(key)
			w.Header().Set("ETag", tag)
			if req.Header.Get("If-None-Match") == tag {
				w.WriteHeader(304)
				return
			}
		}
		w.Write(asJSON(out))
	})
	server := http.Server{Handler: handler, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 30 * time.Second, WriteTimeout: 90 * time.Second}
	if !r.has("no-open") {
		launcher := exec.Command("xdg-open", address)
		switch runtime.GOOS {
		case "windows":
			launcher = exec.Command("rundll32.exe", "url.dll,FileProtocolHandler", address)
		case "darwin":
			launcher = exec.Command("open", address)
		}
		if e = launcher.Start(); e != nil {
			r.warn("BROWSER", "Откройте адрес вручную.")
		} else {
			go func() {
				if launcher.Wait() != nil {
					fmt.Fprintln(os.Stderr, "Не удалось открыть браузер.")
				}
			}()
		}
	}
	r.serve = func() {
		if r.ws != nil {
			stop := time.AfterFunc(8*time.Hour+10*time.Minute, func() { _ = l.Close() })
			defer stop.Stop()
		}
		if cleanup != nil {
			defer cleanup()
		}
		if err := server.Serve(l); err != nil && idle == nil {
			fmt.Fprintln(os.Stderr, err)
		}
	}
	if r.ws != nil {
		return M{"url": address, "scope": r.ws.scope}
	}
	if plan != "" {
		return M{"url": address, "mode": "proposal"}
	}
	return M{"url": address, "ref": ref}
}
