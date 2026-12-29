package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

type reviewProject struct {
	t    *testing.T
	root string
}

func (p reviewProject) call(exit int, args ...string) M {
	p.t.Helper()
	r := &request{cmd: args[0]}
	report, status := r.execute(append([]string{"--root", p.root}, args[1:]...))
	if status != exit {
		p.t.Fatalf("%v: exit %d, expected %d: %s", args, status, exit, asJSON(report))
	}
	var normalized M
	must(json.Unmarshal(asJSON(report), &normalized))
	return normalized
}

func (p reviewProject) plan(base, source, stamp string, changes ...M) string {
	p.t.Helper()
	file := filepath.Join(p.root, "test-input.json")
	v := 1
	args := []string{"plan", file}
	if source != "" {
		v = 2
		args = append(args, "--from-version", source, "--if-seen", stamp, "--key", token("key"))
	}
	must(os.WriteFile(file, asJSON(M{"v": v, "base": base, "changes": changes}), 0600))
	return str(obj(p.call(0, args...)["data"])["plan"])
}

func (p reviewProject) stamp(v string) string {
	return str(obj(p.call(0, "review", "show", v)["data"])["stamp"])
}

func qaRequirement(title string) M {
	return M{"op": "create", "type": "REQ", "as": "new_req", "set": M{"kind": "functional", "title": title, "statement": title}}
}

// Run the normative pairs against the actual parser, core and SQLite.
// Resolve symbolic fixture IDs and displayed stamps from prior responses.
func TestReviewContractExamplesCLI(t *testing.T) {
	var cases struct {
		Steps []struct {
			CLI      []string
			Expected struct {
				Exit int
				Code string
				Data M
			}
		}
	}
	raw, err := os.ReadFile("spec/architecture/v2_1/cases.json")
	must(err)
	must(json.Unmarshal(raw, &cases))
	p := reviewProject{t, t.TempDir()}
	start := str(p.call(0, "init")["revision"])
	initial := p.plan(start, "", "", M{"op": "create", "type": "UC", "set": M{
		"title": "Pin", "actor": "Owner", "goal": "Remember", "main_flow": []M{{"id": "S1", "action": "Open"}}}})
	base := str(p.call(0, "apply", initial)["revision"])
	update := func(title string) M { return M{"op": "update", "id": "UC-001", "set": M{"title": title}} }
	first := p.plan(base, "", "", update("Remember pin"))
	names := map[string]string{"p_one": first, "r1": base}
	for i, c := range cases.Steps {
		if c.CLI[2] == "replace" {
			names["p_two"] = p.plan(base, first, names["s3"], update("Remember pin on this canvas"))
		}
		args := append([]string(nil), c.CLI[1:]...)
		for j, x := range args {
			if v, ok := names[x]; ok {
				args[j] = v
			}
		}
		out := p.call(c.Expected.Exit, args...)
		if c.Expected.Code != "" {
			if rowsOf(out["issues"])[0]["code"] != c.Expected.Code {
				t.Fatalf("case %d: want %s, got %s", i+1, c.Expected.Code, asJSON(out))
			}
			continue
		}
		data := obj(out["data"])
		for k, want := range c.Expected.Data {
			switch k {
			case "stamp", "comment", "proposal", "revision":
				if str(data[k]) == "" {
					t.Fatalf("case %d: missing %s", i+1, k)
				}
				if names[str(want)] == "" {
					names[str(want)] = str(data[k])
				}
			}
			if name, ok := names[str(want)]; ok {
				want = name
			}
			if data[k] != want {
				t.Fatalf("case %d: %s=%v, expected %v", i+1, k, data[k], want)
			}
		}
	}
	migrationDB(p.root, func(tx *sql.Tx) {
		var revs, notes, accepted int
		must(tx.QueryRow("SELECT (SELECT count(*) FROM revisions),(SELECT count(*) FROM comments),(SELECT count(*) FROM events WHERE action='accept')").Scan(&revs, &notes, &accepted))
		if revs != 3 || notes != 1 || accepted != 1 {
			t.Fatal(revs, notes, accepted)
		}
	})
}

