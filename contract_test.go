package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func checkCall(t *testing.T, root string, code int, cmd string, args ...string) M {
	t.Helper()
	r := &request{cmd: cmd}
	out, rc := r.execute(append([]string{"--root", root}, args...))
	var normalized M
	must(json.Unmarshal(asJSON(out), &normalized))
	if code != rc {
		t.Fatalf("%s %q: got %d, expected %d: %s", cmd, args, rc, code, asJSON(out))
	}
	if err := validate("response", normalized); err != nil {
		t.Fatalf("%s: %v\n%s", cmd, err, asJSON(out))
	}
	if cmd == "show" && rc == 0 {
		for _, v := range arr(obj(normalized["data"])["items"]) {
			if err := validate("record", obj(v)["record"]); err != nil {
				t.Fatal(err)
			}
		}
	}
	return normalized
}
func TestContract(t *testing.T) {
	root := t.TempDir()
	for _, kind := range strings.Fields("record change response BRD BR REQ UC BRL TERM SRC ART ARCH GUIDE QST") {
		checkCall(t, root, 0, "schema", kind)
		_ = validate(kind, M{})
	}
	checkCall(t, root, 3, "status")
	checkCall(t, root, 0, "init", "--dry-run")
	rev := str(checkCall(t, root, 0, "init")["revision"])
	checkCall(t, root, 0, "status")
	checkCall(t, root, 0, "show", "BRD")
	b, e := os.ReadFile("spec/review/initial-project.json")
	must(e)
	folder, e := filepath.Abs("spec/examples")
	must(e)
	tmp := filepath.Join(t.TempDir(), "data.json")
	input := strings.ReplaceAll(strings.ReplaceAll(string(b), "r_from_status", rev), "../examples/", filepath.ToSlash(folder)+"/")
	must(os.WriteFile(tmp, []byte(input), 0600))
	preview := obj(checkCall(t, root, 0, "plan", tmp)["data"])
	p := str(preview["plan"])
	checkAssetProjection(t, root, p)
	checkCall(t, root, 0, "plan", "--show", p)
	checkCall(t, root, 0, "show", "ART-001", "--plan", p, "--asset")
	previewItems := arr(obj(checkCall(t, root, 0, "show", "REQ-001", "GUIDE-001", "--context", "--plan", p)["data"])["items"])
	graph := obj(obj(previewItems[0])["context"])
	if len(arr(graph["nodes"])) != 6 || len(arr(graph["edges"])) != 5 || len(arr(obj(obj(previewItems[1])["context"])["nodes"])) != 1 {
		t.Fatal(previewItems)
	}
	checkCall(t, root, 2, "show", "ART-001", "--context", "--asset")
	checkCall(t, root, 4, "show", "REQ-001")
	published := str(checkCall(t, root, 0, "apply", p)["revision"])
	checkAssetProjection(t, root, "")
	result := checkCall(t, root, 0, "show", "REQ-001", "--at", published, "--context")
	item := obj(arr(obj(result["data"])["items"])[0])
	trace := checkCall(t, root, 0, "trace", "REQ-001", "--at", published)
	if string(asJSON(item["context"])) != string(asJSON(trace["data"])) || string(asJSON(item)) != string(asJSON(previewItems[0])) {
		t.Fatal(item, trace)
	}
	checkCall(t, root, 0, "apply", p)
	checkCall(t, root, 6, "plan", tmp)
	checkCall(t, root, 0, "check")
	checkCall(t, root, 0, "history")
	checkCall(t, root, 0, "diff", rev, "current")
	checkCall(t, root, 0, "show", "BRD", "REQ-001", "QST-001", "UC-001", "BRL-001", "TERM-001", "SRC-001", "ARCH-001", "ART-001", "GUIDE-001")
	checkCall(t, root, 0, "trace", "TERM-001", "--mentions")
	checkCall(t, root, 0, "trace", "REQ-001", "--depth", "2")
	checkCall(t, root, 0, "find", "холст", "--limit", "1")
	checkCall(t, root, 2, "trace", "REQ-001", "--mentions")
}
func checkAssetProjection(t *testing.T, root, plan string) {
	t.Helper()
	db := openStore(root, false)
	defer db.Close()
	tx, err := db.Begin()
	must(err)
	defer tx.Rollback()
	for _, test := range []struct {
		cmd, id       string
		records, want bool
	}{
		{"show", "ARCH-003", false, false},
		{"show", "ART-001", true, false},
		{"find", "", false, false},
		{"show", "ART-001", false, true},
	} {
		r := &request{cmd: test.cmd, tx: tx, recordsOnly: test.records}
		if test.id != "" {
			r.args = []string{test.id}
		}
		r.selectRev("")
		var s snapshot
		if plan != "" {
			_, s = r.openPlan(plan)
		} else {
			s = r.snapshot()
		}
		if (s["ART-001"].asset != nil) != test.want || s["SRC-001"].asset != nil {
			t.Fatalf("unexpected originals in %s %s, records=%t draft=%t", test.cmd, test.id, test.records, plan != "")
		}
	}
}

