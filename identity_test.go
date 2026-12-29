package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSnapshotIdentityAndRetiredAliases(t *testing.T) {
	p := reviewProject{t, t.TempDir()}
	base := str(p.call(0, "init")["revision"])
	a, b := qaRequirement("Pin"), qaRequirement("List")
	b["as"] = "list"
	first := p.plan(base, "", "", a, b)
	other := p.plan(base, "", "", qaRequirement("Export"))
	changes := rowsOf(obj(p.call(0, "diff", "plan:"+first, "plan:"+other)["data"])["changes"])
	if len(changes) != 3 {
		t.Fatal(changes)
	}
	for _, c := range changes {
		if c["op"] == "update" {
			t.Fatal("mixed unrelated provisional ids")
		}
	}
	p.call(0, "review", "submit", first, "--title", "Pin", "--key", "k1")
	head := str(p.call(0, "apply", other)["revision"])
	reject := func(v, code string, ops ...M) {
		file := filepath.Join(p.root, "retry.json")
		must(os.WriteFile(file, asJSON(M{"v": 2, "base": head, "changes": ops}), 0600))
		result := p.call(5, "plan", file, "--from-version", v, "--if-seen", p.stamp(v), "--key", token("k"))
		if rowsOf(result["issues"])[0]["code"] != code {
			t.Fatal(result)
		}
	}
	for _, op := range []string{"update", "delete"} {
		reject(first, "AMBIGUOUS_TARGET", M{"op": op, "id": "REQ-001", "set": a["set"]})
	}
	reject(first, "AMBIGUOUS_TARGET", M{"op": "create", "type": "GUIDE", "set": M{"title": "Guide", "body": "Pin", "related_to": []string{"REQ-001"}}})
	second := p.plan(head, first, p.stamp(first), b)
	p.call(0, "review", "replace", first, second, "--key", "k2", "--if-seen", p.stamp(first))
	reject(second, "RETIRED_KEY", qaRequirement("Archive"), b)
}

func TestBRMovesAndUnchangedSection(t *testing.T) {
	p := reviewProject{t, t.TempDir()}
	h := str(p.call(0, "init")["revision"])
	body := "# Test\n\n## BR-001. First\n\n    indented\n\n## BR-002. Second\n\nBody\n"
	first := p.plan(h, "", "", M{"op": "update", "id": "BRD", "set": M{"body": body}})
	h = str(p.call(0, "apply", first)["revision"])
	d := p.draftPackage(h, M{"op": "section", "action": "update", "id": "BR-001"}, qaRequirement("Pin"))
	h = p.savePackage(d)
	if p.currentRecord("BRD")["body"] != body {
		t.Fatal("unrelated edit rewrote BRD")
	}
	move := p.draftPackage(h, M{"op": "section", "action": "update", "id": "BR-001", "after": "BR-002"})
	p.savePackage(move)
	if got := str(p.currentRecord("BRD")["body"]); got != "# Test\n\n## BR-002. Second\n\nBody\n\n## BR-001. First\n\n    indented\n\n" {
		t.Fatalf("move: %q", got)
	}
}

func TestVersionDiffResolvesEndpoints(t *testing.T) {
	p := reviewProject{t, t.TempDir()}
	base := str(p.call(0, "init")["revision"])
	a, b := qaRequirement("Pin"), qaRequirement("Archive")
	b["as"] = "archive"
	guide := func(target string) M {
		return M{"op": "create", "type": "GUIDE", "as": "guide", "set": M{"title": "Manual", "body": "Read", "related_to": []string{target}}}
	}
	v1 := p.plan(base, "", "", a, b, guide("@new_req"))
	p.call(0, "review", "submit", v1, "--title", "Pin", "--key", "submit")
	same := p.plan(base, v1, p.stamp(v1), b, a, guide("@new_req"))
	// A replacement has its own namespace only after submission.
	p.call(0, "review", "replace", v1, same, "--if-seen", p.stamp(v1), "--key", "replace")
	compare := func(other string) []M {
		data := obj(p.call(0, "diff", "version:"+v1, "version:"+other)["data"])
		return rowsOf(data["changes"])
	}
	if diff := compare(same); len(diff) != 0 {
		t.Fatal("numbering changed meaning", diff)
	}
	v3 := p.plan(base, same, p.stamp(same), b, a, guide("@archive"))
	p.call(0, "review", "replace", same, v3, "--if-seen", p.stamp(same), "--key", "replace2")
	changes := compare(v3)
	if len(changes) != 1 || changes[0]["id"] != "GUIDE-001" || rowsOf(changes[0]["fields"])[0]["field"] != "related_to" {
		t.Fatal(changes)
	}
}
