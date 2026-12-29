package main

import (
	"database/sql"
	"strings"
)

func (r *request) projectID() string {
	var p string
	must(r.tx.QueryRow("SELECT project_id FROM project WHERE singleton=1").Scan(&p))
	return p
}

func (r *request) address() M {
	a := M{"project": r.projectID()}
	switch {
	case r.has("version"):
		a["version"] = r.flag("version")
	case r.has("plan"):
		a["plan"] = r.flag("plan")
	case r.preview || r.proposalPage:
		a["plan"] = digest([]byte(r.boundPlan))
	default:
		a["revision"] = r.rev
		return a
	}
	a["base"] = r.rev
	return a
}

func metadata(id string, d *doc) M {
	if d == nil {
		return nil
	}
	m := M{"id": id, "type": typ(id), "title": d.title()}
	if k := str(d.fields["kind"]); k != "" {
		m["kind"] = k
	}
	return m
}

// Leave the immutable v1 plan preview unchanged. Enrich only its read projection.
func (r *request) describe(changes []M, a, b snapshot, base int) []M {
	for _, c := range changes {
		id := str(c["id"])
		op := "update"
		switch {
		case b[id] == nil:
			op = "delete"
		case a[id] == nil:
			op = "create"
			var first int
			err := r.tx.QueryRow("SELECT first_seq FROM identities WHERE id=?", id).Scan(&first)
			if err == nil && first <= base {
				op = "restore"
			} else if err != nil && err != sql.ErrNoRows {
				must(err)
			}
		}
		c["op"] = op
		if a[id] != nil {
			c["before_item"] = metadata(id, a[id])
		}
		if b[id] != nil {
			c["after_item"] = metadata(id, b[id])
		}
	}
	return changes
}
func rowsOf(v any) []M {
	if rows, ok := v.([]M); ok {
		return rows
	}
	out := []M{}
	for _, x := range arr(v) {
		out = append(out, obj(x))
	}
	return out
}
func (r *request) historyInfo(item M) {
	var seq int
	must(r.tx.QueryRow("SELECT seq FROM revisions WHERE rev=?", item["revision"]).Scan(&seq))
	a, b := snapshot{}, r.at(seq)
	if seq > 1 {
		a = r.at(seq - 1)
	}
	rows := []M{}
	for _, id := range item["ids"].([]string) {
		rows = append(rows, M{"id": id})
	}
	item["changes"] = r.describe(rows, a, b, seq-1)
}

func (r *request) resolveAddress(address string) (snapshot, string, int) {
	q := *r
	q.draft = nil
	if key, ok := strings.CutPrefix(address, "version:"); ok {
		q.readVersion(key)
	} else if key, ok := strings.CutPrefix(address, "plan:"); ok {
		_, q.draft = q.openPlan(key)
	} else {
		q.selectRev(address)
		address = q.rev
	}
	return q.snapshot(), address, q.seq
}

func (r *request) readVersion(id string) {
	r.requireV2(false)
	var seq sql.NullInt64
	var base string
	must(r.tx.QueryRow(`SELECT published_seq,rev FROM reviews v JOIN plans p ON p.plan_id=v.version
 JOIN revisions b ON b.seq=p.base WHERE v.version=?`, id).Scan(&seq, &base))
	if seq.Valid {
		r.draft = r.at(int(seq.Int64))
		r.selectRev(base)
	} else {
		_, r.draft = r.openChecked(id, true)
	}
}

func (r *request) comparison() M {
	var filter string
	if len(r.args) == 3 {
		filter = r.args[2]
	}
	left, from, seq := r.resolveAddress(r.args[0])
	right, to, _ := r.resolveAddress(r.args[1])
	if !strings.Contains(to, ":") {
		r.rev = to
	}
	titles := comparisonTitles(left, right)
	return M{"from": from, "to": to, "changes": r.compareByIdentity(from, to, left, right, filter, seq, titles), "titles": titles}
}

// Keep HTTP and command-line queries on the same snapshot.
func (r *request) readData() M {
	if r.has("version") {
		r.readVersion(r.flag("version"))
	} else if r.has("plan") {
		_, r.draft = r.openPlan(r.flag("plan"))
	}
	if strings.HasPrefix(r.scope, "review:") {
		r.authorizeContext()
	}
	if r.rawAsset {
		d := r.snapshot()[r.args[0]]
		if d == nil || d.info() == nil {
			fail(4, "NO_ASSET", "Нет вложения.")
		}
		r.assetBytes = d.asset
		r.filename = str(d.fields["file"])
		return M{}
	}
	var data M
	switch r.cmd {
	case "show":
		data = r.show(r.snapshot())
	case "trace":
		data = r.trace(r.snapshot())
	case "check":
		data = r.check(r.snapshot())
	case "history", "find":
		data = r.page()
	case "diff":
		return r.comparison()
	default:
		usage("Неизвестная операция чтения.")
	}
	if r.workspaceProject != "" || r.has("version") || r.preview && !r.has("asset") {
		data["snapshot"] = r.address()
	} else if !r.browser && (r.cmd == "trace" || r.cmd == "show") {
		// Preserve the v1 CLI graph shape and identical original bytes across revisions.
		clean := func(g M) {
			for _, n := range rowsOf(g["nodes"]) {
				delete(n, "type")
				delete(n, "kind")
			}
		}
		clean(data)
		for _, item := range rowsOf(data["items"]) {
			clean(obj(item["context"]))
		}
	}
	return data
}
