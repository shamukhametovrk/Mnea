package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"slices"
)

func (r *request) draftRow(id string) M {
	var base, body, reason, source, stamp string
	var save int
	must(r.tx.QueryRow(`SELECT rev,save,body,coalesce(reason,''),coalesce(source_version,''),coalesce(source_stamp,'')
 FROM drafts JOIN revisions ON base=seq WHERE draft=?`, id).Scan(&base, &save, &body, &reason, &source, &stamp))
	var ops []any
	must(json.Unmarshal([]byte(body), &ops))
	d := M{"draft": id, "base": base, "changes": ops, "save": save, "reason": reason, "stamp": digest(asJSON([]any{r.projectID(), id, save}))}
	if source != "" {
		d["source_version"] = source
		d["source_stamp"] = stamp
		d["keys"] = r.planSource(source)["keys"]
	}
	issues := []M{}
	aliases := map[string]string{}
	// These placeholders only validate field shapes. The plan allocates actual numbers.
	for i, x := range ops {
		m := obj(x)
		kind := str(m["type"])
		if m["op"] == "section" {
			kind = "BR"
		}
		if name := str(m["as"]); name != "" {
			aliases["@"+name] = fmt.Sprintf("%s-%03d", kind, 900000+i)
		}
	}
	for i, x := range copyOperations(ops) {
		m := obj(x)
		if m["op"] == "create" {
			record := obj(m["set"])
			if record == nil {
				record = M{}
			}
			doc := M{"id": str(m["type"]) + "-001"}
			for k, v := range record {
				doc[k] = v
			}
			references(doc, func(_, ref string) string {
				if actual := aliases[ref]; actual != "" {
					return actual
				}
				return ref
			})
			kind := str(m["type"])
			if !slices.Contains([]string{"REQ", "TERM", "GUIDE", "BRL", "UC", "QST", "SRC", "ART", "ARCH"}, kind) {
				issues = append(issues, M{"severity": "error", "index": i, "code": "INVALID_RECORD", "message": "Выберите вид материала."})
				continue
			}
			if err := validate(kind, doc); err != nil {
				issue := issue("INVALID_RECORD", err.Error())
				issue["field"] = schemaPath(err)
				issue["index"] = i
				issues = append(issues, issue)
			}
		}
	}
	d["problems"] = issues
	return d
}
func validateDraft(ops []any) {
	if ops == nil {
		badRequest("Нужен список изменений.")
	}
	nameNew(ops)
	for _, raw := range ops {
		m := obj(raw)
		if m["op"] == "section" {
			checkFields(m, "op action id as after from title body")
			continue
		}
		checkFields(m, "op id type as set unset from asset_ref confirmed_targets")
		switch str(m["op"]) {
		case "create", "update", "restore", "delete":
		default:
			badRequest("Неизвестное действие с документом.")
		}
		if ref := obj(m["asset_ref"]); ref != nil {
			checkFields(ref, "item upload")
		}
	}
}
func (r *request) newDraft(base string, ops []any, reason, version, stamp string) M {
	validateDraft(ops)
	id := token("d")
	if base == "" || base == "current" {
		badRequest("Нужна исходная редакция.")
	}
	seq := r.revSeq(base)
	run(r.tx, "INSERT INTO drafts(draft,base,save,source_version,source_stamp,body,reason) VALUES(?,?,1,?,?,?,?)", id, seq, nullable(version), nullable(stamp), string(asJSON(ops)), nullable(reason))
	r.tick()
	return r.draftRow(id)
}
func (r *request) draftList() M {
	rows, e := r.tx.Query("SELECT draft FROM drafts ORDER BY rowid DESC")
	must(e)
	defer rows.Close()
	ids := []string{}
	for rows.Next() {
		var id string
		must(rows.Scan(&id))
		ids = append(ids, id)
	}
	must(rows.Err())
	items := []M{}
	for _, id := range ids {
		items = append(items, r.draftRow(id))
	}
	return M{"items": items}
}
func (r *request) attachBytes(draft string, data []byte) M {
	if len(data) == 0 {
		fail(5, "INVALID_ASSET", "Выберите непустой файл.")
	}
	key := token("u")
	hash := putBlob(r.tx, data)
	run(r.tx, "INSERT INTO draft_files VALUES(?,?,?)", key, draft, hash)
	return M{"upload": key, "hash": hash, "size": len(data)}
}
func (r *request) copyDraft(d M) M {
	ops := arr(d["changes"])
	result := r.newDraft(str(d["base"]), ops, str(d["reason"]), "", "")
	for _, v := range ops {
		c := obj(v)
		ref := obj(c["asset_ref"])
		if ref == nil {
			continue
		}
		var data []byte
		if key := str(ref["upload"]); key != "" {
			data = r.fileUpload(str(d["draft"]), key)
		} else {
			if d["source_version"] == nil {
				fail(5, "INVALID_ASSET", "Нет исходного файла.")
			}
			data = r.sourceFile(str(d["source_version"]), str(ref["item"]))
		}
		c["asset_ref"] = M{"upload": r.attachBytes(str(result["draft"]), data)["upload"]}
	}
	run(r.tx, "UPDATE drafts SET body=? WHERE draft=?", string(asJSON(ops)), result["draft"])
	return r.draftRow(str(result["draft"]))
}
func (r *request) draftAction() M {
	o := r.op
	b := o.body
	switch o.action {
	case "new":
		return r.newDraft(str(b["base"]), arr(b["changes"]), str(b["reason"]), "", "")
	case "list":
		return r.draftList()
	}
	d := r.draftRow(o.id)
	if o.action == "show" {
		return d
	}
	if o.action == "file" {
		data := r.fileUpload(o.id, str(b["upload"]))
		encoding, s := "utf8", string(data)
		if !isText(data) {
			encoding = "base64"
			s = base64.StdEncoding.EncodeToString(data)
		}
		return M{"content": s, "encoding": encoding}
	}
	if o.action != "upload" || o.seen != "" {
		requireStamp(o.seen, str(d["stamp"]))
	}
	src, stamp := str(d["source_version"]), str(d["source_stamp"])
	switch o.action {
	case "copy":
		return r.copyDraft(d)
	case "discard":
		r.consumeDraft(o.id)
		r.tick()
		return M{"draft": o.id, "discarded": true}
	}
	if src != "" {
		row := r.reviewRow(src)
		if row["state"] != "open" && row["state"] != "returned" {
			changed("SOURCE_CHANGED", "Версия закрыта. Сохраните ввод отдельной копией.")
		}
		if o.action == "rebase" {
			stamp = str(b["source_stamp"])
		}
		if o.action != "save" && o.action != "upload" && stamp != row["stamp"] {
			changed("SOURCE_CHANGED", "Изменилось обсуждение. Сверьте исходную версию.")
		}
	} else if b["source_stamp"] != nil {
		badRequest("У самостоятельной правки нет источника.")
	}
	switch o.action {
	case "upload":
		return r.attachBytes(o.id, o.file)
	case "save", "rebase":
		ops := arr(b["changes"])
		validateDraft(ops)
		base := str(d["base"])
		if o.action == "rebase" {
			base = str(b["base"])
			if base != r.rev {
				stale()
			}
			confirmed(ops, arr(b["confirmed_targets"]))
		}
		run(r.tx, "UPDATE drafts SET body=?,base=?,source_stamp=?,reason=?,save=save+1 WHERE draft=? AND save=?", string(asJSON(ops)), r.revSeq(base), nullable(stamp), nullable(str(b["reason"])), o.id, d["save"])
		r.tick()
		return r.draftRow(o.id)
	case "check":
		kind := "draft"
		if src != "" {
			kind = "correction"
		}
		ops := arr(d["changes"])
		actual := []any{}
		for _, x := range ops {
			c := obj(x)
			if c["op"] == "update" && c["set"] == nil && c["unset"] == nil && c["asset_ref"] == nil {
				continue
			}
			actual = append(actual, c)
		}
		if len(actual) == 0 {
			fail(5, "NO_CHANGES", "В черновике нет изменений.")
		}
		plan := r.preparePackage(&input{str(d["base"]), actual, map[int][]byte{}}, planOrigin{kind: kind, draft: o.id, save: d["save"].(int), source: src, stamp: stamp, reason: str(d["reason"])})
		for k, v := range r.changeSet(str(plan["plan"]), false) {
			plan[k] = v
		}
		plan["save"] = d["save"]
		return plan
	case "publish":
		if src != "" {
			changed("REVIEW_REQUIRED", "Исправление нужно опубликовать через предложение.")
		}
		plan := str(b["plan"])
		var matches bool
		must(r.tx.QueryRow("SELECT EXISTS(SELECT 1 FROM plan_meta WHERE plan_id=? AND draft_id=? AND draft_save=? AND origin='draft')", plan, o.id, d["save"]).Scan(&matches))
		if !matches {
			changed("DRAFT_CHANGED", "Проверьте текущее сохранение заново.")
		}
		result := r.directPublish(plan)
		result["revision"] = r.rev
		return result
	}
	badRequest("Неизвестное действие.")
	return nil
}
