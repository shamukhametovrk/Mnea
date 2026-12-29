package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

type planOrigin struct {
	kind, draft, source, stamp, reason string
	save                               int
}

func replacementFile(file string) (M, map[int][]byte) {
	body := jsonBody(file)
	if body["v"] != float64(2) {
		badRequest("Для новой версии нужен JSON v2.")
	}
	delete(body, "v")
	files := map[int][]byte{}
	for i, x := range arr(body["changes"]) {
		if path := str(obj(x)["attach"]); path != "" {
			if !filepath.IsAbs(path) {
				path = filepath.Join(filepath.Dir(file), path)
			}
			data, e := os.ReadFile(path)
			must(e)
			files[i] = data
			obj(x)["attach"] = "file"
		}
	}
	return body, files
}
func copyOperations(ops []any) []any { var c []any; must(json.Unmarshal(asJSON(ops), &c)); return c }
func nameNew(ops []any) {
	used := map[string]bool{}
	for _, raw := range ops {
		if name := str(obj(raw)["as"]); name != "" {
			if used[name] {
				badRequest("Повторное имя " + name)
			}
			used[name] = true
		}
	}
	for _, raw := range ops {
		m := obj(raw)
		if m == nil {
			badRequest("Нужна операция.")
		}
		if (m["op"] == "create" || m["op"] == "section" && m["action"] == "create") && m["as"] == nil {
			m["as"] = token("new")
		}
	}
}
func (r *request) planSource(id string) M {
	var ops, refs, base string
	must(r.tx.QueryRow(`SELECT operations,item_keys,b.rev FROM plan_meta m JOIN plans p USING(plan_id) JOIN revisions b ON b.seq=p.base JOIN reviews v ON v.version=p.plan_id WHERE m.plan_id=?`, id).Scan(&ops, &refs, &base))
	var changes []any
	var mapping M
	must(json.Unmarshal([]byte(ops), &changes))
	must(json.Unmarshal([]byte(refs), &mapping))
	return M{"base": base, "changes": changes, "keys": mapping}
}
func (r *request) sourceFile(src, key string) []byte {
	actual := str(obj(r.planSource(src)["keys"])[key])
	if actual == "" {
		fail(5, "INVALID_ASSET", "Нет исходного файла.")
	}
	q := *r
	q.cmd = "show"
	q.args = []string{actual}
	q.readVersion(src)
	d := q.snapshot()[actual]
	if d == nil || d.asset == nil {
		fail(5, "INVALID_ASSET", "Нет исходного файла.")
	}
	return d.asset
}
func (r *request) fileUpload(id, key string) []byte {
	var b []byte
	must(r.tx.QueryRow("SELECT content FROM draft_files JOIN blobs USING(hash) WHERE draft=? AND upload=?", id, key).Scan(&b))
	return b
}
func (r *request) preparePackage(in *input, p planOrigin) M {
	if in.base != r.rev {
		stale()
	}
	original := copyOperations(in.ops)
	nameNew(original)
	normalized := copyOperations(original)
	processed := &input{base: in.base, files: map[int][]byte{}}
	refs := M{}
	sourceKeys := M{}
	if p.source != "" {
		sourceKeys = obj(r.planSource(p.source)["keys"])
		r.validateTransfer(normalized, sourceKeys, p.source)
		for _, op := range original {
			delete(obj(op), "confirmed_targets")
		}
	}
	sections := []M{}
	for i, x := range normalized {
		op := obj(x)
		if op["op"] == "section" {
			sections = append(sections, op)
			continue
		}
		if key := str(op["as"]); key != "" {
			if id := str(sourceKeys["@"+key]); id != "" && typ(id) != str(op["type"]) {
				invalid("У исходного имени изменился вид записи.")
			}
		}
		if src := obj(op["asset_ref"]); src != nil {
			if op["attach"] != nil || len(src) != 1 {
				invalid("Укажите одно вложение.")
			}
			switch {
			case src["upload"] != nil && p.draft != "":
				in.files[i] = r.fileUpload(p.draft, str(src["upload"]))
			case src["item"] != nil && p.source != "":
				in.files[i] = r.sourceFile(p.source, str(src["item"]))
			default:
				invalid("Нет источника вложения.")
			}
			delete(op, "asset_ref")
			op["attach"] = "file"
		}
		if data, ok := in.files[i]; ok {
			if len(data) == 0 {
				fail(5, "INVALID_ASSET", "Файл пуст.")
			}
			processed.files[len(processed.ops)] = data
			raw := obj(original[i])
			delete(raw, "attach")
			key := str(raw["id"])
			if raw["as"] != nil {
				key = "@" + str(raw["as"])
			}
			raw["asset_ref"] = M{"item": key}
		} else if op["attach"] != nil {
			badRequest("Сначала загрузите вложение.")
		}
		if p.kind == "direct" && obj(in.ops[i])["as"] == nil {
			delete(op, "as")
		}
		processed.ops = append(processed.ops, op)
	}

	if len(sections) > 0 {
		r.mergeSections(processed, sections, refs)
	}
	if e := validate("change", M{"v": float64(1), "base": in.base, "changes": processed.ops}); e != nil {
		fail(5, "INVALID_RECORD", e.Error())
	}
	r.input = processed
	m := r.prepare()
	for _, item := range rowsOf(m["assigned"]) {
		name := str(item["as"])
		if name == "" && p.kind == "direct" {
			name = str(obj(original[item["index"].(int)])["as"])
		}
		refs["@"+name] = item["id"]
	}
	// Markdown edits may introduce BR addresses without section operations.
	// Keep those identities apart from occupied numbers in a later proposal.
	for _, c := range rowsOf(m["changes"]) {
		id := str(c["id"])
		if typ(id) != "BR" {
			continue
		}
		var old bool
		must(r.tx.QueryRow("SELECT EXISTS(SELECT 1 FROM identities WHERE id=?)", id).Scan(&old))
		if old {
			continue
		}
		named := false
		for _, value := range refs {
			if value == id {
				named = true
				break
			}
		}
		if !named {
			refs["@section:"+id] = id
		}
	}
	for _, v := range original {
		if id := str(obj(v)["id"]); id != "" {
			refs[id] = id
		}
	}
	var save any
	if p.save > 0 {
		save = p.save
	}
	run(r.tx, `INSERT INTO plan_meta(plan_id,origin,draft_id,draft_save,source_version,source_stamp,operations,item_keys,reason)
 VALUES(?,?,?,?,?,?,?,?,?)`, m["plan"], p.kind, nullable(p.draft), save, nullable(p.source), nullable(p.stamp), string(asJSON(original)), string(asJSON(refs)), nullable(p.reason))
	if p.kind == "direct" {
		return m
	}
	m["keys"] = refs
	m["base"] = in.base
	if p.source != "" {
		m["source_version"] = p.source
		m["source_stamp"] = p.stamp
	}
	return m
}
func (r *request) validateTransfer(ops []any, refs M, source string) {
	retired := map[string]bool{}
	rows, err := r.tx.Query(`SELECT distinct k.key FROM reviews r JOIN plan_meta m ON m.plan_id=r.version, json_each(m.item_keys) k
 WHERE r.proposal=(SELECT proposal FROM reviews WHERE version=?) AND k.key LIKE '@%'`, source)
	must(err)
	defer rows.Close()
	for rows.Next() {
		var key string
		must(rows.Scan(&key))
		if refs[key] == nil {
			retired[key] = true
		}
	}
	must(rows.Err())
	occupied := map[string]bool{}
	var current snapshot
	for k, v := range refs {
		if strings.HasPrefix(k, "@") {
			if strings.HasPrefix(k, "@section:") {
				if current == nil {
					current = r.snapshot()
				}
				if current[str(v)] == nil {
					continue
				}
			}
			occupied[str(v)] = true
		}
	}
	for i, x := range ops {
		m := obj(x)
		if name := str(m["as"]); name != "" {
			if retired["@"+name] {
				fail(5, "RETIRED_KEY", "Выберите новое локальное имя для записи.")
			}
			if mapped := str(refs["@"+name]); mapped != "" && m["op"] == "section" && typ(mapped) != "BR" {
				invalid("Этот ключ относится к другой записи.")
			}
		}
		allow := arr(m["confirmed_targets"])
		delete(m, "confirmed_targets")
		verify := func(field, t string) string {
			if !occupied[t] {
				return t
			}
			for _, x := range allow {
				if obj(x)["field"] == field && obj(x)["id"] == t {
					return t
				}
			}
			fail(5, "AMBIGUOUS_TARGET", fmt.Sprintf("Операция %d, %s. Уточните адресата %s или укажите локальное имя.", i, field, t))
			return t
		}
		if m["id"] == "BRD" {
			if current == nil {
				current = r.snapshot()
			}
			if text, ok := obj(m["set"])["body"].(string); ok {
				incoming := snapshot{"BRD": encode(M{"id": "BRD", "body": text}, nil)}
				incoming.sections()
				for _, id := range keys(occupied) {
					if typ(id) == "BR" && current[id] != nil && string(asJSON(current.record(id))) != string(asJSON(incoming.record(id))) {
						verify("/set/body/"+id, id)
					}
				}
			}
		}
		verify("/id", str(m["id"]))
		verify("/after", str(m["after"]))
		references(obj(m["set"]), verify)
	}
}
func confirmed(ops, targets []any) {
	for _, v := range targets {
		m := obj(v)
		f, ok := m["index"].(float64)
		i := int(f)
		if !ok || float64(i) != f || i < 0 || i >= len(ops) || obj(ops[i]) == nil || str(m["field"]) == "" || str(m["id"]) == "" {
			badRequest("Неверное подтверждение адресата.")
		}
		op := obj(ops[i])
		op["confirmed_targets"] = append(arr(op["confirmed_targets"]), m)
	}
}

