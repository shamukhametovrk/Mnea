package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"modernc.org/sqlite"
)

// A read-only connection performs the copy while another connection owns the
// writer lock. The process that owns the lock must not be the backup reader.
func copySQLite(source, dest string) {
	db, err := sql.Open("sqlite", sqliteURI(source, "ro", false))
	must(err)
	defer db.Close()
	conn, err := db.Conn(context.Background())
	must(err)
	defer conn.Close()
	must(conn.Raw(func(raw any) error {
		b, err := raw.(interface {
			NewBackup(string) (*sqlite.Backup, error)
		}).NewBackup(sqliteURI(dest, "rwc", false))
		if err != nil {
			return err
		}
		_, err = b.Step(-1)
		finish := b.Finish()
		if err != nil {
			return err
		}
		return finish
	}))
}

func integrity(tx *sql.Tx) {
	var verdict string
	must(tx.QueryRow("PRAGMA integrity_check").Scan(&verdict))
	if verdict != "ok" {
		conflict("Нарушена целостность базы. Проверьте резервную копию.")
	}
	var count int
	must(tx.QueryRow("SELECT count(*) FROM pragma_foreign_key_check").Scan(&count))
	if count != 0 {
		conflict("В базе обнаружены нарушенные ссылки.")
	}
	must(tx.QueryRow("SELECT count(*) FROM blobs WHERE hash<>mnea_sha256(content)").Scan(&count))
	if count != 0 {
		conflict("Один из файлов не совпадает со своей контрольной суммой.")
	}
}

// Fingerprint the same logical data before and after changing the representation
// of planned_files. The published revision alone does not identify a snapshot.
func migrationFingerprint(tx *sql.Tx) string {
	h := sha256.New()
	for _, name := range strings.Fields("project revisions identities versions plans index_state indexed_items edges mentions search planned_files") {
		query := "SELECT * FROM " + name + " ORDER BY rowid"
		if name == "planned_files" {
			query = "SELECT plan_id,id,op,doc_path,mnea_sha256(doc),asset_path,mnea_sha256(asset) FROM planned_files ORDER BY plan_id,id"
			if storageVersion(tx) == 2 {
				query = "SELECT plan_id,id,op,doc_path,doc_hash,asset_path,asset_hash FROM planned_files ORDER BY plan_id,id"
			}
		}
		func() {
			rows, err := tx.Query(query)
			must(err)
			defer rows.Close()
			columns, err := rows.Columns()
			must(err)
			values := make([]any, len(columns))
			ptrs := make([]any, len(columns))
			for i := range values {
				ptrs[i] = &values[i]
			}
			fmt.Fprintln(h, name)
			for rows.Next() {
				must(rows.Scan(ptrs...))
				h.Write(asJSON(values))
			}
			must(rows.Err())
		}()
	}
	return fmt.Sprintf("%x", h.Sum(nil))
}

func verifyCopy(root, fingerprint string) {
	db := openStore(root, false)
	defer db.Close()
	tx, err := db.Begin()
	must(err)
	defer tx.Rollback()
	integrity(tx)
	if storageVersion(tx) != 1 || migrationFingerprint(tx) != fingerprint {
		conflict("Резервная копия не совпадает с исходным проектом.")
	}
}

func writeBackupFile(path string, data []byte) {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	must(err)
	defer f.Close()
	_, err = f.Write(data)
	must(err)
	must(f.Sync())
	must(f.Close())
}

func fileStamp(path string) M {
	plain(path, false)
	f, err := os.Open(path)
	must(err)
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	must(err)
	return M{"bytes": n, "sha256": fmt.Sprintf("%x", h.Sum(nil))}
}

func unchangedInstructions(root, expected string) {
	if _, current, _ := instructions(root); current != expected {
		conflict("Во время переноса изменился AGENTS.md. База не обновлена.")
	}
}

func (r *request) migrationBackup(target, project, fingerprint string, raw []byte) {
	must(os.Mkdir(target, 0700))
	must(os.Mkdir(filepath.Join(target, ".docs"), 0700))
	dbPath := filepath.Join(target, database)
	file := filepath.Join(target, agents)
	copySQLite(filepath.Join(r.root, database), dbPath)
	writeBackupFile(file, raw)
	verifyCopy(target, fingerprint)
	stamp := fileStamp(file)
	if stamp["sha256"] != digest(raw) {
		conflict("В резервной копии изменился AGENTS.md.")
	}
	unchangedInstructions(r.root, digest(raw))
	manifest := M{"project": project, "revision": r.rev, "storage_version": 1,
		"verified": true, "created_at": now(), "fingerprint": fingerprint,
		"files": M{database: fileStamp(dbPath), agents: stamp}}
	writeBackupFile(filepath.Join(target, "manifest.json"), asJSON(manifest))
}

