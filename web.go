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
	if len(r.args) > 0 {
		ref = r.args[0]
	}
	if r.snapshot()[ref] == nil {
		fail(4, "NOT_FOUND", "Запись не найдена.")
	}
	l, e := net.Listen("tcp4", "127.0.0.1:"+strconv.Itoa(r.number("port", 0, 1, 65535)))
	if e != nil {
		fail(7, "PORT_IN_USE", e.Error())
	}
	host := l.Addr().String()
	origin := "http://" + host
	address := origin + "/#" + ref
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
		if req.Method != "GET" && req.Method != "HEAD" {
			http.Error(w, "Method not allowed", 405)
			return
		}
		cmd, api := strings.CutPrefix(req.URL.Path, "/api/")
		if !api {
			static.ServeHTTP(w, req)
			return
		}
		switch cmd {
		case "status", "show", "find", "trace", "check", "diff", "history":
		default:
			http.NotFound(w, req)
			return
		}
		args := []string{"--root", r.root}
		q := req.URL.Query()
		for k, v := range q {
			if k == "arg" {
				continue
			}
			if k == "plan" || k == "root" || k == "json" || k == "" || strings.HasPrefix(k, "-") {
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
		call := &request{cmd: cmd}
		out, rc := call.execute(args)
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		if cmd == "status" && rc == 0 {
			tag := strconv.Quote(call.rev)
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
					fmt.Fprintln(os.Stderr, "Не удалось открыть браузер. Откройте", address)
				}
			}()
		}
	}
	r.serve = func() {
		if err := server.Serve(l); err != nil {
			fmt.Fprintln(os.Stderr, err)
		}
	}
	return M{"url": address, "ref": ref}
}
