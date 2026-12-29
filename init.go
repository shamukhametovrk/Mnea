package main

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	_ "embed"
	"encoding/hex"
	"fmt"
	"github.com/gofrs/flock"
	"math/big"
	_ "modernc.org/sqlite"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"
)

//go:embed instructions.md
var block string

const agents = "AGENTS.md"
const database = ".docs/project.sqlite"

func init()                  { block = strings.TrimSpace(strings.ReplaceAll(block, "\r\n", "\n")) }
func digest(b []byte) string { return fmt.Sprintf("%x", sha256.Sum256(b)) }
func token(prefix string) string {
	b := make([]byte, 16)
	_, e := rand.Read(b)
	must(e)
	return prefix + "_" + hex.EncodeToString(b)
}

var clock = time.Now

func now() string         { return clock().UTC().Format(time.RFC3339Nano) }
func conflict(msg string) { fail(3, "INIT_CONFLICT", msg) }
func exists(path string) bool {
	_, e := os.Lstat(path)
	if os.IsNotExist(e) {
		return false
	}
	must(e)
	return true
}
func plain(path string, dir bool) {
	info, e := os.Lstat(path)
	must(e)
	if info.Mode()&os.ModeSymlink != 0 || info.IsDir() != dir || !dir && !info.Mode().IsRegular() {
		conflict("Путь занят или является ссылкой: " + path)
	}
}
func resolve(root string, initial bool) string {
	here, e := filepath.Abs(root)
	must(e)
	here, e = filepath.EvalSymlinks(here)
	if e != nil {
		fail(3, "NO_PROJECT", "Каталог не найден: "+root)
	}
	plain(here, true)
	for p := here; ; p = filepath.Dir(p) {
		if exists(filepath.Join(p, ".docs")) {
			if initial && here != p {
				conflict("Текущая папка вложена в проект " + p + ". Для отдельного проекта укажите --root.")
			}
			return p
		}
		if root != "" || filepath.Dir(p) == p {
			break
		}
	}
	if !initial {
		fail(3, "NO_PROJECT", "Нет проекта. В его корне выполните mnea init.")
	}
	return here
}
func sqliteURI(path, mode string, write bool) string {
	path = filepath.ToSlash(path)
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	uri := url.URL{Scheme: "file", Path: path}
	q := uri.Query()
	q.Set("mode", mode)
	if write {
		q.Set("_txlock", "immediate")
	}
	for _, s := range []string{"foreign_keys(1)", "busy_timeout(5000)", "synchronous(FULL)"} {
		q.Add("_pragma", s)
	}
	uri.RawQuery = q.Encode()
	return uri.String()
}
func connect(path string, create, write bool) *sql.DB {
	mode := "rw"
	if create {
		mode = "rwc"
	}
	db, e := sql.Open("sqlite", sqliteURI(path, mode, write))
	must(e)
	db.SetMaxOpenConns(1)
	return db
}
func openStore(root string, write bool) *sql.DB {
	plain(filepath.Join(root, ".docs"), true)
	f := filepath.Join(root, database)
	if !exists(f) {
		conflict("В .docs отсутствует project.sqlite")
	}
	plain(f, false)
	handle, e := os.Open(f)
	must(e)
	defer handle.Close()
	var header [16]byte
	if _, e = handle.Read(header[:]); e != nil || string(header[:]) != "SQLite format 3\x00" {
		conflict("Файл project.sqlite не является базой проекта.")
	}
	return connect(f, false, write)
}
func storageVersion(tx *sql.Tx) int {
	var version int
	if e := tx.QueryRow("PRAGMA user_version").Scan(&version); e != nil || version == 0 {
		if e != nil && (strings.Contains(e.Error(), "SQLITE_BUSY") || strings.Contains(e.Error(), "SQLITE_LOCKED")) {
			must(e)
		}
		conflict("Нет действительной базы проекта")
	}
	if version != 1 && version != 2 {
		fail(3, "VERSION_MISMATCH", "Неподдерживаемая версия базы. Данные не изменены.")
	}
	return version
}
func (r *request) requireV2(write bool) {
	if storageVersion(r.tx) != 2 {
		fail(3, "VERSION_MISMATCH", "Проверьте обновление проекта командой mnea migrate --dry-run.")
	}
	if write {
		_, _, state := instructions(r.root)
		if state != "ok" || r.templateHash != digest([]byte(block)) {
			fail(3, "INSTRUCTIONS_REQUIRED", "Проверьте инструкции проекта командой mnea init --update-instructions --dry-run.")
		}
	}
}
func (r *request) verify(pending bool) (original, expected string) {
	storageVersion(r.tx)
	var state, hash string
	e := r.tx.QueryRow("SELECT init_state,instructions_hash,coalesce(init_original,''),coalesce(init_expected,'') FROM project WHERE singleton=1").Scan(&state, &hash, &original, &expected)
	if e != nil || state != "ready" && (!pending || state != "pending") {
		conflict("Настройка не завершена. Проверьте проект и повторите mnea init.")
	}
	if hash != digest([]byte(block)) {
		if state == "pending" {
			fail(3, "VERSION_MISMATCH", "Завершите настройку той же версией утилиты.")
		}
		if !pending && r.cmd != "migrate" {
			r.warn("TEMPLATE_CHANGED", "Доступны другие инструкции. Проверьте mnea init --update-instructions --dry-run.")
		}
	}
	r.templateHash = hash
	var alg, seq, head int
	err := r.tx.QueryRow("SELECT algorithm,seq,(SELECT max(seq) FROM revisions) FROM index_state WHERE singleton=1").Scan(&alg, &seq, &head)
	if err != nil || seq != head {
		conflict("Индекс не соответствует редакции. Проверьте резервную копию.")
	}
	if alg != 1 {
		fail(3, "VERSION_MISMATCH", "Неподдерживаемая версия индекса.")
	}
	return
}
func (r *request) selectRev(rev string) {
	var row *sql.Row
	if rev == "" || rev == "current" {
		row = r.tx.QueryRow("SELECT seq,rev FROM revisions ORDER BY seq DESC LIMIT 1")
	} else {
		row = r.tx.QueryRow("SELECT seq,rev FROM revisions WHERE rev=?", rev)
	}
	if e := row.Scan(&r.seq, &r.rev); e != nil {
		if e == sql.ErrNoRows && rev == "" {
			conflict("Нет начальной редакции")
		}
		must(e)
	}
}
func run(tx *sql.Tx, q string, args ...any) { _, e := tx.Exec(q, args...); must(e) }
func (r *request) bootstrap(from, to string) {
	dir, e := os.MkdirTemp(r.root, ".mnea-init-")
	must(e)
	defer func() {
		if exists(dir) {
			_ = os.RemoveAll(dir)
		}
	}()
	func() {
		db := connect(filepath.Join(dir, "project.sqlite"), true, true)
		defer db.Close()
		raw, e := resources.ReadFile("spec/architecture/schema.sql")
		must(e)
		_, ddl, _ := strings.Cut(string(raw), "BEGIN IMMEDIATE;")
		ddl, _, _ = strings.Cut(ddl, "COMMIT;")
		tx, e := db.Begin()
		must(e)
		defer tx.Rollback()
		run(tx, ddl)
		run(tx, migrationDDL)
		run(tx, "INSERT INTO project VALUES(1,?,'pending',?,?,?)", token("project"), digest([]byte(block)), from, to)
		r.rev = token("r")
		r.seq = 1
		body := []byte("# Описание проекта\n")
		run(tx, "INSERT INTO revisions VALUES(1,?,NULL,NULL,?,?)", r.rev, now(), `["BRD"]`)
		run(tx, "INSERT INTO identities VALUES('BRD',1)")
		run(tx, "INSERT INTO blobs VALUES(?,?)", digest(body), body)
		run(tx, "INSERT INTO versions VALUES('BRD',1,NULL,'BRD.md',?,NULL,NULL)", digest(body))
		run(tx, "INSERT INTO indexed_items(slot,id,owner,type) VALUES(1,'BRD','BRD','BRD')")
		run(tx, "INSERT INTO search(rowid,id,title,body) VALUES(1,'BRD','Описание проекта',?)", string(body))
		run(tx, "INSERT INTO index_state VALUES(1,1,1)")
		must(tx.Commit())
	}()
	checkpoint("before-init")
	dest := filepath.Join(r.root, ".docs")
	if exists(dest) {
		conflict("Каталог .docs уже занят")
	}
	must(os.Rename(dir, dest))
	checkpoint("after-init")
}
func instructions(root string) (data []byte, hash, state string) {
	p := filepath.Join(root, agents)
	if !exists(p) {
		return nil, "missing", "missing"
	}
	plain(p, false)
	b, e := os.ReadFile(p)
	must(e)
	raw, brand := managedBlock(string(b))
	state = "missing"
	if brand != "" {
		state = "modified"
		if raw != "" && strings.ReplaceAll(raw, "\r\n", "\n") == block {
			state = "ok"
		}
	}
	return b, digest(b), state
}

