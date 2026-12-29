package main

import (
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"slices"
	"strings"
)

func (r *request) reviewRow(id string) M {
	var proposal, title, state, base, prev, next, published string
	var n, g int
	must(r.tx.QueryRow(`SELECT v.proposal,q.title,v.number,v.state,b.rev,v.generation,coalesce(v.previous,''),coalesce(s.version,''),coalesce(a.rev,'')
 FROM reviews v JOIN proposals q ON q.proposal=v.proposal JOIN plans p ON p.plan_id=v.version
 JOIN revisions b ON b.seq=p.base LEFT JOIN reviews s ON s.previous=v.version
 LEFT JOIN revisions a ON a.seq=v.published_seq WHERE v.version=?`, id).
		Scan(&proposal, &title, &n, &state, &base, &g, &prev, &next, &published))
	limited := r.op != nil && r.op.scope != "workspace"
	active := state == "open" || state == "returned"
	stale := active && base != r.rev
	permitted := M{}
	for _, action := range []string{"comment", "resolve", "accept", "return", "reject", "replace", "take", "publish-edit"} {
		reason := ""
		switch {
		case limited && !slices.Contains([]string{"comment", "accept", "return", "reject"}, action):
			reason = "FORBIDDEN"
		case !active:
			reason = "CLOSED"
		case (action == "accept" || action == "return") && state != "open" || action == "publish-edit" && state != "returned":
			reason = "INVALID_TRANSITION"
		case action == "accept" && stale:
			reason = "STALE_BASE"
		}
		permitted[action] = M{"enabled": reason == "", "reason": nullable(reason)}
	}
	stamp := digest(asJSON([]any{2, r.projectID(), id, base, state, g, r.rev, limited}))
	row := M{"proposal": proposal, "title": title, "number": n, "version": id, "base": base, "head": r.rev, "state": state, "stale": stale, "stamp": stamp, "allowed": permitted}
	if !limited {
		row["previous"] = nullable(prev)
		row["next"] = nullable(next)
	}
	if published != "" {
		row["revision"] = published
	}
	return row
}

func (r *request) reviewList() M {
	b := r.op.body
	state := str(b["state"])
	if !slices.Contains([]string{"", "all", "open", "returned", "rejected", "superseded", "published"}, state) {
		badRequest("Неизвестное состояние.")
	}
	tick := r.activity()
	sig := digest(asJSON([]any{r.projectID(), state, tick}))
	offset := 0
	if s := str(b["cursor"]); s != "" {
		var c cursor
		raw, e := base64.RawURLEncoding.DecodeString(s)
		if e != nil || json.Unmarshal(raw, &c) != nil || c.Query != sig || c.Offset < 1 {
			changed("CURSOR_EXPIRED", "Обновите список предложений.")
		}
		offset = c.Offset
	}
	rows, e := r.tx.Query(`SELECT version FROM reviews v WHERE ?1='all' OR (?1='' AND state IN ('open','returned')) OR state=?1
 ORDER BY (SELECT max(event) FROM events WHERE version=v.version OR json_extract(details,'$.previous')=v.version) DESC,version LIMIT 51 OFFSET ?2`, state, offset)
	must(e)
	defer rows.Close()
	versions := []string{}
	for rows.Next() {
		var v string
		must(rows.Scan(&v))
		versions = append(versions, v)
	}
	must(rows.Err())
	items := []M{}
	var next any
	for i, v := range versions {
		if i == 50 {
			next = base64.RawURLEncoding.EncodeToString(asJSON(cursor{"", sig, offset + i}))
			break
		}
		items = append(items, r.reviewRow(v))
	}
	return M{"items": items, "activity": tick, "next_cursor": next}
}

