package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Build the original physical format directly from the frozen v1 schema.
// This makes migration tests reproducible without requiring an old binary.
func migrationFixture(t *testing.T) (root, oldBlock string) {
	t.Helper()
	root = filepath.Join(t.TempDir(), "Проект #1")
	must(os.MkdirAll(filepath.Join(root, ".docs"), 0700))
	oldBlock = "<!-- mnea:begin -->\nСтарая инструкция\n<!-- mnea:end -->"
	must(os.WriteFile(filepath.Join(root, agents), []byte("Вне блока\r\n"+oldBlock+"\nПосле блока"), 0600))
	db := connect(filepath.Join(root, database), true, true)
	defer db.Close()
	raw, err := resources.ReadFile("spec/architecture/schema.sql")
	must(err)
	_, err = db.Exec(string(raw))
	must(err)
	tx, err := db.Begin()
	must(err)
	defer tx.Rollback()
	run(tx, "INSERT INTO project VALUES(1,'project_fixture','ready',?,NULL,NULL)", digest([]byte(oldBlock)))
	run(tx, `INSERT INTO revisions VALUES(1,'r_start',NULL,NULL,?,'["BRD"]')`, now())
	run(tx, "INSERT INTO identities VALUES('BRD',1)")
	body := []byte("# Notes\n")
	run(tx, "INSERT INTO blobs VALUES(?,?)", digest(body), body)
	run(tx, "INSERT INTO versions VALUES('BRD',1,NULL,'BRD.md',?,NULL,NULL)", digest(body))
	run(tx, "INSERT INTO indexed_items(slot,id,owner,type) VALUES(1,'BRD','BRD','BRD')")
	run(tx, "INSERT INTO search(rowid,id,title,body) VALUES(1,'BRD','Notes',?)", string(body))
	run(tx, "INSERT INTO index_state VALUES(1,1,1)")
	asset := bytes.Repeat([]byte{0, 1, 2, 3}, 1024)
	art := []byte("id: ART-001\nkind: mockup\ntitle: Original\nfile: first.fig\n")
	before := snapshot{"BRD": decode("BRD", body, nil)}
	after := snapshot{"BRD": before["BRD"], "ART-001": decode("ART-001", art, asset)}
	for _, id := range []string{"p_a", "p_b"} {
		exp := clock().UTC().Add(time.Hour)
		preview := M{"plan": id, "expires_at": exp.Format(time.RFC3339), "assigned": []M{},
			"changes": diff(before, after, ""), "affected": M{"before": []M{}, "after": []M{}}, "review_questions": []M{}}
		run(tx, "INSERT INTO plans VALUES(?,1,?,1,?)", id, exp.Unix(), string(asJSON(preview)))
		run(tx, "INSERT INTO planned_files VALUES(?,'ART-001','create',?,?,?,?)",
			id, docPath("ART-001"), art, assetPath("ART-001", after["ART-001"]), asset)
	}
	must(tx.Commit())
	return
}

func migrationCall(t *testing.T, root string, code int, cmd string, args ...string) M {
	t.Helper()
	out, status := (&request{cmd: cmd}).execute(append([]string{"--root", root}, args...))
	if status != code {
		t.Fatalf("%s %q expected %d: %s", cmd, args, code, asJSON(out))
	}
	return out
}

func migrationDB(root string, f func(*sql.Tx)) {
	db := openStore(root, true)
	defer db.Close()
	tx, err := db.Begin()
	must(err)
	defer tx.Rollback()
	f(tx)
	must(tx.Commit())
}

