package main

import (
	"database/sql"
	"encoding/json"
	"strings"
)

// A provisional number belongs to an operation in one proposal. Once published,
// its final id also identifies the same operation in older review snapshots.
func (r *request) keyedSnapshot(address string, s snapshot) snapshot {
	_, plan, ok := strings.Cut(address, ":")
	if !ok {
		return s
	}
	var raw, namespace, final string
	if storageVersion(r.tx) == 1 {
		changed("LEGACY_PLAN", "Для сравнения нужен план с картой имён.")
	}
	err := r.tx.QueryRow(`SELECT coalesce(m.item_keys,''),coalesce(v.proposal,m.plan_id),coalesce(f.item_keys,'')
 FROM plan_meta m LEFT JOIN reviews v ON v.version=m.plan_id
 LEFT JOIN reviews z ON z.proposal=v.proposal AND z.state='published'
 LEFT JOIN plan_meta f ON f.plan_id=z.version WHERE m.plan_id=?`, plan).Scan(&raw, &namespace, &final)
	if err == sql.ErrNoRows || raw == "" {
		changed("LEGACY_PLAN", "Невозможно сопоставить временные номера без исходных имён.")
	}
	must(err)
	names, ids := M{}, M{}
	must(json.Unmarshal([]byte(raw), &names))
	if final != "" {
		must(json.Unmarshal([]byte(final), &ids))
	}
	alias := map[string]string{}
	for key, v := range names {
		if !strings.HasPrefix(key, "@") {
			continue
		}
		target := str(ids[key])
		if target == "" {
			target = namespace + key
		}
		alias[str(v)] = target
	}
	result := snapshot{}
	for id, d := range s {
		key := alias[id]
		if key == "" {
			key = id
		}
		if result[key] != nil {
			changed("AMBIGUOUS_TARGET", "Невозможно однозначно сопоставить материалы.")
		}
		// Compare the endpoints of links in this namespace too. Resolving only
		// the owner misses a changed target with the same provisional number.
		fields := M{}
		must(json.Unmarshal(asJSON(d.fields), &fields))
		references(fields, func(_ string, t string) string {
			if name := alias[t]; name != "" {
				return name
			}
			return t
		})
		result[key] = &doc{fields, d.raw, d.asset}
	}
	return result
}
func (r *request) compareByIdentity(from, to string, a, b snapshot, filter string, seq int, titles M) []M {
	if !strings.Contains(from, ":") && !strings.Contains(to, ":") {
		if !r.browser && r.workspaceProject == "" {
			return diff(a, b, filter)
		}
		return r.describe(diff(a, b, filter), a, b, seq)
	}
	left, right := r.keyedSnapshot(from, a), r.keyedSnapshot(to, b)
	for side, s := range map[string]snapshot{"before": left, "after": right} {
		for key, d := range s {
			obj(titles[side])[key] = d.title()
		}
	}
	result := []M{}
	if filter != "" && a[filter] == nil && b[filter] == nil {
		fail(4, "NOT_FOUND", "Материал отсутствует в обоих снимках.")
	}
	for _, c := range diff(left, right, "") {
		key := str(c["id"])
		x, y := left[key], right[key]
		prev, next := "", ""
		if x != nil {
			prev = str(x.fields["id"])
			c["before_item"] = metadata(prev, x)
		}
		if y != nil {
			next = str(y.fields["id"])
			c["after_item"] = metadata(next, y)
		}
		if filter != "" && filter != prev && filter != next {
			continue
		}
		c["op"] = "update"
		c["id"] = next
		if y == nil {
			c["op"] = "delete"
			c["id"] = prev
		}
		if x == nil {
			c["op"] = "create"
			if !strings.Contains(key, "@") {
				r.describe([]M{c}, snapshot{}, b, seq)
			}
		}
		result = append(result, c)
	}
	return result
}
