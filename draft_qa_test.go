package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func (p reviewProject) draftInput(action string, d, body M) M {
	p.t.Helper()
	path := filepath.Join(p.root, "draft-input.json")
	must(os.WriteFile(path, asJSON(body), 0600))
	args := []string{"draft", action}
	if d != nil {
		args = append(args, str(d["draft"]), "--if-seen", str(d["stamp"]))
	}
	return obj(p.call(0, append(args, path, "--key", token("key"))...)["data"])
}

func (p reviewProject) draftAction(exit int, d M, action string, extra ...string) M {
	p.t.Helper()
	args := []string{"draft", action, str(d["draft"]), "--key", token("key"), "--if-seen", str(d["stamp"])}
	result := p.call(exit, append(args, extra...)...)
	if exit != 0 {
		return rowsOf(result["issues"])[0]
	}
	return obj(result["data"])
}

func (p reviewProject) draftPackage(base string, ops ...M) M {
	p.t.Helper()
	if ops == nil {
		ops = []M{}
	}
	return p.draftInput("new", nil, M{"base": base, "changes": ops})
}
func (p reviewProject) savePackage(d M) string {
	p.t.Helper()
	checked := p.draftAction(0, d, "check")
	result := p.draftAction(0, d, "publish", str(checked["plan"]))
	return str(result["revision"])
}
func (p reviewProject) currentRecord(id string) M {
	p.t.Helper()
	result := obj(p.call(0, "show", id)["data"])
	return obj(rowsOf(result["items"])[0]["record"])
}

func TestDraftCASAndExactCheckedInput(t *testing.T) {
	p := reviewProject{t, t.TempDir()}
	h := str(p.call(0, "init")["revision"])
	d := p.draftPackage(h, M{"op": "create", "type": "REQ", "set": M{"title": "Work in progress"}})
	if len(rowsOf(d["problems"])) == 0 {
		t.Fatal("missing fields should be reported")
	}
	p.draftAction(5, d, "check")
	next := p.draftInput("save", d, M{"changes": []M{qaRequirement("First")}})
	p.call(6, "draft", "save", str(d["draft"]), filepath.Join(p.root, "draft-input.json"), "--key", "older", "--if-seen", str(d["stamp"]))
	check := []string{"draft", "check", str(next["draft"]), "--if-seen", str(next["stamp"]), "--key", "check"}
	old := obj(p.call(0, check...)["data"])
	replay := obj(p.call(0, check...)["data"])
	for _, field := range []string{"plan", "save", "changes", "keys", "consequences"} {
		if old[field] == nil || !bytes.Equal(asJSON(old[field]), asJSON(replay[field])) {
			t.Fatalf("lost %s on check retry", field)
		}
	}
	newest := p.draftInput("save", next, M{"changes": []M{qaRequirement("Second")}})
	if p.draftAction(6, newest, "publish", str(old["plan"]))["code"] != "DRAFT_CHANGED" {
		t.Fatal("old plan still current")
	}
	p.call(6, "apply", str(old["plan"]))
	p.savePackage(newest)
	if p.currentRecord("REQ-001")["title"] != "Second" {
		t.Fatal("published another save")
	}
}

func TestBRSectionLinksDeleteAndRestore(t *testing.T) {
	p := reviewProject{t, t.TempDir()}
	h := str(p.call(0, "init")["revision"])
	item := qaRequirement("Pin")
	obj(item["set"])["related_to"] = []string{"@first", "@second"}
	incomplete := p.draftPackage(h, M{"op": "section", "action": "create", "as": "missing", "title": "No body"})
	p.draftAction(5, incomplete, "check")
	d := p.draftPackage(h,
		M{"op": "section", "action": "create", "as": "first", "title": "One", "body": "First"},
		M{"op": "section", "action": "create", "as": "second", "title": "Two", "body": "Second", "after": "@first"}, item)
	refs := arr(obj(rowsOf(d["changes"])[2]["set"])["related_to"])
	if len(rowsOf(d["problems"])) != 0 || len(refs) != 2 || refs[0] != "@first" || refs[1] != "@second" {
		t.Fatalf("draft validation changed or rejected section references: %s", asJSON(d))
	}
	plan := p.draftAction(0, d, "check")
	n := 0
	for _, change := range rowsOf(plan["changes"]) {
		if change["id"] == "BRD" {
			n++
			if len(rowsOf(change["sections"])) != 2 {
				t.Fatal("missing section changes")
			}
		}
	}
	if n != 1 || len(rowsOf(plan["changes"])) != 2 {
		t.Fatal("BRD counted twice")
	}
	h1 := str(p.draftAction(0, d, "publish", str(plan["plan"]))["revision"])
	deleteBR := M{"op": "section", "action": "delete", "id": "BR-001"}
	x := p.draftPackage(h1, deleteBR)
	if p.draftAction(5, x, "check")["code"] != "BROKEN_REF" {
		t.Fatal("dangling link")
	}
	y := p.draftInput("save", x, M{"changes": []M{deleteBR, {"op": "update", "id": "REQ-001", "set": M{"related_to": []string{"BR-002"}}}}})
	h2 := p.savePackage(y)
	z := p.draftPackage(h2, M{"op": "section", "action": "update", "id": "BR-002", "title": "Changed"},
		M{"op": "section", "action": "restore", "id": "BR-001", "from": h1})
	p.savePackage(z)
	if strings.TrimSpace(str(p.currentRecord("BR-001")["body"])) != "First" || p.currentRecord("BR-002")["title"] != "Changed" {
		t.Fatal("recovering BR lost a neighbouring change")
	}
}