// Keep original byte boundaries so replacing an intact docs block cannot
// change line endings or other instructions outside it. An empty block with
// a non-empty brand signals broken, mixed or duplicate markers.
func managedBlock(s string) (raw, brand string) {
	for _, name := range []string{"mnea", "docs"} {
		prefix := "<!-- " + name + ":"
		begin, end := prefix+"begin -->", prefix+"end -->"
		if !strings.Contains(s, prefix) && !strings.Contains(s, name+":begin -->") &&
			!strings.Contains(s, name+":end -->") && !strings.Contains(s, "В этом проекте документация доступна через CLI "+name+".") {
			continue
		}
		start, stop := strings.Index(s, begin), strings.Index(s, end)
		if brand != "" || start < 0 || stop < start || strings.Count(s, prefix) != 2 ||
			strings.Count(s, name+":begin -->") != 1 || strings.Count(s, name+":end -->") != 1 {
			return "", name
		}
		after := s[stop+len(end):]
		if start > 0 && s[start-1] != '\n' && s[:start] != "\uFEFF" || after != "" && !strings.HasPrefix(after, "\n") && !strings.HasPrefix(after, "\r\n") {
			return "", name
		}
		raw, brand = s[start:stop+len(end)], name
	}
	return
}

func (r *request) storedState(b []byte, state string) string {
	if state == "missing" || state == "ok" || r.templateHash == digest([]byte(block)) {
		return state
	}
	raw, _ := managedBlock(string(b))
	if raw != "" && digest([]byte(strings.ReplaceAll(raw, "\r\n", "\n"))) == r.templateHash {
		return "ok"
	}
	return "modified"
}
func (r *request) warnings(b []byte) {
	if len(b) > 32768 {
		r.warn("INSTRUCTIONS_SIZE", "AGENTS.md превышает 32 КиБ. Codex может прочесть его не полностью.")
	}
	if i, e := os.Stat(filepath.Join(r.root, "AGENTS.override.md")); e == nil && i.Size() > 0 {
		r.warn("INSTRUCTIONS_OVERRIDE", "AGENTS.override.md может перекрыть AGENTS.md.")
	}
}
func (r *request) initProject() M {
	return r.initWithOriginal("")
}

