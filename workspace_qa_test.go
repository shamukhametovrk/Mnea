package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// A handled error must terminate routing even when the action is rejected
// before a request reaches the project. Otherwise the old router appends
// another response to the JSON error.
func TestWorkspaceStopsAfterError(t *testing.T) {
	const origin = "http://127.0.0.1:8101"
	session := &localWorkspace{project: "test", scope: "review:p_one", launch: "launch", deadline: clock().Add(time.Minute)}
	request := func(path, body, token, client string, code int) M {
		t.Helper()
		method := http.MethodGet
		if body != "" {
			method = http.MethodPost
		}
		req := httptest.NewRequest(method, origin+"/api/"+path, strings.NewReader(body))
		req.Header.Set("Origin", origin)
		req.Header.Set("X-Mnea-Client", client)
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		w := httptest.NewRecorder()
		handled := session.api("", origin, w, req, path)
		if !handled || w.Code != code || !json.Valid(w.Body.Bytes()) || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s: handled=%v, status=%d, JSON=%v", path, handled, w.Code, json.Valid(w.Body.Bytes()))
		}
		if code != 200 && token != "" && bytes.Contains(w.Body.Bytes(), []byte(token)) {
			t.Fatal("session echoed in error")
		}
		var out M
		must(json.Unmarshal(w.Body.Bytes(), &out))
		return obj(out["data"])
	}
	request("status", "", "", "", 401)
	request("v2/session", `{"launch":"launch"}`, "", "", 403)
	login := request("v2/session", `{"launch":"launch"}`, "", "web", 200)
	token := str(login["token"])
	if token == "" || login["scope"] != "review:p_one" {
		t.Fatal("wrong session")
	}
	request("v2/session", `{"launch":"launch"}`, "", "web", 401)
	request("v2/session", "", token, "", 200)
	for _, path := range []string{"status", "v2/status", "v2/reviews", "v2/reviews/p_two", "v2/reviews/p_one/source", "v2/drafts"} {
		request(path, "", token, "", 403)
	}
	request("v2/reviews/p_one", `{"op":"take"}`, token, "web", 403)
	request("v2/reviews/p_one", `{"op":"accept"}`, token, "", 403)
	request("v2/reviews/p_one", `{`, token, "web", 400)
	session.deadline = clock().Add(-time.Second)
	request("v2/session", "", token, "", 401)
}