func TestDraftMixedDocumentsAndFiles(t *testing.T) {
	p := reviewProject{t, t.TempDir()}
	h := str(p.call(0, "init")["revision"])
	d := p.draftPackage(h)
	raw, err := os.ReadFile("spec/review/initial-project.json")
	must(err)
	var data M
	must(json.Unmarshal(raw, &data))
	for _, op := range rowsOf(data["changes"]) {
		if path := str(op["attach"]); path != "" {
			file := filepath.Join("spec/review", path)
			uploaded := p.draftAction(0, d, "upload", file)
			op["asset_ref"] = M{"upload": uploaded["upload"]}
			delete(op, "attach")
		}
	}
	updated := p.draftInput("save", d, M{"changes": data["changes"], "reason": "First release"})
	if problems := rowsOf(updated["problems"]); len(problems) > 0 {
		t.Fatalf("valid draft links were rejected: %s", asJSON(problems))
	}
	h2 := p.savePackage(updated)
	p.call(0, "check")
	p.call(0, "show", "ART-001", "--asset")
	p.call(0, "show", "SRC-001", "--asset")
	notes := obj(p.call(0, "discussion", "show", h2)["data"])
	if rowsOf(notes["events"])[0]["reason"] != "First release" {
		t.Fatal("missing reason")
	}
	if len(rowsOf(obj(p.call(0, "history")["data"])["items"])) != 2 {
		t.Fatal("expected one new publication")
	}
}

func TestDraftCorrectionsKeepSourceAndBytes(t *testing.T) {
	for _, outcome := range []string{"publish", "reject", "comment", "discard"} {
		t.Run(outcome, func(t *testing.T) {
			p := reviewProject{t, t.TempDir()}
			h := str(p.call(0, "init")["revision"])
			d := p.draftPackage(h)
			file := filepath.Join(p.root, "design.fig")
			must(os.WriteFile(file, []byte{0, 1, 2, 3, 4}, 0600))
			u := p.draftAction(0, d, "upload", file)
			art := M{"op": "create", "type": "ART", "as": "design", "asset_ref": M{"upload": u["upload"]},
				"set": M{"title": "Design", "kind": "mockup", "file": "design.fig", "related_to": []string{"@new_req"}}}
			other := p.draftPackage(h, qaRequirement("Different draft"), art)
			p.draftAction(4, other, "check")
			first := p.draftInput("save", d, M{"changes": []M{qaRequirement("Pin"), art}})
			v := str(p.draftAction(0, first, "check")["plan"])
			p.call(0, "review", "submit", v, "--title", "Pin", "--key", "submit")
			x := obj(p.call(0, "review", "take", v, "--if-seen", p.stamp(v), "--key", "take")["data"])
			if x["source_stamp"] != p.stamp(v) {
				t.Fatal("take used pre-return stamp")
			}
			changes := rowsOf(obj(p.call(0, "draft", "show", str(x["draft"]))["data"])["changes"])
			obj(changes[0]["set"])["title"] = "Owner correction"
			edit := p.draftInput("save", x, M{"changes": changes})
			candidate := str(p.draftAction(0, edit, "check")["plan"])
			p.call(6, "apply", candidate)
			p.draftAction(6, edit, "publish", candidate)
			publish := []string{"review", "publish-edit", v, candidate, "--key", "finish", "--if-seen", p.stamp(v)}
			switch outcome {
			case "publish":
				done := p.call(0, publish...)
				if done["revision"] != p.call(0, publish...)["revision"] {
					t.Fatal("second publication")
				}
				p.call(6, "review", "decide", v, "reject", "--if-seen", p.stamp(v), "--key", "late")
			case "reject":
				p.call(0, "review", "decide", v, "reject", "--if-seen", p.stamp(v), "--key", "reject")
				p.call(6, publish...)
				if p.draftAction(6, edit, "check")["code"] != "SOURCE_CHANGED" {
					t.Fatal("old source accepted")
				}
				copy := p.draftAction(0, edit, "copy")
				if copy["source_version"] != nil {
					t.Fatal("copy retained source")
				}
				p.savePackage(copy)
			case "comment":
				p.call(0, "review", "comment", v, "--text", "Check canvas", "--if-seen", p.stamp(v), "--key", "note")
				p.call(6, publish...)
				if p.draftAction(6, edit, "check")["code"] != "SOURCE_CHANGED" {
					t.Fatal("missed discussion")
				}
				return
			case "discard":
				p.draftAction(0, edit, "discard")
				result := obj(p.call(0, "review", "show", v)["data"])
				if result["state"] != "returned" {
					t.Fatal("discard resumed the old review")
				}
				return
			}
			if p.currentRecord("REQ-001")["title"] != "Owner correction" {
				t.Fatal("wrong text")
			}
			original := obj(p.call(0, "show", "ART-001", "--asset", "--version", v)["data"])
			current := obj(p.call(0, "show", "ART-001", "--asset")["data"])
			if original["content"] != current["content"] {
				t.Fatal("original lost")
			}
		})
	}
}