func (r *request) comments(version string, seq int) []M {
	rows, e := r.tx.Query(`SELECT comment,target,body,reply_to,channel,created_at,resolved,version FROM comments
 WHERE version=? OR seq=? ORDER BY rowid`, version, seq)
	must(e)
	defer rows.Close()
	result := []M{}
	for rows.Next() {
		var id, text, channel, at string
		var key, reply, v sql.NullString
		var done bool
		must(rows.Scan(&id, &key, &text, &reply, &channel, &at, &done, &v))
		c := M{"id": id, "target": nullable(key.String), "text": text, "channel": channel, "created_at": at, "resolved": done}
		if reply.Valid {
			c["reply_to"] = reply.String
		}
		if v.Valid {
			c["version"] = v.String
		}
		result = append(result, c)
	}
	must(rows.Err())
	return result
}
func (r *request) events(version string, seq int) []M {
	rows, e := r.tx.Query(`SELECT version,action,channel,created_at,details FROM events
 WHERE version=?1 OR json_extract(details,'$.previous')=?1 OR seq=?2 ORDER BY event`, version, seq)
	must(e)
	defer rows.Close()
	events := []M{}
	for rows.Next() {
		var v sql.NullString
		var a, ch, t, raw string
		must(rows.Scan(&v, &a, &ch, &t, &raw))
		m := M{}
		must(json.Unmarshal([]byte(raw), &m))
		m["action"] = a
		m["channel"] = ch
		m["time"] = t
		if v.String != version && version != "" {
			m["action"] = "superseded"
			delete(m, "revision")
			delete(m, "previous")
			delete(m, "reason")
		}
		events = append(events, m)
	}
	must(rows.Err())
	return events
}
func (r *request) changeSet(plan string, reviewed bool) M {
	var raw, base string
	var refs M
	must(r.tx.QueryRow("SELECT item_keys FROM plan_meta WHERE plan_id=?", plan).Scan(&raw))
	must(json.Unmarshal([]byte(raw), &refs))
	q := *r
	q.cmd = "status"
	q.draft = nil
	var m M
	if reviewed {
		must(r.tx.QueryRow("SELECT preview FROM plans WHERE plan_id=?", plan).Scan(&raw))
		must(json.Unmarshal([]byte(raw), &m))
		q.readVersion(plan)
	} else {
		m, q.draft = q.openPlan(plan)
	}
	base = q.rev
	a, b := q.at(q.seq), q.draft
	rows := q.describe(rowsOf(m["changes"]), a, b, q.seq)
	byID := map[string]string{}
	for k, v := range refs {
		if strings.HasPrefix(k, "@") {
			byID[str(v)] = k
		}
	}
	items, sections := []M{}, []M{}
	for _, c := range rows {
		id := str(c["id"])
		key := byID[id]
		if key == "" {
			key = id
		}
		c["before"] = c["before_item"]
		c["after"] = c["after_item"]
		c["sections"] = []M{}
		if typ(id) == "BR" {
			key = "BRD/" + key
			sections = append(sections, c)
		} else {
			items = append(items, c)
		}
		c["key"] = key
	}
	for _, c := range items {
		if c["id"] == "BRD" {
			c["sections"] = sections
		}
	}
	removed := []M{}
	count := map[string]int{}
	edgeKey := func(e M) string {
		name := strings.Split(strings.TrimPrefix(str(e["field"]), "/"), "/")[0]
		return string(asJSON([]any{e["source"], name, e["target"]}))
	}
	for _, e := range b.edges() {
		count[edgeKey(e)]++
	}
	for _, e := range a.edges() {
		k := edgeKey(e)
		if count[k] == 0 {
			removed = append(removed, e)
		} else {
			count[k]--
		}
	}
	titles := comparisonTitles(a, b)
	if r.op != nil && r.op.scope != "workspace" {
		for side, s := range map[string]snapshot{"before": a, "after": b} {
			access := reachable(s, rows)
			for id := range obj(titles[side]) {
				if !access[id] {
					delete(obj(titles[side]), id)
				}
			}
		}
	}
	return M{"base": base, "keys": refs, "changes": items, "titles": titles, "affected": m["affected"], "review_questions": m["review_questions"],
		"consequences": M{"removed_links": removed, "affected": m["affected"], "review_questions": m["review_questions"]}}
}

func (r *request) reviewShow(row M) M {
	id := str(row["version"])
	for k, v := range r.changeSet(id, true) {
		row[k] = v
	}
	row["comments"] = r.comments(id, 0)
	events := r.events(id, 0)
	if r.op.scope == "workspace" {
		row["events"] = events
	}
	if row["state"] != "open" {
		for _, v := range events {
			if v["action"] != "comment" && v["action"] != "resolve" {
				row["result"] = v
			}
		}
	}
	return row
}

