package main

import (
	"github.com/kljensen/snowball/russian"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

var word = regexp.MustCompile(`[\pL\pN]+`)

func stem(s string) string {
	s = strings.ToLower(strings.ReplaceAll(strings.ToLower(s), "ё", "е"))
	return russian.Stem(s, true)
}
func tokens(s string) []string {
	all := word.FindAllString(s, -1)
	for i, w := range all {
		all[i] = stem(w)
	}
	return all
}

type phrase struct {
	id    string
	words []string
}
type mention struct {
	term, source, field, match, snippet string
	start, end                          int
}

func snippet(body string, start, end int) string {
	left, right := start, end
	for i := 0; left > 0 && i < 60; i++ {
		_, size := utf8.DecodeLastRuneInString(body[:left])
		left -= size
	}
	for i := 0; right < len(body) && i < 110; i++ {
		_, size := utf8.DecodeRuneInString(body[right:])
		right += size
	}
	return strings.Join(strings.Fields(body[left:right]), " ")
}
func (s snapshot) terms() []phrase {
	list := []phrase{}
	for _, id := range keys(s) {
		if typ(id) == "TERM" {
			for _, label := range append([]any{s[id].title()}, arr(s[id].fields["aliases"])...) {
				if parts := tokens(str(label)); len(parts) > 0 {
					list = append(list, phrase{id, parts})
				}
			}
		}
	}
	slices.SortStableFunc(list, func(a, b phrase) int { return len(b.words) - len(a.words) })
	return list
}
func (s snapshot) mentions() []mention {
	terms := s.terms()
	out := []mention{}
	if len(terms) == 0 {
		return out
	}
	for _, id := range keys(s) {
		scan := func(field, body string) {
			if typ(id) == "TERM" && (field == "/title" || strings.HasPrefix(field, "/aliases/")) {
				return
			}
			positions := word.FindAllStringIndex(body, -1)
			words := make([]string, len(positions))
			for i, p := range positions {
				words[i] = stem(body[p[0]:p[1]])
			}
			for i := 0; i < len(words); i++ {
				for _, t := range terms {
					end := i + len(t.words)
					if end > len(words) || id == t.id || !slices.Equal(t.words, words[i:end]) {
						continue
					}
					a, b := positions[i][0], positions[end-1][1]
					chosen := t.id
					for _, alt := range terms {
						if alt.id != id && t.id != alt.id && slices.Equal(alt.words, t.words) {
							chosen = ""
							break
						}
					}
					out = append(out, mention{chosen, id, field, body[a:b], snippet(body, a, b), a, b})
					i = end - 1
					break
				}
			}
		}
		values(s[id].fields, "", scan)
		if isText(s[id].asset) {
			scan("/asset", string(s[id].asset))
		}
	}
	return out
}
func (s snapshot) addTerms(id string, item M, mentions []mention) {
	terms := []M{}
	seen := map[string]bool{}
	for _, m := range mentions {
		if m.term != "" && m.source == id && !seen[m.term+m.match] {
			d := s[m.term]
			terms = append(terms, M{"id": m.term, "title": d.title(), "definition": d.fields["definition"], "match": m.match})
			seen[m.term+m.match] = true
		}
	}
	if len(terms) > 0 {
		item["terms"] = terms
	}
}
func (r *request) index(s snapshot) {
	tx := r.tx
	run(tx, "DELETE FROM edges;DELETE FROM mentions;DELETE FROM indexed_items;DELETE FROM search")
	for i, id := range keys(s) {
		d := s[id]
		owner := id
		if typ(id) == "BR" {
			owner = "BRD"
		}
		run(tx, "INSERT INTO indexed_items VALUES(?,?,?,?,?,?)", i+1, id, owner, typ(id), d.fields["kind"], nullable(d.state()))
		attachment := ""
		if isText(d.asset) {
			attachment = string(d.asset)
		}
		run(tx, "INSERT INTO search(rowid,id,title,body,aliases,attachment) VALUES(?,?,?,?,?,?)", i+1, id, d.title(), d.content(), strings.Join(tokens(d.content()+" "+attachment), " "), attachment)
	}
	for _, e := range s.edges() {
		run(tx, "INSERT INTO edges VALUES(?,?,?)", e["source"], e["field"], e["target"])
	}
	for _, m := range s.mentions() {
		if m.term == "" {
			continue
		}
		run(tx, "INSERT OR IGNORE INTO mentions VALUES(?,?,?,?,?)", m.term, m.source, m.field, m.start, m.end)
	}
	run(tx, "UPDATE index_state SET seq=?,algorithm=1 WHERE singleton=1", r.seq)
}

// General lexical families for inflections and near-synonyms. Project vocabulary comes from TERM.
var families = func() map[string][]string {
	a := map[string][]string{}
	for _, group := range []string{
		"видеть увидеть просмотр смотреть прочитать чтение открыть прочесть посмотреть",
		"двигать передвинуть переместить перетаскивать перетаскивание перемещение сдвинуть сдвиг перестановка передвигать двигаться подвинуть перемещать",
		"вчера вчерашний прошлый прошедший старый предыдущий",
		"скрыть скрытый спрятанный перекрытая перекрыть перекрывает закрывает закрытый перекрывают нижний",
		"карточка карточки карточек", "запись заметка",
		"расположение местоположение положение позиция координаты",
		"копия копий копировать копирует копирование дубликат дублирование удвоится",
		"два двух обе несколько одновременно параллельно",
		"устройство телефон мобильный смартфон",
		"передать передаются передаёт отправить обмен передача",
		"сохранение сохранить сохранять сохранится сохраняется",
		"день дня дней дне дни",
		"разрешить разрешено разрешена можно позволяет позволять",
		"сервер серверный",
	} {
		terms := tokens(group)
		for _, v := range terms {
			a[v] = terms
		}
	}
	return a
}()
var stopWords = func() map[string]bool {
	m := map[string]bool{}
	for _, w := range tokens("что как какой когда где ли если каков у в из о при с про от за до и на по быть был будет можно я мне для или же это куда то под со после должен есть чтобы") {
		m[w] = true
	}
	return m
}()

func (s snapshot) expand(q string) [][]string {
	query := [][]string{}
	terms := s.terms()
	for _, w := range tokens(q) {
		if stopWords[w] {
			continue
		}
		group := []string{w}
		group = append(group, families[w]...)
		for _, t := range terms {
			if slices.Contains(t.words, w) {
				for _, other := range terms {
					if t.id == other.id {
						group = append(group, other.words...)
					}
				}
			}
		}
		query = append(query, group)
	}
	if len(query) == 0 {
		for _, t := range tokens(q) {
			query = append(query, []string{t})
		}
	}
	return query
}
func (r *request) filters() func(string, *doc) bool {
	types := r.flags["type"]
	kind, state := r.flag("kind"), r.flag("state")
	if state != "" && !slices.Contains([]string{"open", "resolved", "withdrawn"}, state) || kind != "" && state != "" {
		usage("Некорректный фильтр состояния.")
	}
	defs := obj(schema("record")["definitions"])
	for _, t := range types {
		if defs[t] == nil || t != strings.ToUpper(t) || state != "" && t != "QST" {
			usage("Несовместимый --type " + t)
		}
	}
	if kind != "" {
		ts := types
		if len(ts) == 0 {
			ts = []string{"REQ", "ART", "ARCH"}
		}
		ok := false
		for _, t := range ts {
			list := arr(obj(obj(obj(defs[t])["properties"])["kind"])["enum"])
			if len(list) == 0 {
				usage("--kind несовместим с " + t)
			}
			ok = ok || slices.Contains(list, any(kind))
		}
		if !ok {
			usage("Неизвестный --kind " + kind)
		}
	}
	return func(id string, d *doc) bool {
		return (len(types) == 0 || slices.Contains(types, typ(id))) && (kind == "" || d.fields["kind"] == kind) && (state == "" || d.state() == state)
	}
}
func (r *request) fts(query [][]string) map[string]bool {
	if r.preview || r.draft != nil {
		return nil
	}
	var seq, algo int
	if r.tx.QueryRow("SELECT seq,algorithm FROM index_state").Scan(&seq, &algo) != nil || seq != r.seq || algo != 1 || seq == 1 {
		return nil
	}
	terms := map[string]bool{}
	for _, group := range query {
		for _, w := range group {
			if w != "" {
				terms[w] = true
			}
		}
	}
	if len(terms) == 0 || len(terms) > 256 {
		return nil
	}
	rows, e := r.tx.Query("SELECT id FROM search WHERE search MATCH ?", `"`+strings.Join(keys(terms), `" OR "`)+`"`)
	must(e)
	defer rows.Close()
	found := map[string]bool{}
	for rows.Next() {
		var id string
		must(rows.Scan(&id))
		found[id] = true
	}
	must(rows.Err())
	return found
}

// Keep the document score independent of the best passage within it.
func scoreDocument(query [][]string, weights map[string]int) int {
	score := 0
	for _, group := range query {
		best := weights[group[0]]
		for _, t := range group[1:] {
			best = max(best, weights[t]*3/5)
		}
		score += best
	}
	return score
}

func (q *searchQuery) rank(id string, d *doc) (int, M) {
	title := d.title()
	item := M{"id": id, "title": title}
	if q.raw == "" {
		item["reason"], item["snippet"] = "list", snippet(d.content(), 0, 0)
		return 1, item
	}
	if strings.EqualFold(id, q.raw) {
		item["reason"], item["snippet"] = "id", title
		return 1000000, item
	}
	m := matchSet{query: q, weights: map[string]int{}}
	values(d.fields, "", func(field, value string) {
		switch {
		case field == "/title" || field == "/question":
			m.scan(field, value, "title", 12, false)
		case strings.HasPrefix(field, "/aliases/"):
			m.scan(field, value, "term", 13, false)
		default:
			m.scan(field, value, "text", 7, field == "/body")
		}
	})
	if isText(d.asset) {
		name := strings.ToLower(str(d.fields["file"]))
		m.scan("/asset", string(d.asset), "asset", 6, strings.HasSuffix(name, ".md") || strings.HasSuffix(name, ".markdown"))
	}
	// BRD has a computed title. Its navigable text lives in /body.
	if typ(id) == "BRD" {
		for _, t := range tokens(title) {
			m.weights[t] = max(m.weights[t], 12)
		}
	}
	score := scoreDocument(q.groups, m.weights)
	if score > 0 && strings.Contains(strings.ToLower(title), strings.ToLower(q.raw)) {
		score += 40
	}
	if score > 0 {
		m.fill(item, str(d.fields["file"]))
	}
	return score, item
}
func (r *request) find(q string, s snapshot) []M {
	q = strings.TrimSpace(q)
	accept := r.filters()
	groups := s.expand(q)
	query := newSearchQuery(q, groups)
	available := r.fts(groups)
	items := []M{}
	scores := map[string]int{}
	for _, id := range keys(s) {
		d := s[id]
		if !accept(id, d) || available != nil && !available[id] && !strings.EqualFold(id, q) {
			continue
		}
		score, item := query.rank(id, d)
		if score == 0 {
			continue
		}
		scores[id] = score
		if k := str(d.fields["kind"]); k != "" {
			item["kind"] = k
		}
		items = append(items, item)
	}
	slices.SortStableFunc(items, func(a, b M) int { return scores[str(b["id"])] - scores[str(a["id"])] })
	return items
}
