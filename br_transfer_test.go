package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestMarkdownDoesNotOverwriteReusedSection(t *testing.T) {
	p := reviewProject{t, t.TempDir()}
	h := str(p.call(0, "init")["revision"])
	replace := func(title string) M {
		return M{"op": "update", "id": "BRD", "set": M{"body": "# Notes\n\n## BR-001. " + title + "\n\nDetails\n"}}
	}
	first := p.plan(h, "", "", replace("Pin"))
	p.call(0, "review", "submit", first, "--title", "Pin", "--key", "submit")
	archive := p.plan(h, "", "", replace("Archive"), M{"op": "create", "type": "GUIDE", "set": M{"title": "Archive help", "body": "Archive a note", "related_to": []string{"BR-001"}}})
	h = str(p.call(0, "apply", archive)["revision"])
	file := filepath.Join(p.root, "replacement.json")
	must(os.WriteFile(file, asJSON(M{"v": 2, "base": h, "changes": []M{replace("Pin")}}), 0600))
	result := p.call(5, "plan", file, "--from-version", first, "--if-seen", p.stamp(first), "--key", "replace")
	if rowsOf(result["issues"])[0]["code"] != "AMBIGUOUS_TARGET" {
		t.Fatal(result)
	}
	if p.currentRecord("BR-001")["title"] != "Archive" {
		t.Fatal("overwrote the referenced section")
	}
}