func (r *request) directPublish(plan string) M {
	var draft, reason sql.NullString
	err := r.tx.QueryRow("SELECT draft_id,reason FROM plan_meta WHERE plan_id=?", plan).Scan(&draft, &reason)
	if err != sql.ErrNoRows {
		must(err)
	}
	m := r.publish(plan)
	if m["replayed"] != true {
		if draft.Valid {
			r.consumeDraft(draft.String)
		}
		r.event("", r.seq, "publish", M{"reason": reason.String})
		r.tick()
	}
	return m
}
func (r *request) consumeDraft(id string) {
	run(r.tx, "DELETE FROM drafts WHERE draft=?", id)
	run(r.tx, "DELETE FROM plans WHERE plan_id IN (SELECT plan_id FROM plan_meta JOIN temporary_plans USING(plan_id) WHERE draft_id=?)", id)
	pruneBlobs(r.tx)
}
func (r *request) event(id string, seq int, action string, details M) {
	var revision any
	if seq > 0 {
		revision = seq
	}
	channel := "cli"
	if r.op != nil {
		channel = r.op.channel
	}
	run(r.tx, "INSERT INTO events(version,seq,action,channel,details,created_at) VALUES(?,?,?,?,?,?)", nullable(id), revision, action, channel, string(asJSON(details)), now())
}

