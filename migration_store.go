package main

import (
	"database/sql"
	"database/sql/driver"
	_ "embed"
	"errors"

	"modernc.org/sqlite"
)

//go:embed spec/architecture/v2_1/migration.sql
var migrationDDL string

func init() {
	sqlite.MustRegisterDeterministicScalarFunction("mnea_sha256", 1, func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
		if args[0] == nil {
			return nil, nil
		}
		b, ok := args[0].([]byte)
		if !ok {
			return nil, errors.New("ожидаются байты документа")
		}
		return digest(b), nil
	})
}

func pinned(tx *sql.Tx, plan string) bool {
	if storageVersion(tx) != 2 {
		return false
	}
	var exists bool
	must(tx.QueryRow("SELECT EXISTS(SELECT 1 FROM reviews WHERE version=?)", plan).Scan(&exists))
	return exists
}

func checkPlanAccess(tx *sql.Tx, plan string, reviewed bool) {
	if pinned(tx, plan) != reviewed {
		if reviewed {
			fail(4, "NOT_FOUND", "Версия предложения не найдена.")
		}
		fail(6, "REVIEW_REQUIRED", "План уже передан на рассмотрение. Откройте его в разделе «Изменения».")
	}
}

func checkIndependent(tx *sql.Tx, plan string) {
	var origin sql.NullString
	var current bool
	err := tx.QueryRow(`SELECT m.origin,
		EXISTS(SELECT 1 FROM drafts d WHERE d.draft=m.draft_id AND d.save=m.draft_save
			AND d.base=p.base AND d.source_version IS NULL)
		FROM plans p LEFT JOIN plan_meta m USING(plan_id) WHERE p.plan_id=?`, plan).Scan(&origin, &current)
	if err == sql.ErrNoRows {
		return // openChecked reports a missing plan through the v1 contract.
	}
	must(err)
	switch origin.String {
	case "draft":
		if !current {
			fail(6, "DRAFT_CHANGED", "Черновик изменён или удалён. Проверьте его заново.")
		}
	case "legacy", "direct":
	case "revision", "correction":
		fail(6, "REVIEW_REQUIRED", "Исправление можно сохранить только через замену исходной версии.")
	default:
		invalid("Не удалось определить источник плана.")
	}
}

// Never delete the holder of a submitted version, regardless of its state.
// Also protect inactive intervals: old publications and drafts can share originals.
func forgetExpired(tx *sql.Tx) {
	res, err := tx.Exec("DELETE FROM plans WHERE plan_id IN (SELECT plan_id FROM temporary_plans WHERE expires_at<=?)", clock().Unix())
	must(err)
	n, err := res.RowsAffected()
	must(err)
	if n > 0 {
		pruneBlobs(tx)
	}
}

func pruneBlobs(tx *sql.Tx) {
	run(tx, `DELETE FROM blobs WHERE hash NOT IN (
		SELECT doc_hash FROM versions
		UNION ALL SELECT asset_hash FROM versions WHERE asset_hash IS NOT NULL
		UNION ALL SELECT doc_hash FROM planned_files WHERE doc_hash IS NOT NULL
		UNION ALL SELECT asset_hash FROM planned_files WHERE asset_hash IS NOT NULL
		UNION ALL SELECT hash FROM draft_files)`)
}

func putBlob(tx *sql.Tx, content []byte) string {
	hash := digest(content)
	res, err := tx.Exec("INSERT INTO blobs(hash,content) VALUES(?,?) ON CONFLICT(hash) DO NOTHING", hash, content)
	must(err)
	n, err := res.RowsAffected()
	must(err)
	if n == 0 {
		var same bool
		must(tx.QueryRow("SELECT content=? FROM blobs WHERE hash=?", content, hash).Scan(&same))
		if !same {
			invalid("Содержимое вложения не соответствует сохранённой контрольной сумме.")
		}
	}
	return hash
}