func TestSourceEncoding(t *testing.T) {
	root := t.TempDir()
	rev := str(checkCall(t, root, 0, "init")["revision"])
	delta := filepath.Join(root, "delta.yaml")
	plan := func(body string, code int) M {
		must(os.WriteFile(delta, []byte(strings.ReplaceAll(body, "REV", rev)), 0600))
		return checkCall(t, root, code, "plan", delta)
	}
	v := plan(`{"v":1,"base":"REV","changes":[{"op":"create","type":"BRL","set":{"title":"\ud83d\ude0a","rule":"one"}}]}`, 0)
	if !strings.Contains(string(asJSON(v)), "😊") {
		t.Fatal(v)
	}
	v = plan("v: 1\nbase: REV\nchanges:\n - op: create\n   type: BRL\n   set:\n     title: 2026-12-31\n     rule: check\n", 0)
	if strings.Contains(string(asJSON(v)), "T00:00:00") {
		t.Fatal(v)
	}
	plan(`{"v":1,"base":"REV","changes":[{"op":"create","type":"BRL","set":{"title":"a","title":"b","rule":"test"}}]}`, 2)
}
func TestLegacyInstructions(t *testing.T) {
	root := t.TempDir()
	current := block
	defer func() { block = current }()
	block = "<!-- docs:begin -->\nВ этом проекте документация доступна через CLI docs.\nВыполни docs status --json.\n<!-- docs:end -->"
	rev := checkCall(t, root, 0, "init")["revision"]
	path := filepath.Join(root, agents)
	before, after := "Мои настройки\n\r\n", "\r\n\r\nДругой раздел\n"
	legacy := before + strings.ReplaceAll(block, "\n", "\r\n") + after
	block = current
	write := func(data string) { must(os.WriteFile(path, []byte(data), 0600)) }
	expect := func(data string) {
		t.Helper()
		got, err := os.ReadFile(path)
		must(err)
		if string(got) != data {
			t.Fatalf("unexpected AGENTS.md: %q", got)
		}
	}
	for _, bad := range []string{
		legacy + current, legacy + legacy,
		strings.Replace(legacy, "docs status", "custom status", 1),
		strings.Replace(legacy, "docs:end", "mnea:end", 1),
		strings.Replace(legacy, "<!-- docs:begin -->", "", 1),
	} {
		write(bad)
		checkCall(t, root, 3, "init", "--dry-run")
		checkCall(t, root, 3, "init")
		expect(bad)
	}
	write(legacy)
	if obj(checkCall(t, root, 0, "status")["data"])["instructions"] != "ok" {
		t.Fatal("intact legacy template")
	}
	expect(legacy)
	dry := checkCall(t, root, 0, "init", "--dry-run")
	files := arr(obj(dry["data"])["files"])
	if obj(files[0])["action"] != "update" || obj(files[1])["action"] != "update" {
		t.Fatal(files)
	}
	expect(legacy)
	done := checkCall(t, root, 0, "init")
	if len(arr(done["issues"])) != 0 {
		t.Fatal(done)
	}
	if done["revision"] != rev || string(asJSON(obj(done["data"])["files"])) != string(asJSON(files)) {
		t.Fatal(done)
	}
	next := before + strings.ReplaceAll(current, "\n", "\r\n") + after
	expect(next)
	if v := checkCall(t, root, 0, "status"); len(arr(v["issues"])) != 0 {
		t.Fatal(v)
	}
	if v := checkCall(t, root, 0, "init"); obj(arr(obj(v["data"])["files"])[1])["action"] != "unchanged" {
		t.Fatal(v)
	}
	expect(next)
}