func (r *request) modifyComment(v string, seq int, changes []M) M {
	o := r.op
	b := o.body
	address := M{}
	if v != "" {
		address["version"] = v
	} else {
		address["revision"] = o.id
	}
	cs := r.comments(v, seq)
	find := func(id string) M {
		for _, c := range cs {
			if c["id"] == id && c["resolved"] == false && c["reply_to"] == nil {
				return c
			}
		}
		fail(5, "INVALID_TARGET", "Открытое замечание не найдено.")
		return nil
	}
	if o.action == "resolve" {
		c := find(str(b["comment"]))
		run(r.tx, "UPDATE comments SET resolved=1 WHERE comment=? OR reply_to=?", c["id"], c["id"])
		address["comment"] = c["id"]
		address["resolved"] = true
	} else {
		key := str(b["target"])
		reply := str(b["reply_to"])
		if reply != "" {
			goal := str(find(reply)["target"])
			if key != "" && key != goal {
				fail(5, "INVALID_TARGET", "Ответ должен относиться к тому же замечанию.")
			}
			key = goal
		}
		if key != "" {
			valid := false
			for _, c := range changes {
				if c["key"] == key {
					valid = true
				}
				for _, s := range rowsOf(c["sections"]) {
					if s["key"] == key {
						valid = true
					}
				}
			}
			if !valid {
				fail(5, "INVALID_TARGET", "Запись не относится к этому изменению.")
			}
		}
		id := token("c")
		var target any
		if seq > 0 {
			target = seq
		}
		run(r.tx, "INSERT INTO comments(comment,version,seq,target,reply_to,body,channel,created_at) VALUES(?,?,?,?,?,?,?,?)", id, nullable(v), target, nullable(key), nullable(reply), b["text"], o.channel, now())
		address["comment"] = id
	}
	if v != "" {
		run(r.tx, "UPDATE reviews SET generation=generation+1 WHERE version=?", v)
	}
	r.event(v, seq, o.action, M{"comment": address["comment"]})
	r.tick()
	return address
}

func (r *request) discussion() M {
	o := r.op
	seq := r.revSeq(o.id)
	var previous string
	var raw string
	must(r.tx.QueryRow("SELECT coalesce((SELECT version FROM reviews WHERE published_seq=seq),''),changed_ids FROM revisions WHERE seq=?", seq).Scan(&previous, &raw))
	cs := r.comments(previous, seq)
	ev := r.events("", seq)
	stamp := digest(asJSON([]any{r.projectID(), seq, cs, ev}))
	if !o.write {
		refs := M{}
		if previous != "" {
			refs = obj(r.planSource(previous)["keys"])
		}
		var parent sql.NullString
		must(r.tx.QueryRow("SELECT b.rev FROM revisions a LEFT JOIN revisions b ON b.seq=a.parent WHERE a.seq=?", seq).Scan(&parent))
		return M{"revision": o.id, "parent": nullable(parent.String), "stamp": stamp, "comments": cs, "events": ev, "version": nullable(previous), "keys": refs}
	}
	requireStamp(o.seen, stamp)
	var ids []string
	must(json.Unmarshal([]byte(raw), &ids))
	changes := []M{}
	for _, id := range ids {
		if typ(id) == "BR" {
			id = "BRD/" + id
		}
		changes = append(changes, M{"key": id})
	}
	return r.modifyComment("", seq, changes)
}

func (r *request) reviewAction() M {
	o := r.op
	if o.group == "discussion" {
		return r.discussion()
	}
	switch o.action {
	case "list":
		return r.reviewList()
	case "submit":
		return r.submit(nil, false)
	case "source":
		return r.planSource(o.id)
	}
	v := o.id
	row := r.reviewRow(v)
	state := str(row["state"])
	if o.action == "show" {
		return r.reviewShow(row)
	}
	if state == "published" && o.action == "accept" {
		r.rev = str(row["revision"])
		return M{"version": v, "state": "published", "revision": r.rev}
	}
	if state != "open" && state != "returned" {
		problem := issue("CLOSED", "Рассмотрение завершено. Откройте фактический результат.")
		problem["current"] = M{"version": v, "state": state, "revision": row["revision"]}
		panic(failure{6, []M{problem}})
	}
	if state == "returned" && (o.action == "return" || o.action == "accept") || state == "open" && o.action == "publish-edit" {
		changed("INVALID_TRANSITION", "Такое решение для текущей версии недоступно.")
	}
	requireStamp(o.seen, str(row["stamp"]))
	switch o.action {
	case "prepare":
		ops := arr(o.body["changes"])
		confirmed(ops, arr(o.body["confirmed_targets"]))
		return r.preparePackage(&input{str(o.body["base"]), ops, o.files}, planOrigin{kind: "revision", source: v, stamp: o.seen})
	case "replace", "publish-edit":
		return r.submit(row, o.action == "publish-edit")
	case "comment", "resolve":
		return r.modifyComment(v, 0, rowsOf(r.changeSet(v, true)["changes"]))
	case "take":
		if state == "open" {
			run(r.tx, "UPDATE reviews SET state='returned',generation=generation+1 WHERE version=?", v)
			r.event(v, 0, "return", M{"reason": "Владелец взял на доработку"})
		}
		src := r.planSource(v)
		result := r.newDraft(str(src["base"]), arr(src["changes"]), "", v, str(r.reviewRow(v)["stamp"]))
		result["version"] = v
		result["state"] = "returned"
		return result
	case "accept":
		if row["stale"] == true {
			stale()
		}
		r.publishChecked(v, true)
		run(r.tx, "UPDATE reviews SET state='published',published_seq=?,generation=generation+1 WHERE version=?", r.seq, v)
		r.event(v, r.seq, "accept", M{"revision": r.rev})
		r.tick()
		return M{"version": v, "state": "published", "revision": r.rev}
	case "return", "reject":
		after := "rejected"
		if o.action == "return" {
			after = "returned"
			ids, _ := o.body["comments"].([]string)
			if str(o.body["reason"]) == "" && len(ids) == 0 {
				fail(5, "REASON_REQUIRED", "Укажите причину или выберите замечание.")
			}
			for _, id := range ids {
				var valid bool
				must(r.tx.QueryRow("SELECT EXISTS(SELECT 1 FROM comments WHERE version=? AND comment=? AND resolved=0 AND reply_to IS NULL)", v, id).Scan(&valid))
				if !valid {
					fail(5, "INVALID_TARGET", "Выберите открытое замечание этой версии.")
				}
			}
		}
		run(r.tx, "UPDATE reviews SET state=?,generation=generation+1 WHERE version=?", after, v)
		r.event(v, 0, o.action, o.body)
		r.tick()
		return M{"version": v, "state": after}
	}
	badRequest("Действие недоступно.")
	return nil
}