func (r *request) initWithOriginal(expectedHash string) M {
	dry := r.has("dry-run")
	if !dry {
		// Use the same initialization lock as docs for existing projects.
		lock := flock.New(filepath.Join(os.TempDir(), "docs-init-"+digest([]byte(strings.ToLower(r.root)))+".lock"))
		ok, e := lock.TryLock()
		must(e)
		if !ok {
			fail(7, "BUSY", "Выполняется настройка этого проекта.")
		}
		defer lock.Unlock()
	}
	old, from, state := instructions(r.root)
	if expectedHash != "" && from != expectedHash {
		conflict("После переноса базы изменился AGENTS.md. Проверьте его перед обновлением.")
	}
	update := r.has("update-instructions")
	if update && (state == "missing" || !exists(filepath.Join(r.root, database))) {
		conflict("Нет настроенного проекта с блоком инструкций. Проверьте mnea init --dry-run.")
	}
	if state == "modified" && !exists(filepath.Join(r.root, ".docs")) || !utf8.Valid(old) {
		conflict("Проверьте маркеры и кодировку AGENTS.md. Исходный файл сохранён.")
	}
	next := old
	action := "unchanged"
	if state == "missing" {
		action = "append"
		sep := "\n\n"
		if from == "missing" {
			action = "create"
			sep = ""
		}
		next = []byte(string(old) + sep + block + "\n")
	}
	dbAction := "unchanged"
	to := digest(next)
	if !exists(filepath.Join(r.root, ".docs")) {
		dbAction = "create"
		if !dry {
			r.bootstrap(from, to)
		}
	}
	if dbAction != "create" || !dry {
		db := openStore(r.root, !dry)
		defer db.Close()
		tx, e := db.Begin()
		must(e)
		defer tx.Rollback()
		r.tx = tx
		original, expected := r.verify(true)
		r.requireV2(false)
		if r.storedState(old, state) == "modified" {
			conflict("Изменён блок AGENTS.md. Проверьте маркеры и содержимое.")
		}
		if raw, brand := managedBlock(string(old)); (brand == "docs" || update) && raw != "" && state != "ok" {
			// storedState verified the previous template before replacement.
			replacement := block
			if strings.Contains(raw, "\r\n") {
				replacement = strings.ReplaceAll(block, "\n", "\r\n")
			}
			next = []byte(strings.Replace(string(old), raw, replacement, 1))
			action, to = "update", digest(next)
		}
		r.selectRev("")
		if expected != "" && (from != original && from != expected || to != expected) {
			conflict("Во время настройки изменился AGENTS.md. Сохранён текущий текст.")
		}
		writeHash := (action != "unchanged" || state == "ok") && r.templateHash != digest([]byte(block))
		if dbAction == "unchanged" && (writeHash || expected != "") {
			dbAction = "update"
		}
		if !dry {
			if action != "unchanged" {
				installInstructions(r.root, from, next)
				checkpoint("after-instructions")
			}
			// A previous run may have installed the exact new block just before interruption.
			if writeHash {
				r.templateHash = digest([]byte(block))
				run(tx, "UPDATE project SET instructions_hash=?", r.templateHash)
			}
			if b, h, s := instructions(r.root); h != to || r.storedState(b, s) != "ok" {
				conflict("AGENTS.md изменился во время записи.")
			}
			if expected != "" {
				run(tx, "UPDATE project SET init_state='ready',init_original=NULL,init_expected=NULL")
			}
			must(tx.Commit())
		}
	}
	r.warnings(next)
	if action == "unchanged" && r.templateHash != digest([]byte(block)) && state != "ok" {
		r.warn("TEMPLATE_CHANGED", "Сохранён прежний блок. Для обновления используйте mnea init --update-instructions.")
	}
	return M{"root": r.root, "dry_run": dry, "files": []M{{"path": database, "action": dbAction}, {"path": agents, "action": action}}}
}
func installInstructions(root, from string, b []byte) {
	dst := filepath.Join(root, agents)
	f, e := os.CreateTemp(root, ".mnea-agents-")
	must(e)
	defer os.Remove(f.Name())
	defer f.Close()
	_, e = f.Write(b)
	must(e)
	must(f.Sync())
	must(f.Close())
	if _, h, _ := instructions(root); h != from {
		conflict("AGENTS.md изменился во время настройки.")
	}
	if from == "missing" {
		must(os.Link(f.Name(), dst))
		return
	}
	backup := f.Name() + ".bak"
	replaceFile(dst, f.Name(), backup)
	data, e := os.ReadFile(backup)
	if e != nil || digest(data) != from {
		conflict("Внешняя правка сохранена в " + backup)
	}
	must(os.Remove(backup))
}
func (r *request) status() M {
	b, _, state := instructions(r.root)
	v := storageVersion(r.tx)
	compatible := v == 2 && state == "ok" && r.templateHash == digest([]byte(block))
	capabilities := []string{"snapshots"}
	var activity int64
	if v == 2 {
		must(r.tx.QueryRow("SELECT tick FROM activity WHERE singleton=1").Scan(&activity))
		if compatible {
			capabilities = append(capabilities, "review", "workspace", "review_link", "drafts", "assets", "takeover")
		}
	}
	state = r.storedState(b, state)
	r.warnings(b)
	if state != "ok" {
		r.warn("INSTRUCTIONS", "Проверьте блок инструкций в AGENTS.md.")
	}
	var count int
	must(r.tx.QueryRow("SELECT count(*) FROM indexed_items WHERE state='open'").Scan(&count))
	var br string
	must(r.tx.QueryRow("SELECT coalesce((SELECT substr(id,4) FROM identities WHERE id LIKE 'BR-%' ORDER BY length(id) DESC,id DESC LIMIT 1),'0')").Scan(&br))
	n, valid := new(big.Int).SetString(br, 10)
	if !valid {
		invalid("Некорректный ID бизнес-требования")
	}
	return M{"root": r.root, "instructions": state, "open_questions": count, "next_br": fmt.Sprintf("BR-%03d", n.Add(n, big.NewInt(1))),
		"storage_version": v, "instructions_compatible": compatible, "capabilities": capabilities, "activity": activity}
}