func (r *request) migrate() M {
	dry := r.has("dry-run")
	db := openStore(r.root, !dry)
	defer db.Close()
	tx, err := db.Begin()
	must(err)
	defer tx.Rollback()
	r.tx = tx
	r.verify(false)
	r.selectRev("")
	from := storageVersion(tx)
	raw, before, state := instructions(r.root)
	compatible := state == "ok" && r.templateHash == digest([]byte(block))
	state = r.storedState(raw, state)
	result := M{"from": from, "to": 2, "ready": true, "blockers": []string{},
		"instructions": state, "backup_path": nil, "dry_run": dry,
		"instructions_pending": !compatible, "changed": false, "verified": false}
	integrity(tx)
	if from == 2 {
		result["verified"] = true
		result["ready"] = compatible
		if !compatible {
			result["blockers"] = []string{"Проверьте mnea init --update-instructions --dry-run."}
		}
		return result
	}
	var project string
	must(tx.QueryRow("SELECT project_id FROM project WHERE singleton=1").Scan(&project))
	if strings.Trim(project, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-") != "" || project == "" {
		conflict("Не удалось проверить идентификатор проекта.")
	}
	parent := filepath.Dir(r.root)
	target := filepath.Join(parent, "mnea-backup-"+project+"-"+clock().UTC().Format("20060102T150405Z")+"-"+token("n"))
	result["backup_path"] = target
	var blockers []string
	if state != "ok" || !utf8.Valid(raw) {
		blockers = append(blockers, "Проверьте управляемый блок AGENTS.md перед обновлением.")
	}
	// Reserve an estimate for the copy, rollback journal and new blob pages.
	stat, err := os.Stat(filepath.Join(r.root, database))
	must(err)
	size := uint64(stat.Size())
	needed := 3*size + uint64(len(raw)) + 1024*1024
	if freeSpace(parent) < size+uint64(len(raw))+1024*1024 || freeSpace(filepath.Join(r.root, ".docs")) < needed {
		blockers = append(blockers, "Недостаточно места для резервной копии и переноса базы.")
	}
	if len(blockers) > 0 {
		if !dry {
			conflict(strings.Join(blockers, " "))
		}
		result["blockers"], result["ready"] = blockers, false
		return result
	}
	beforeData := migrationFingerprint(tx)
	if dry {
		return result
	}
	r.migrationBackup(target, project, beforeData, raw)
	checkpoint("migration-after-backup")
	run(tx, migrationDDL)
	integrity(tx)
	var missing int
	must(tx.QueryRow(`SELECT count(*) FROM plans p LEFT JOIN plan_meta m USING(plan_id)
		WHERE m.origin IS NULL OR m.origin<>'legacy'`).Scan(&missing))
	if missing != 0 || storageVersion(tx) != 2 || migrationFingerprint(tx) != beforeData {
		conflict("После переноса изменились исходные данные. Обновление отменено.")
	}
	unchangedInstructions(r.root, before)
	checkpoint("migration-before-commit")
	must(tx.Commit())
	checkpoint("migration-after-commit")
	result["changed"], result["verified"] = true, true
	if !compatible {
		result["instructions_pending"] = !r.finishInstructions(before)
		result["ready"] = result["instructions_pending"] == false
	}
	return result
}

// Updating the file after the database commits is a separate, resumable phase.
// Report the committed migration accurately even if the file changes externally.
func (r *request) finishInstructions(original string) (done bool) {
	defer func() {
		if x := recover(); x != nil {
			if f, ok := x.(failure); ok {
				r.warn("INSTRUCTIONS_PENDING", str(f.issues[0]["message"])+" Проверьте mnea init --update-instructions --dry-run.")
				return
			}
			panic(x)
		}
	}()
	init := &request{root: r.root, cmd: "init", flags: map[string][]string{"update-instructions": {"true"}, "dry-run": {"true"}}}
	init.initWithOriginal(original)
	delete(init.flags, "dry-run")
	init.initWithOriginal(original)
	return true
}