func (r *request) submit(previous M, publish bool) M {
	o := r.op
	id := str(o.body["plan"])
	if pinned(r.tx, id) {
		changed("REVIEW_REQUIRED", "План уже передан.")
	}
	var kind, base, source, stamp, draft, reason string
	var save int
	must(r.tx.QueryRow(`SELECT origin,b.rev,coalesce(source_version,''),coalesce(source_stamp,''),coalesce(draft_id,''),coalesce(draft_save,0),coalesce(reason,'')
 FROM plan_meta m JOIN plans p USING(plan_id) JOIN revisions b ON b.seq=p.base WHERE m.plan_id=?`, id).
		Scan(&kind, &base, &source, &stamp, &draft, &save, &reason))
	if kind == "legacy" {
		changed("LEGACY_PLAN", "Подготовьте новый пакет из исходных операций.")
	}
	var parent any
	n := 1
	proposal := token("q")
	if previous != nil {
		if source != o.id || stamp != o.seen || publish && kind != "correction" {
			changed("SOURCE_CHANGED", "План подготовлен для другого варианта.")
		}
		n = previous["number"].(int) + 1
		parent = o.id
		proposal = str(previous["proposal"])
	} else if source != "" {
		changed("REVIEW_REQUIRED", "Используйте замену исходного предложения.")
	}
	if draft != "" {
		var valid bool
		must(r.tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM drafts d JOIN revisions b ON b.seq=d.base WHERE d.draft=? AND d.save=? AND b.rev=? AND coalesce(d.source_version,'')=? AND coalesce(d.source_stamp,'')=?)`, draft, save, base, source, stamp).Scan(&valid))
		if !valid {
			changed("DRAFT_CHANGED", "Черновик изменён. Повторите проверку.")
		}
	}
	q := *r
	_, after := q.openPlan(id)
	if base != r.rev {
		stale()
	}
	if previous != nil && previous["base"] == base {
		prior := *r
		prior.readVersion(o.id)
		if len(diff(prior.snapshot(), after, "")) == 0 {
			fail(5, "NO_CHANGES", "Версия полностью повторяет предыдущую.")
		}
	}
	if previous == nil {
		run(r.tx, "INSERT INTO proposals VALUES(?,?)", proposal, o.body["title"])
	} else {
		run(r.tx, "UPDATE reviews SET state='superseded',generation=generation+1 WHERE version=?", o.id)
	}
	run(r.tx, "INSERT INTO reviews(version,proposal,number,previous,state) VALUES(?,?,?,?,'open')", id, proposal, n, parent)
	result := M{"proposal": proposal, "version": id, "number": n, "state": "open"}
	details := M{}
	if previous != nil {
		result["previous"] = o.id
		details["previous"] = o.id
	}
	if reason != "" {
		details["reason"] = reason
	}
	seq := 0
	if publish {
		r.publishChecked(id, true)
		seq = r.seq
		run(r.tx, "UPDATE reviews SET state='published',published_seq=?,generation=generation+1 WHERE version=?", seq, id)
		result["revision"] = r.rev
		result["state"] = "published"
		details["revision"] = r.rev
	}
	if draft != "" {
		r.consumeDraft(draft)
	}
	r.event(id, seq, o.action, details)
	r.tick()
	return result
}