func TestUpdateInstructions(t *testing.T) {
	root := t.TempDir()
	const flag = "--update-instructions"
	checkCall(t, root, 3, "init", flag)
	old := block
	defer func() { block = old }()
	rev := checkCall(t, root, 0, "init")["revision"]
	block = strings.Replace(old, "В этом проекте", "В новом проекте", 1)
	file := filepath.Join(root, agents)
	original := "\uFEFF" + strings.ReplaceAll(old, "\n", "\r\n") + "\r\nПосле"
	read := func() string { b, e := os.ReadFile(file); must(e); return string(b) }
	for _, invalid := range []string{"Мой текст", original + "\n" + old, strings.Replace(original, "В этом", "Сбой", 1)} {
		must(os.WriteFile(file, []byte(invalid), 0600))
		checkCall(t, root, 3, "init", flag)
		if read() != invalid {
			t.Fatal("overwrote manual edit")
		}
	}
	must(os.WriteFile(file, []byte(original), 0600))
	for _, dry := range []bool{true, false} {
		args := []string{flag}
		if dry {
			args = append(args, "--dry-run")
		}
		v := checkCall(t, root, 0, "init", args...)
		if v["revision"] != rev || obj(arr(obj(v["data"])["files"])[1])["action"] != "update" {
			t.Fatal(v)
		}
		if dry && read() != original {
			t.Fatal("dry run wrote instructions")
		}
	}
	checkCall(t, root, 0, "init", flag)
	if read() != strings.Replace(original, "В этом проекте", "В новом проекте", 1) || len(arr(checkCall(t, root, 0, "status")["issues"])) != 0 {
		t.Fatal("template mismatch")
	}
}

func TestCompatibleTemplate(t *testing.T) {
	root := t.TempDir()
	old := block
	defer func() { block = old }()
	checkCall(t, root, 0, "init")
	block = strings.Replace(old, "Начни", "Начинай", 1)
	if block == old {
		block = strings.Replace(old, "В этом проекте", "В текущем проекте", 1)
	}
	for _, cmd := range []string{"status", "init", "show"} {
		var args []string
		if cmd == "show" {
			args = []string{"BRD"}
		}
		result := checkCall(t, root, 0, cmd, args...)
		if !strings.Contains(string(asJSON(result["issues"])), "TEMPLATE_CHANGED") {
			t.Fatal(result)
		}
		if cmd == "status" && obj(result["data"])["instructions"] != "ok" {
			t.Fatal(result)
		}
	}
	b, e := os.ReadFile(filepath.Join(root, "AGENTS.md"))
	must(e)
	if strings.TrimSpace(string(b)) != old {
		t.Fatal("init replaced an intact older template")
	}
	// Simulate a crash between writing the new file and updating the template hash.
	must(os.WriteFile(filepath.Join(root, "AGENTS.md"), []byte(block+"\n"), 0600))
	checkCall(t, root, 0, "init")
	if v := checkCall(t, root, 0, "status"); len(arr(v["issues"])) != 0 {
		t.Fatal(v)
	}
}
func TestConcurrentPublish(t *testing.T) {
	root := t.TempDir()
	rev := str(checkCall(t, root, 0, "init")["revision"])
	ids := []string{}
	for _, name := range []string{"one", "two"} {
		p := filepath.Join(root, name+".json")
		must(os.WriteFile(p, asJSON(M{"v": 1, "base": rev, "changes": []M{{"op": "update", "id": "BRD", "set": M{"body": "# " + name}}}}), 0600))
		ids = append(ids, str(obj(checkCall(t, root, 0, "plan", p)["data"])["plan"]))
	}
	done := make(chan int, 2)
	for _, id := range ids {
		go func() { r := &request{cmd: "apply"}; _, code := r.execute([]string{"--root", root, id}); done <- code }()
	}
	select {
	case a := <-done:
		results := []int{a, <-done}
		slices.Sort(results)
		if !slices.Equal(results, []int{0, 6}) {
			t.Fatal(results)
		}
	case <-time.After(12 * time.Second):
		t.Fatal("publication timed out")
	}
}