func TestMigrationRetainsBackupPlansAndReceipts(t *testing.T) {
	root, old := migrationFixture(t)
	path := filepath.Join(root, agents)
	start, err := os.ReadFile(path)
	must(err)
	dry := obj(migrationCall(t, root, 0, "migrate", "--dry-run")["data"])
	if dry["from"] != 1 || dry["ready"] != true || exists(str(dry["backup_path"])) {
		t.Fatal(dry)
	}
	migrationCall(t, root, 3, "apply", "p_a")
	migrationCall(t, root, 3, "init")
	before := migrationCall(t, root, 0, "show", "ART-001", "--plan", "p_a", "--asset")
	out := migrationCall(t, root, 0, "migrate")
	m := obj(out["data"])
	if m["changed"] != true || m["verified"] != true || m["instructions_pending"] != false || out["revision"] != "r_start" {
		t.Fatal(out)
	}
	backup := str(m["backup_path"])
	if b, err := os.ReadFile(filepath.Join(backup, agents)); err != nil || !bytes.Equal(start, b) {
		t.Fatal("instructions backup mismatch", err)
	}
	var manifest M
	b, err := os.ReadFile(filepath.Join(backup, "manifest.json"))
	must(err)
	must(json.Unmarshal(b, &manifest))
	for _, f := range []string{database, agents} {
		if !bytes.Equal(asJSON(obj(manifest["files"])[f]), asJSON(fileStamp(filepath.Join(backup, f)))) {
			t.Fatal("invalid manifest", f)
		}
	}
	for _, dir := range []string{root, backup} {
		for _, p := range []string{"p_a", "p_b"} {
			v := migrationCall(t, dir, 0, "show", "ART-001", "--plan", p, "--asset")
			if obj(before["data"])["content"] != obj(v["data"])["content"] {
				t.Fatal("lost original", p)
			}
		}
	}
	if b, err = os.ReadFile(path); err != nil || string(b) != strings.Replace(string(start), old, block, 1) {
		t.Fatal("unexpected edits outside instructions", err)
	}
	migrationDB(root, func(tx *sql.Tx) {
		var refs, originals int
		must(tx.QueryRow("SELECT count(*),count(DISTINCT asset_hash) FROM planned_files").Scan(&refs, &originals))
		if refs != 2 || originals != 1 {
			t.Fatal(refs, originals)
		}
	})
	result := migrationCall(t, root, 0, "apply", "p_a")
	if again := migrationCall(t, root, 0, "apply", "p_a"); again["revision"] != result["revision"] || again["revision"] == "r_start" {
		t.Fatal(result, again)
	}
	if repeated := obj(migrationCall(t, root, 0, "migrate")["data"]); repeated["changed"] != false {
		t.Fatal(repeated)
	}
}

func TestMigrationBlocksEditedInstructionsAndResumes(t *testing.T) {
	root, old := migrationFixture(t)
	path := filepath.Join(root, agents)
	must(os.WriteFile(path, []byte(strings.Replace(old, "Старая", "Своя", 1)), 0600))
	if obj(migrationCall(t, root, 0, "migrate", "--dry-run")["data"])["ready"] != false {
		t.Fatal("dry run ignored manual edits")
	}
	migrationCall(t, root, 3, "migrate")
	migrationDB(root, func(tx *sql.Tx) {
		if storageVersion(tx) != 1 {
			t.Fatal("migration changed schema before checking source")
		}
		// Simulate process termination immediately after the schema commits.
		run(tx, migrationDDL)
	})
	must(os.WriteFile(path, []byte(old), 0600))
	if obj(migrationCall(t, root, 0, "status")["data"])["instructions_compatible"] != false {
		t.Fatal("unexpected write access")
	}
	migrationCall(t, root, 3, "apply", "p_a")
	migrationCall(t, root, 0, "init", "--update-instructions")
	migrationCall(t, root, 0, "apply", "p_a")
}

func TestTemporaryPlanCleanupProtectsAllOwners(t *testing.T) {
	root, _ := migrationFixture(t)
	migrationCall(t, root, 0, "migrate")
	migrationDB(root, func(tx *sql.Tx) {
		run(tx, "INSERT INTO proposals VALUES('q','Review')")
		run(tx, "UPDATE plan_meta SET origin='direct',operations='[]',item_keys='{}' WHERE plan_id='p_a'")
		run(tx, "INSERT INTO reviews(version,proposal,number,state) VALUES('p_a','q',1,'rejected')")
		run(tx, "UPDATE plans SET expires_at=?", clock().Add(-time.Hour).Unix())
		run(tx, "INSERT INTO drafts VALUES('d',1,1,NULL,NULL,'[]',NULL)")
		other := putBlob(tx, []byte("unsaved upload"))
		run(tx, "INSERT INTO draft_files VALUES('u','d',?)", other)
		forgetExpired(tx)
		var plans, uploads int
		must(tx.QueryRow("SELECT count(*) FROM plans").Scan(&plans))
		must(tx.QueryRow("SELECT count(*) FROM blobs WHERE hash=?", other).Scan(&uploads))
		if plans != 1 || !pinned(tx, "p_a") || uploads != 1 {
			t.Fatal(plans, uploads)
		}
		run(tx, "DELETE FROM drafts WHERE draft='d'")
		pruneBlobs(tx)
		must(tx.QueryRow("SELECT count(*) FROM blobs WHERE hash=?", other).Scan(&uploads))
		if uploads != 0 {
			t.Fatal("unreferenced upload survived")
		}
	})
	migrationCall(t, root, 6, "apply", "p_a")
	migrationCall(t, root, 6, "plan", "--show", "p_a")
	migrationCall(t, root, 0, "show", "ART-001", "--version", "p_a", "--asset")
}
