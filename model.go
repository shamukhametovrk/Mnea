package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/text"
	"go.yaml.in/yaml/v3"
	"maps"
	"net/url"
	"path"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
)

func invalid(msg string) { fail(5, "INVALID_RECORD", msg) }
func encode(m M, asset []byte) *doc {
	var b []byte
	switch typ(str(m["id"])) {
	case "BRD":
		b = []byte(str(m["body"]))
	case "GUIDE":
		front := maps.Clone(m)
		delete(front, "body")
		raw, e := yaml.Marshal(front)
		must(e)
		b = []byte("---\n" + string(raw) + "---\n" + str(m["body"]))
	default:
		var e error
		b, e = yaml.Marshal(m)
		must(e)
	}
	return &doc{m, b, asset}
}

var brHeading = regexp.MustCompile(`^(BR-[0-9]+)\.\s+(.+)$`)

func headings(b []byte, fn func(int, int, int, string)) {
	tree := goldmark.DefaultParser().Parse(text.NewReader(b))
	for n := tree.FirstChild(); n != nil; n = n.NextSibling() {
		h, ok := n.(*ast.Heading)
		if !ok || h.Lines().Len() == 0 {
			continue
		}
		seg := h.Lines().At(0)
		start := bytes.LastIndexByte(b[:seg.Start], '\n') + 1
		end := bytes.IndexByte(b[seg.Start:], '\n') + seg.Start + 1
		if !bytes.HasPrefix(bytes.TrimSpace(b[start:seg.Start]), []byte("#")) && end > seg.Start {
			underline := h.Lines().At(h.Lines().Len() - 1).Stop
			if underline < len(b) && b[underline] == '\n' {
				underline++
			}
			end = bytes.IndexByte(b[underline:], '\n') + underline + 1
			if end <= underline {
				end = len(b)
			}
		}
		if end <= seg.Start {
			end = len(b)
		}
		fn(h.Level, start, end, strings.TrimSpace(string(h.Lines().Value(b))))
	}
}
func (s snapshot) sections() {
	for id := range s {
		if typ(id) == "BR" {
			delete(s, id)
		}
	}
	if s["BRD"] == nil {
		invalid("Нет BRD")
	}
	b := s["BRD"].raw
	type section struct {
		level, start, end int
		name, id          string
	}
	list := []*section{}
	headings(b, func(level, start, end int, name string) {
		for _, x := range list {
			if x.end == 0 && level <= x.level {
				x.end = start
			}
		}
		if match := brHeading.FindStringSubmatch(name); level > 1 && match != nil {
			list = append(list, &section{level, end, 0, match[2], match[1]})
		}
	})
	for _, x := range list {
		if s[x.id] != nil {
			invalid("Повторный адрес " + x.id)
		}
		if x.end == 0 {
			x.end = len(b)
		}
		body := strings.TrimSpace(string(b[x.start:x.end]))
		s[x.id] = &doc{M{"id": x.id, "title": x.name, "body": body}, nil, nil}
	}
}
func (d *doc) title() string {
	m := d.fields
	if t := str(m["title"]); t != "" {
		return t
	}
	if t := str(m["question"]); t != "" {
		return t
	}
	t := ""
	headings(d.raw, func(_, _, _ int, name string) {
		if t == "" {
			t = name
		}
	})
	if t == "" {
		return "BRD"
	}
	return t
}
func references(m M, f func(field, target string) string) {
	for i, item := range arr(m["related_to"]) {
		if t, ok := item.(string); ok {
			arr(m["related_to"])[i] = f(fmt.Sprintf("/related_to/%d", i), t)
		}
	}
	for i, item := range arr(m["interactions"]) {
		if t, ok := obj(item)["target"].(string); ok {
			obj(item)["target"] = f(fmt.Sprintf("/interactions/%d/target", i), t)
		}
	}
	for _, name := range []string{"system", "resolved_by", "withdrawn_by"} {
		if t, ok := m[name].(string); ok {
			m[name] = f("/"+name, t)
		}
	}
}
func (s snapshot) edges() []M {
	edges := []M{}
	for _, id := range keys(s) {
		references(s[id].fields, func(field, target string) string {
			edges = append(edges, M{"source": id, "target": target, "field": field})
			return target
		})
	}
	return edges
}
func (r *request) check(s snapshot) M {
	problems := []M{}
	paths := map[string]string{}
	for id := range s {
		if typ(id) != "BR" {
			paths[strings.ToLower(docPath(id))] = id
		}
	}
	for _, id := range keys(s) {
		d := s[id]
		m := d.fields
		bad := func(code, field, msg string) {
			v := issue(code, msg)
			v["id"] = id
			v["field"] = field
			problems = append(problems, v)
		}
		if str(m["id"]) != id {
			bad("INVALID_RECORD", "/id", "Неверный адрес")
		}
		if e := validate(typ(id), m); e != nil {
			bad("INVALID_RECORD", schemaPath(e), fmt.Sprint(e))
			continue
		}
		if typ(id) == "UC" {
			steps := map[string]bool{}
			for _, step := range arr(m["main_flow"]) {
				k := str(obj(step)["id"])
				if steps[k] {
					bad("INVALID_RECORD", "/main_flow", "Повтор шага "+k)
				}
				steps[k] = true
			}
			for i, alt := range arr(m["alternatives"]) {
				for _, field := range []string{"before_step", "resume_at"} {
					if !steps[str(obj(alt)[field])] {
						bad("BROKEN_REF", fmt.Sprintf("/alternatives/%d/%s", i, field), "Шаг не найден")
					}
				}
			}
		}
		if u := str(m["url"]); u != "" {
			addr, err := url.Parse(u)
			if err != nil || addr.Hostname() == "" || (addr.Scheme != "https" && addr.Scheme != "http") || addr.User != nil {
				bad("INVALID_ASSET", "/url", "Ожидается внешний адрес HTTP или HTTPS.")
			}
		}
		if file := str(m["file"]); file != "" {
			p := strings.ToLower(strings.ReplaceAll(file, "\\", "/"))
			if !filepath.IsLocal(p) || strings.ContainsAny(p, ":?*\x00<>|\"") || strings.ContainsAny(p, "\r\n\t") || path.Clean(p) != p || p == "." || strings.HasPrefix(p, "../") || slices.ContainsFunc(strings.Split(p, "/"), func(seg string) bool { return strings.HasSuffix(seg, ".") || strings.HasSuffix(seg, " ") }) {
				bad("INVALID_ASSET", "/file", "Укажите относительный путь без выхода из документации.")
			}
			p = strings.ToLower(str(assetPath(id, d)))
			for other, ref := range paths {
				if other == p || strings.HasPrefix(p, other+"/") || strings.HasPrefix(other, p+"/") {
					bad("INVALID_ASSET", "/file", "Путь занят "+ref)
				}
			}
			paths[p] = id
			if d.asset == nil {
				bad("INVALID_ASSET", "/file", "Файл не приложен.")
			}
			if typ(id) == "ART" {
				ext := path.Ext(p)
				if m["kind"] == "other" {
					r.warn("UNKNOWN_FORMAT", "Доступен оригинал "+id)
				} else if m["kind"] == "mockup" {
					if len(d.asset) == 0 {
						bad("INVALID_ASSET", "/file", "Макет пуст.")
					}
				} else if !isText(d.asset) || len(bytes.TrimSpace(d.asset)) == 0 {
					bad("INVALID_ASSET", "/file", "Ожидается текстовый материал UTF-8.")
				} else if m["kind"] == "openapi" || m["kind"] == "asyncapi" {
					var api M
					if ext == ".json" && !json.Valid(d.asset) || yaml.Unmarshal(d.asset, &api) != nil || api[str(m["kind"])] == nil {
						bad("INVALID_ASSET", "/file", "В файле нет указанного контракта.")
					}
				}
			}
		} else if d.asset != nil {
			bad("INVALID_ASSET", "/file", "Не задан путь для вложения.")
		}
	}
	for _, m := range s.mentions() {
		if m.term == "" {
			r.issues = append(r.issues, M{"severity": "warning", "code": "AMBIGUOUS_TERM", "message": "Уточните значение «" + m.match + "»", "id": m.source, "field": m.field})
		}
	}
	edges := s.edges()
	for _, edge := range edges {
		id, target, field := str(edge["source"]), str(edge["target"]), str(edge["field"])
		msg := ""
		if s[target] == nil {
			msg = "Ссылка ведёт к отсутствующей записи."
		} else if field == "/system" && s[target].fields["kind"] != "system" {
			msg = "Контейнеру требуется система."
		} else if id == target && (field == "/resolved_by" || field == "/withdrawn_by" || strings.HasPrefix(field, "/interactions/")) {
			msg = "Нельзя сослаться на себя в этом поле."
		}
		if msg != "" {
			v := issue("BROKEN_REF", msg)
			maps.Copy(v, edge)
			v["id"] = id
			delete(v, "source")
			problems = append(problems, v)
		}
	}
	if len(problems) > 0 {
		panic(failure{5, problems})
	}
	return M{"records": len(s), "links": len(edges)}
}
func (s snapshot) record(id string) M {
	if s[id] == nil {
		return nil
	}
	return s[id].fields
}
func diff(a, b snapshot, filter string) []M {
	all := maps.Clone(a)
	maps.Copy(all, b)
	result := []M{}
	if filter != "" && all[filter] == nil {
		fail(4, "NOT_FOUND", "Запись отсутствует в обеих редакциях.")
	}
	for _, id := range keys(all) {
		if filter != "" && id != filter || a[id] == b[id] {
			continue
		}
		before, after := a.record(id), b.record(id)
		change := M{"id": id}
		fields := []M{}
		union := M{}
		maps.Copy(union, before)
		maps.Copy(union, after)
		for _, k := range keys(union) {
			if k == "id" || reflect.DeepEqual(before[k], after[k]) {
				continue
			}
			v := M{"field": k}
			if before[k] != nil {
				v["before"] = before[k]
			}
			if after[k] != nil {
				v["after"] = after[k]
			}
			fields = append(fields, v)
		}
		change["fields"] = fields
		left, right := a[id].info(), b[id].info()
		if !reflect.DeepEqual(left, right) {
			v := M{}
			if left != nil {
				v["before"] = left
			}
			if right != nil {
				v["after"] = right
			}
			change["asset"] = v
		}
		if len(fields) > 0 || change["asset"] != nil {
			result = append(result, change)
		}
	}
	return result
}
