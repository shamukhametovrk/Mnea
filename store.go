package main

import (
	"encoding/base64"
	"go.yaml.in/yaml/v3"
	"slices"
	"strings"
)

type doc struct {
	fields     M
	raw, asset []byte
}
type snapshot map[string]*doc

func typ(id string) string { t, _, _ := strings.Cut(id, "-"); return t }
func keys[V any](m map[string]V) []string {
	a := make([]string, 0, len(m))
	for k := range m {
		a = append(a, k)
	}
	slices.Sort(a)
	return a
}
func decode(id string, b, asset []byte) *doc {
	m := M{}
	switch typ(id) {
	case "BRD":
		m = M{"id": id, "body": string(b)}
	case "GUIDE":
		head, body, ok := strings.Cut(strings.TrimPrefix(string(b), "---\n"), "\n---\n")
		if !ok {
			fail(5, "INVALID_RECORD", "Повреждена инструкция "+id)
		}
		must(yaml.Unmarshal([]byte(head), &m))
		m["body"] = body
	default:
		must(yaml.Unmarshal(b, &m))
	}
	return &doc{m, b, asset}
}
func (d *doc) state() string {
	if typ(str(d.fields["id"])) != "QST" {
		return ""
	}
	if d.fields["resolved_by"] != nil {
		return "resolved"
	}
	if d.fields["withdrawn_by"] != nil {
		return "withdrawn"
	}
	return "open"
}
func (d *doc) info() M {
	if d == nil || d.fields["file"] == nil {
		return nil
	}
	return M{"file": d.fields["file"], "bytes": len(d.asset), "sha256": digest(d.asset)}
}
func (r *request) snapshot() snapshot {
	if r.draft != nil {
		return r.draft
	}
	return r.at(r.seq)
}

// NULL selects all originals, [] none. The same projection applies to drafts.
// Writes, full checks and text searches still use complete snapshots.
func (r *request) assetSelection() any {
	switch r.cmd {
	case "show":
		if !r.recordsOnly {
			return string(asJSON(r.args))
		}
	case "find":
		if len(r.args) != 0 && strings.TrimSpace(r.args[0]) != "" {
			return nil
		}
	case "trace":
		if r.has("mentions") {
			return nil
		}
	case "view", "status", "history":
	default:
		return nil
	}
	return "[]"
}

func (r *request) at(seq int) snapshot {
	rows, e := r.tx.Query(`SELECT v.id,b.content,a.content,b.hash,coalesce(a.hash,'')
		FROM versions v JOIN blobs b ON v.doc_hash=b.hash
		LEFT JOIN blobs a ON v.asset_hash=a.hash AND (?1 IS NULL OR v.id IN (SELECT value FROM json_each(?1)))
		WHERE v.since<=?2 AND (v.until IS NULL OR v.until>?2)`, r.assetSelection(), seq)
	must(e)
	defer rows.Close()
	docs := snapshot{}
	for rows.Next() {
		var id, h, ah string
		var raw, asset []byte
		must(rows.Scan(&id, &raw, &asset, &h, &ah))
		if digest(raw) != h || ah != "" && digest(asset) != ah {
			fail(5, "INVALID_RECORD", "Повреждена запись "+id)
		}
		docs[id] = decode(id, raw, asset)
	}
	must(rows.Err())
	docs.sections()
	return docs
}
func (r *request) show(s snapshot) M {
	missing := []M{}
	for _, id := range r.args {
		if s[id] == nil {
			m := issue("NOT_FOUND", "Запись не найдена. Проверьте mnea history "+id)
			m["id"] = id
			missing = append(missing, m)
		}
	}
	if len(missing) > 0 {
		panic(failure{4, missing})
	}
	items := []M{}
	var mentions []mention
	var edges []M
	if r.has("context") {
		edges = s.edges()
	}
	if !r.has("asset") && !r.recordsOnly {
		mentions = s.mentions()
	}
	for _, id := range r.args {
		d := s[id]
		if r.has("asset") {
			if d.info() == nil {
				fail(4, "NO_ASSET", "Нет локального вложения.")
			}
			enc, content := "utf8", string(d.asset)
			if !isText(d.asset) {
				enc = "base64"
				content = base64.StdEncoding.EncodeToString(d.asset)
			}
			return M{"id": id, "encoding": enc, "content": content}
		}
		entry := M{"record": d.fields}
		if r.recordsOnly {
			items = append(items, entry)
			continue
		}
		if r.has("context") {
			entry["context"] = s.graph(id, edges, 1, "both")
		}
		if state := d.state(); state != "" {
			entry["state"] = state
		}
		if a := d.info(); a != nil {
			entry["asset"] = a
		}
		s.addTerms(id, entry, mentions)
		items = append(items, entry)
	}
	return M{"items": items}
}