type brSpan struct {
	start, body, end, level int
	title                   string
}

func sectionAt(body, id string) *brSpan {
	var s *brSpan
	headings([]byte(body), func(level, start, end int, name string) {
		if s != nil {
			if level <= s.level && s.end == len(body) {
				s.end = start
			}
			return
		}
		if m := brHeading.FindStringSubmatch(name); level > 1 && m != nil && m[1] == id {
			s = &brSpan{start, end, len(body), level, m[2]}
		}
	})
	return s
}
func (r *request) mergeSections(in *input, ops []M, aliases M) {
	for _, raw := range in.ops {
		if obj(raw)["id"] == "BRD" {
			invalid("Не смешивайте изменение документа и его разделов.")
		}
	}
	b := string(r.snapshot()["BRD"].raw)
	next := r.identities()["BR"]
	for _, op := range ops {
		checkFields(op, "op action as id title body after from")
		id, action := str(op["id"]), str(op["action"])
		if action == "create" {
			if _, ok := op["body"].(string); !ok {
				invalid("Укажите текст нового раздела.")
			}
			if str(op["as"]) == "" || id != "" {
				invalid("Укажите имя нового раздела.")
			}
			next++
			id = fmt.Sprintf("BR-%03d", next)
			aliases["@"+str(op["as"])] = id
		} else if typ(id) != "BR" {
			invalid("Укажите номер раздела.")
		}
		current := sectionAt(b, id)
		pos, end, level := len(b), len(b), 2
		title, body := "", ""
		switch action {
		case "update", "delete":
			if current == nil {
				invalid("Раздел отсутствует в BRD.")
			}
			pos, end, level = current.start, current.end, current.level
			title = current.title
			body = b[current.body:current.end]
		case "create", "restore":
			if current != nil {
				invalid("Раздел уже существует.")
			}
			if action == "restore" {
				prev := string(r.at(r.revSeq(str(op["from"])))["BRD"].raw)
				old := sectionAt(prev, id)
				if old == nil {
					invalid("В выбранной редакции нет такого раздела.")
				}
				title = old.title
				body = prev[old.body:old.end]
				level = old.level
			}
			if target := str(op["after"]); target != "" {
				if alias := str(aliases[target]); alias != "" {
					target = alias
				}
				s := sectionAt(b, target)
				if s == nil {
					invalid("Не найден соседний раздел.")
				}
				pos, end, level = s.end, s.end, s.level
			}
		default:
			badRequest("Неизвестное действие с разделом.")
		}
		if action == "delete" {
			b = b[:pos] + b[end:]
			continue
		}
		if action == "update" && op["body"] == nil && op["title"] == nil && op["after"] == nil {
			continue
		}
		if action == "update" && str(op["after"]) != "" {
			target := str(op["after"])
			if mapped := str(aliases[target]); mapped != "" {
				target = mapped
			}
			b = b[:pos] + b[end:]
			sibling := sectionAt(b, target)
			if sibling == nil {
				invalid("Не найден соседний раздел.")
			}
			pos, end, level = sibling.end, sibling.end, sibling.level
		}
		if v, ok := op["title"].(string); ok {
			title = strings.TrimSpace(v)
		}
		if v, ok := op["body"].(string); ok {
			body = v
		}
		if title == "" || strings.ContainsAny(title, "\r\n") {
			invalid("Нужно название раздела в одну строку.")
		}
		before := b[:pos]
		if before != "" && !strings.HasSuffix(before, "\n") {
			before += "\n"
		}
		if before != "" && !strings.HasSuffix(before, "\n\n") {
			before += "\n"
		}
		fragment := strings.Repeat("#", level) + " " + id + ". " + title + "\n"
		if op["body"] != nil {
			body = "\n" + strings.Trim(body, "\r\n") + "\n\n"
		}
		if action == "update" && op["after"] == nil {
			before = b[:pos]
			if op["title"] == nil {
				fragment = b[current.start:current.body]
			}
		}
		if end < len(b) && !strings.HasSuffix(body, "\n") {
			body += "\n"
		}
		b = before + fragment + body + b[end:]
	}
	for _, raw := range in.ops {
		references(obj(obj(raw)["set"]), func(_, id string) string {
			if dest := str(aliases[id]); dest != "" {
				return dest
			}
			return id
		})
	}
	in.ops = append(in.ops, M{"op": "update", "id": "BRD", "set": M{"body": b}})
}
