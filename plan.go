package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"go.yaml.in/yaml/v3"
	"io"
	"maps"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

func badInput(msg string) { fail(2, "BAD_INPUT", msg) }
func strict(n *yaml.Node) {
	if n.Anchor != "" || n.Alias != nil || n.Style&yaml.TaggedStyle != 0 || n.Tag == "!!merge" {
		badInput("Теги, ссылки и якоря YAML запрещены.")
	}
	if n.Tag == "!!timestamp" {
		n.Tag = "!!str"
	}
	if n.Kind == yaml.MappingNode {
		seen := map[string]bool{}
		for i := 0; i < len(n.Content); i += 2 {
			k := n.Content[i]
			if k.Tag != "!!str" || seen[k.Value] {
				badInput("Повтор или недопустимое имя поля: " + k.Value)
			}
			seen[k.Value] = true
		}
	}
	for _, c := range n.Content {
		strict(c)
	}
}

type input struct {
	base  string
	ops   []any
	files map[int][]byte
}

func readInput(file string) *input {
	var b []byte
	var e error
	dir := "."
	if file == "-" {
		b, e = io.ReadAll(os.Stdin)
	} else {
		b, e = os.ReadFile(file)
		dir = filepath.Dir(file)
	}
	must(e)
	b = bytes.TrimPrefix(b, []byte{239, 187, 191})
	if !utf8.Valid(b) || strings.EqualFold(filepath.Ext(file), ".json") && !json.Valid(b) {
		badInput("Ожидается JSON или YAML в UTF-8.")
	}
	var m M
	if json.Valid(b) {
		decoder := json.NewDecoder(bytes.NewReader(b))
		decoder.UseNumber()
		readJSONTokens(decoder)
		if e = json.Unmarshal(b, &m); e != nil {
			badInput(e.Error())
		}
	} else {
		var n yaml.Node
		parser := yaml.NewDecoder(bytes.NewReader(b))
		if e = parser.Decode(&n); e != nil {
			badInput(e.Error())
		}
		if parser.Decode(new(yaml.Node)) != io.EOF {
			badInput("Нужен один документ.")
		}
		strict(&n)
		if e = n.Decode(&m); e != nil {
			badInput(e.Error())
		}
		// Normalize numeric values for the Draft 7 validator.
		buf, e := json.Marshal(m)
		if e != nil {
			badInput(e.Error())
		}
		must(json.Unmarshal(buf, &m))
	}
	if e = validate("change", m); e != nil {
		badInput(e.Error())
	}
	in := &input{str(m["base"]), arr(m["changes"]), map[int][]byte{}}
	for i, raw := range in.ops {
		if name := str(obj(raw)["attach"]); name != "" {
			if !filepath.IsAbs(name) {
				name = filepath.Join(dir, name)
			}
			stat, e := os.Stat(name)
			if e != nil || !stat.Mode().IsRegular() {
				fail(5, "INVALID_ASSET", "Не удаётся открыть файл "+name)
			}
			b, e := os.ReadFile(name)
			must(e)
			in.files[i] = b
		}
	}
	return in
}
func (r *request) identities() map[string]int {
	rows, e := r.tx.Query("SELECT id FROM identities")
	must(e)
	defer rows.Close()
	ids := map[string]int{}
	for rows.Next() {
		var id string
		must(rows.Scan(&id))
		kind, num, _ := strings.Cut(id, "-")
		n, _ := strconv.Atoi(num)
		ids[kind] = max(ids[kind], n)
	}
	must(rows.Err())
	return ids
}
func (r *request) revSeq(rev string) int {
	if rev == "current" || rev == r.rev {
		return r.seq
	}
	var n int
	must(r.tx.QueryRow("SELECT seq FROM revisions WHERE rev=?", rev).Scan(&n))
	return n
}
func stale() {
	fail(6, "STALE_BASE", "Редакция изменилась. Прочитайте материалы и согласуйте новый план.")
}
func (r *request) prepare() M {
	indices := map[string]int{}
	defer func() {
		if x := recover(); x != nil {
			if err, ok := x.(failure); ok {
				for _, v := range err.issues {
					if i, found := indices[str(v["id"])]; found {
						v["index"] = i
					}
				}
			}
			panic(x)
		}
	}()
	in := r.input
	if in.base != r.rev {
		stale()
	}
	before := r.snapshot()
	after := maps.Clone(before)
	top := r.identities()
	named := map[string]string{}
	assigned := []M{}
	order := []string{}
	ops := map[string]string{}
	for i, v := range in.ops {
		op := obj(v)
		id := str(op["id"])
		action := str(op["op"])
		if action == "create" {
			t := str(op["type"])
			top[t]++
			id = fmt.Sprintf("%s-%03d", t, top[t])
			a := M{"index": i, "id": id}
			if alias := str(op["as"]); alias != "" {
				if named["@"+alias] != "" {
					badInput("Повторное имя " + alias)
				}
				named["@"+alias] = id
				a["as"] = alias
			}
			assigned = append(assigned, a)
		}
		if ops[id] != "" {
			badInput("Несколько операций над " + id)
		}
		order = append(order, id)
		indices[id] = i
		ops[id] = action
	}
	for i, v := range in.ops {
		op := obj(v)
		id := order[i]
		d := before[id]
		action := ops[id]
		switch action {
		case "restore":
			if d != nil {
				invalid("Запись уже существует: " + id)
			}
			d = r.at(r.revSeq(str(op["from"])))[id]
			if d == nil {
				fail(4, "NOT_FOUND", "В исходной редакции нет "+id)
			}
		case "create":
			d = &doc{fields: M{"id": id}}
		default:
			if d == nil {
				fail(4, "NOT_FOUND", "Запись не найдена: "+id)
			}
		}
		if action == "delete" {
			delete(after, id)
			continue
		}
		set := obj(op["set"])
		m := maps.Clone(d.fields)
		allowed := obj(obj(obj(schema("record")["definitions"])[typ(id)])["properties"])
		for _, k := range arr(op["unset"]) {
			field := str(k)
			if set[field] != nil {
				badInput("Одно поле в set и unset: " + field)
			}
			if allowed[field] == nil {
				fieldFailure(id, "/"+field, "")
			}
			delete(m, field)
		}
		for k, val := range set {
			if allowed[k] == nil {
				fieldFailure(id, "/"+k, "")
			}
			m[k] = val
		}
		references(set, func(field, t string) string {
			if strings.HasPrefix(t, "@") {
				if named[t] == "" {
					fieldFailure(id, field, t)
				}
				return named[t]
			}
			return t
		})
		maps.Copy(m, set)
		asset := d.asset
		if m["file"] == nil {
			asset = nil
		}
		if b, ok := in.files[i]; ok {
			if m["file"] == nil {
				fail(5, "INVALID_ASSET", "Для attach нужен file у ART или SRC.")
			}
			asset = b
		}
		after[id] = encode(m, asset)
	}
	after.sections()
	changes := diff(before, after, "")
	changed := map[string]M{}
	for _, c := range changes {
		changed[str(c["id"])] = c
	}
	qs := []string{}
	for _, id := range keys(before) {
		if typ(id) == "QST" {
			for _, f := range []string{"resolved_by", "withdrawn_by"} {
				if changed[str(before[id].fields[f])] != nil {
					qs = append(qs, id)
				}
			}
		}
	}
	func() {
		defer func() {
			if x := recover(); x != nil {
				if e, ok := x.(failure); ok {
					for _, id := range qs {
						v := issue("REVIEW_QUESTION", "Проверьте основание закрытия вопроса.")
						v["id"] = id
						e.issues = append(e.issues, v)
					}
					panic(e)
				}
				panic(x)
			}
		}()
		r.check(after)
	}()
	if len(changed) == 0 {
		fail(5, "NO_CHANGES", "План не меняет документацию.")
	}
	filtered := []M{}
	for _, id := range order {
		if c := changed[id]; c != nil {
			filtered = append(filtered, c)
		}
	}
	for _, c := range changes {
		if typ(str(c["id"])) == "BR" {
			filtered = append(filtered, c)
		}
	}
	affected := func(s snapshot) []M {
		list := []M{}
		for _, e := range s.edges() {
			if changed[str(e["source"])] != nil || changed[str(e["target"])] != nil {
				list = append(list, e)
			}
		}
		return list
	}
	plan := token("p")
	expiry := clock().UTC().Truncate(time.Second).Add(time.Hour * 24)
	preview := M{"plan": plan, "expires_at": expiry.Format(time.RFC3339), "assigned": assigned, "changes": filtered, "affected": M{"before": affected(before), "after": affected(after)}, "review_questions": qs}
	tx := r.tx
	forgetExpired(tx)
	run(tx, "INSERT INTO plans VALUES(?,?,?,1,?)", plan, r.seq, expiry.Unix(), string(asJSON(preview)))
	for _, id := range order {
		if changed[id] == nil {
			continue
		}
		if d := after[id]; d != nil {
			var assetHash any
			if d.asset != nil {
				assetHash = putBlob(tx, d.asset)
			}
			run(tx, "INSERT INTO planned_files VALUES(?,?,?,?,?,?,?)", plan, id, ops[id], docPath(id), putBlob(tx, d.raw), assetPath(id, d), assetHash)
		} else {
			run(tx, "INSERT INTO planned_files(plan_id,id,op) VALUES(?,?,'delete')", plan, id)
		}
	}
	return preview
}
func docPath(id string) string {
	if id == "BRD" {
		return "BRD.md"
	}
	if typ(id) == "GUIDE" {
		return "guide/" + id + ".md"
	}
	return strings.ToLower(typ(id)) + "/" + id + ".yaml"
}
func (r *request) openPlan(plan string) (M, snapshot) {
	return r.openChecked(plan, false)
}
func (r *request) openChecked(plan string, reviewed bool) (M, snapshot) {
	checkPlanAccess(r.tx, plan, reviewed)
	var seq, format int
	var expires int64
	var raw, base string
	e := r.tx.QueryRow("SELECT base,rev,expires_at,format,preview FROM plans JOIN revisions ON base=seq WHERE plans.plan_id=?", plan).Scan(&seq, &base, &expires, &format, &raw)
	if errors.Is(e, sql.ErrNoRows) {
		var rev string
		msg := "План не найден."
		if r.tx.QueryRow("SELECT rev FROM revisions WHERE plan_id=?", plan).Scan(&rev) == nil {
			msg = "План уже опубликован. Используйте --at " + rev + " или mnea diff."
		}
		fail(4, "PLAN_NOT_FOUND", msg)
	}
	must(e)
	if format != 1 && format != 2 {
		fail(3, "VERSION_MISMATCH", "Несовместимый формат плана.")
	}
	if !reviewed && clock().Unix() >= expires {
		fail(6, "PLAN_EXPIRED", "Срок плана истёк.")
	}
	if r.cmd == "apply" && r.rev != base {
		stale()
	}
	r.rev = base
	r.seq = seq
	var m M
	must(json.Unmarshal([]byte(raw), &m))
	s := r.snapshot()
	query := `SELECT id,op,doc,
		CASE WHEN ?1 IS NULL OR id IN (SELECT value FROM json_each(?1)) THEN asset END,
		NULL,NULL FROM planned_files WHERE plan_id=?2`
	if storageVersion(r.tx) == 2 {
		query = `SELECT p.id,p.op,d.content,a.content,p.doc_hash,a.hash
			FROM planned_files p LEFT JOIN blobs d ON d.hash=p.doc_hash
			LEFT JOIN blobs a ON a.hash=p.asset_hash AND (?1 IS NULL OR p.id IN (SELECT value FROM json_each(?1)))
			WHERE p.plan_id=?2`
	}
	rows, e := r.tx.Query(query, r.assetSelection(), plan)
	must(e)
	defer rows.Close()
	for rows.Next() {
		var id, op string
		var b, a []byte
		var docHash, assetHash sql.NullString
		must(rows.Scan(&id, &op, &b, &a, &docHash, &assetHash))
		if docHash.Valid && digest(b) != docHash.String || assetHash.Valid && digest(a) != assetHash.String {
			invalid("Повреждены байты плана для " + id)
		}
		if op == "delete" {
			delete(s, id)
		} else {
			s[id] = decode(id, b, a)
		}
	}
	must(rows.Err())
	s.sections()
	return m, s
}
func (r *request) publish(plan string) M {
	return r.publishChecked(plan, false)
}
func (r *request) publishChecked(plan string, reviewed bool) M {
	tx := r.tx
	checkPlanAccess(tx, plan, reviewed)
	var base, rev, idsJSON string
	err := tx.QueryRow("SELECT a.rev,b.rev,b.changed_ids FROM revisions a JOIN revisions b ON a.seq=b.parent WHERE b.plan_id=?", plan).Scan(&base, &rev, &idsJSON)
	if err == nil {
		r.rev = rev
		return M{"plan": plan, "base": base, "ids": json.RawMessage(idsJSON), "replayed": true}
	}
	if !errors.Is(err, sql.ErrNoRows) {
		must(err)
	}
	if !reviewed {
		checkIndependent(tx, plan)
	}
	m, s := r.openChecked(plan, reviewed)
	var head int
	must(tx.QueryRow("SELECT max(seq) FROM revisions").Scan(&head))
	if head != r.seq {
		stale()
	}
	r.check(s)
	base = r.rev
	actual := map[string]M{}
	for _, v := range diff(r.snapshot(), s, "") {
		actual[str(v["id"])] = v
	}
	ids := []string{}
	for _, v := range arr(m["changes"]) {
		id := str(obj(v)["id"])
		if !bytes.Equal(asJSON(actual[id]), asJSON(v)) {
			invalid("Содержимое плана отличается от предпросмотра.")
		}
		ids = append(ids, id)
		delete(actual, id)
	}
	if len(actual) > 0 || len(ids) == 0 {
		invalid("Нарушена целостность плана.")
	}
	rev = token("r")
	seq := r.seq + 1
	run(tx, "INSERT INTO revisions VALUES(?,?,?,?,?,?)", seq, rev, r.seq, plan, now(), string(asJSON(ids)))
	for _, id := range ids {
		run(tx, "UPDATE versions SET until=? WHERE id=? AND until IS NULL", seq, id)
	}
	for _, id := range ids {
		d := s[id]
		if d == nil {
			continue
		}
		run(tx, "INSERT OR IGNORE INTO identities VALUES(?,?)", id, seq)
		if typ(id) == "BR" {
			continue
		}
		var ah any
		if d.asset != nil {
			ah = putBlob(tx, d.asset)
		}
		run(tx, "INSERT INTO versions VALUES(?,?,NULL,?,?,?,?)", id, seq, docPath(id), putBlob(tx, d.raw), assetPath(id, d), ah)
	}
	r.seq = seq
	r.rev = rev
	r.index(s)
	if reviewed {
		run(tx, "DELETE FROM planned_files WHERE plan_id=?", plan)
	} else {
		run(tx, "DELETE FROM plans WHERE plan_id=?", plan)
	}
	forgetExpired(tx)
	checkpoint("before-commit")
	return M{"plan": plan, "base": base, "ids": ids, "replayed": false}
}
