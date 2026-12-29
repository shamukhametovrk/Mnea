package main

import (
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
)

func (r *request) work() M {
	switch r.cmd {
	case "plan":
		if r.has("show") {
			m, _ := r.openPlan(r.flag("show"))
			return m
		}
		return r.prepare()
	case "show":
		_, s := r.openPlan(r.flag("plan"))
		return r.show(s)
	case "apply":
		return r.publish(r.args[0])
	case "check":
		return r.check(r.snapshot())
	case "trace":
		return r.trace(r.snapshot())
	case "history", "find":
		return r.page()
	case "diff":
		var filter string
		if len(r.args) == 3 {
			filter = r.args[2]
		}
		a, b := r.revSeq(r.args[0]), r.revSeq(r.args[1])
		left, right := r.at(a), r.at(b)
		var from, to string
		must(r.tx.QueryRow("SELECT a.rev,b.rev FROM revisions a,revisions b WHERE a.seq=? AND b.seq=?", a, b).Scan(&from, &to))
		r.rev = to
		return M{"from": from, "to": to, "changes": diff(left, right, filter), "titles": comparisonTitles(left, right)}
	}
	usage("Нет такой команды.")
	return nil
}
func (r *request) trace(s snapshot) M {
	id := r.args[0]
	if s[id] == nil {
		fail(4, "NOT_FOUND", "Нет записи "+id)
	}
	if r.has("mentions") {
		if typ(id) != "TERM" {
			usage("--mentions доступен для TERM")
		}
		out := []M{}
		for _, m := range s.mentions() {
			if m.term == id {
				out = append(out, M{"id": m.source, "field": m.field, "match": m.match, "snippet": m.snippet})
			}
		}
		return M{"mentions": out}
	}
	depth := r.number("depth", 1, 1, 5)
	direction := r.flag("direction")
	if !slices.Contains([]string{"", "in", "out", "both"}, direction) {
		usage("Направление in, out или both.")
	}
	return s.graph(id, s.edges(), depth, direction)
}

func (s snapshot) graph(id string, edges []M, depth int, direction string) M {
	result := []M{}
	nodes := []M{}
	seen := map[string]int{id: 0}
	used := map[int]bool{}
	todo := []string{id}
	for len(todo) > 0 {
		current := todo[0]
		todo = todo[1:]
		level := seen[current]
		nodes = append(nodes, M{"id": current, "title": s[current].title(), "depth": level})
		if level >= depth {
			continue
		}
		for i, e := range edges {
			from, to := str(e["source"]), str(e["target"])
			next := ""
			if from == current && direction != "in" {
				next = to
			} else if to == current && direction != "out" {
				next = from
			} else {
				continue
			}
			if !used[i] {
				result = append(result, e)
				used[i] = true
			}
			if _, exists := seen[next]; !exists {
				if s[next] == nil {
					fail(5, "BROKEN_REF", "Нет записи "+next)
				}
				seen[next] = level + 1
				todo = append(todo, next)
			}
		}
	}
	return M{"nodes": nodes, "edges": result}
}

type cursor struct {
	Rev, Query string
	Offset     int
}

func (r *request) page() M {
	limit := r.number("limit", 20, 1, 100)
	opts := maps.Clone(r.flags)
	for _, k := range []string{"root", "cursor", "json"} {
		delete(opts, k)
	}
	var projectID string
	must(r.tx.QueryRow("SELECT project_id FROM project WHERE singleton=1").Scan(&projectID))
	signature := digest(asJSON([]any{r.cmd, r.args, opts, projectID, 1}))
	if r.preview {
		signature = digest([]byte(signature + r.boundPlan))
	}
	offset := 0
	if r.has("cursor") {
		raw, err := base64.RawURLEncoding.DecodeString(r.flag("cursor"))
		var c cursor
		if err != nil || json.Unmarshal(raw, &c) != nil || signature != c.Query || c.Offset <= 0 || r.preview && c.Rev != r.rev {
			fail(6, "CURSOR_EXPIRED", "Повторите запрос с первой страницы.")
		}
		if r.tx.QueryRow("SELECT seq FROM revisions WHERE rev=?", c.Rev).Scan(&r.seq) != nil {
			fail(6, "CURSOR_EXPIRED", "Недоступная редакция курсора. Повторите запрос.")
		}
		r.rev = c.Rev
		offset = c.Offset
	}
	q := ""
	if len(r.args) > 0 {
		q = r.args[0]
	}
	var items []M
	if r.cmd == "history" {
		items = r.history(q)
	} else {
		items = r.find(q, r.snapshot())
	}
	if offset > len(items) {
		fail(6, "CURSOR_EXPIRED", "Повторите запрос.")
	}
	end := min(len(items), offset+limit)
	var next any
	if end < len(items) {
		next = base64.RawURLEncoding.EncodeToString(asJSON(cursor{r.rev, signature, end}))
	}
	return M{"items": items[offset:end], "next_cursor": next}
}
func (r *request) history(id string) []M {
	rows, e := r.tx.Query(`SELECT a.rev,b.rev,a.saved_at,a.plan_id,a.changed_ids FROM revisions a LEFT JOIN revisions b ON a.parent=b.seq WHERE a.seq<=? ORDER BY a.seq DESC`, r.seq)
	must(e)
	defer rows.Close()
	items := []M{}
	for rows.Next() {
		var rev, saved, raw string
		var parent, plan sql.NullString
		must(rows.Scan(&rev, &parent, &saved, &plan, &raw))
		ids := []string{}
		must(json.Unmarshal([]byte(raw), &ids))
		if id == "" || slices.Contains(ids, id) {
			items = append(items, M{"revision": rev, "parent": nullable(parent.String), "time": saved, "plan": nullable(plan.String), "ids": ids})
		}
	}
	must(rows.Err())
	if id != "" && len(items) == 0 {
		fail(4, "NOT_FOUND", "Нет истории "+id)
	}
	return items
}
func values(v any, prefix string, f func(string, string)) {
	switch x := v.(type) {
	case string:
		f(prefix, x)
	case []any:
		for i, item := range x {
			values(item, fmt.Sprintf("%s/%d", prefix, i), f)
		}
	case M:
		for _, k := range keys(x) {
			if !slices.Contains([]string{"id", "kind", "file", "url", "system", "target", "related_to", "resolved_by", "withdrawn_by", "resume_at", "before_step"}, k) {
				values(x[k], prefix+"/"+k, f)
			}
		}
	}
}
func (d *doc) content() string {
	var b strings.Builder
	values(d.fields, "", func(_, v string) { b.WriteString(v); b.WriteByte('\n') })
	return b.String()
}