func TestReviewStaleBaseReassignment(t *testing.T) {
	p := reviewProject{t, t.TempDir()}
	base := str(p.call(0, "init")["revision"])
	guide := M{"op": "create", "type": "GUIDE", "as": "guide", "set": M{"title": "Details", "body": "Pin", "related_to": []string{"@new_req"}}}
	v := p.plan(base, "", "", qaRequirement("Pin"), guide)
	p.call(0, "review", "submit", v, "--title", "Pin", "--key", "submit")
	old := p.stamp(v)
	next := str(p.call(0, "apply", p.plan(base, "", "", qaRequirement("Export")))["revision"])
	p.call(6, "review", "decide", v, "accept", "--if-seen", old, "--key", "old")
	p.call(6, "review", "decide", v, "accept", "--if-seen", p.stamp(v), "--key", "stale")
	p.call(0, "review", "comment", v, "--text", "Fix", "--if-seen", p.stamp(v), "--key", "comment")
	p.call(0, "review", "decide", v, "return", "--reason", "Fix", "--if-seen", p.stamp(v), "--key", "return")
	s := p.stamp(v)
	candidate := p.plan(next, v, s, qaRequirement("Pin"), guide)
	p.call(6, "apply", candidate)
	p.call(0, "review", "replace", v, candidate, "--if-seen", s, "--key", "replace")
	p.call(6, "review", "decide", v, "accept", "--if-seen", s, "--key", "old-again")
	p.call(0, "review", "decide", candidate, "accept", "--if-seen", p.stamp(candidate), "--key", "accept")
	for _, item := range []struct{ version, target string }{{v, "REQ-001"}, {candidate, "REQ-002"}} {
		data := obj(p.call(0, "show", "GUIDE-001", "--version", item.version)["data"])
		record := obj(rowsOf(data["items"])[0]["record"])
		if arr(record["related_to"])[0] != item.target {
			t.Fatal(record)
		}
		p.call(6, "apply", item.version)
	}
}

func TestReviewConcurrentWriters(t *testing.T) {
	for _, other := range []string{"accept", "return", "reject", "comment", "replace", "replace-twice", "submit"} {
		t.Run(other, func(t *testing.T) {
			p := reviewProject{t, t.TempDir()}
			base := str(p.call(0, "init")["revision"])
			v := p.plan(base, "", "", qaRequirement("Pin"))
			submit := []string{"review", "submit", v, "--title", "Pin", "--key", "submit"}
			left, right := []string{"apply", v}, submit
			if other != "submit" {
				p.call(0, submit...)
				s := p.stamp(v)
				left = []string{"review", "decide", v, "accept", "--if-seen", s, "--key", "left"}
				right = []string{"review", "decide", v, other}
				if other == "return" {
					right = append(right, "--reason", "Fix")
				}
				if other == "comment" {
					right = []string{"review", "comment", v, "--text", "Fix"}
				}
				if other == "replace" || other == "replace-twice" {
					right = []string{"review", "replace", v, p.plan(base, v, s, qaRequirement("One"))}
					if other == "replace-twice" {
						left = []string{"review", "replace", v, p.plan(base, v, s, qaRequirement("Two")), "--if-seen", s, "--key", "left"}
					}
				}
				right = append(right, "--if-seen", s, "--key", "right")
			}
			start := make(chan struct{})
			done := make(chan int, 2)
			for _, args := range [][]string{left, right} {
				go func() {
					<-start
					_, status := (&request{cmd: args[0]}).execute(append([]string{"--root", p.root}, args[1:]...))
					done <- status
				}()
			}
			close(start)
			wins := 0
			for i := 0; i < 2; i++ {
				select {
				case status := <-done:
					if status == 0 {
						wins++
					} else if status != 6 && !(other == "submit" && status == 4) {
						t.Fatal("unexpected exit", status)
					}
				case <-time.After(15 * time.Second):
					t.Fatal("writer stalled")
				}
			}
			want := 1
			if other == "accept" {
				want = 2
			}
			if wins != want {
				t.Fatal(wins)
			}
			migrationDB(p.root, func(tx *sql.Tx) {
				var publications, tips int
				must(tx.QueryRow("SELECT (SELECT count(*)-1 FROM revisions),(SELECT count(*) FROM reviews WHERE state<>'superseded')").Scan(&publications, &tips))
				if publications > 1 || tips > 1 || other == "submit" && tips+publications != 1 || other == "accept" && publications != 1 {
					t.Fatal(fmt.Sprintf("publications=%d, tips=%d", publications, tips))
				}
			})
		})
	}
}
