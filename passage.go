package main

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

type searchQuery struct {
	raw    string
	groups [][]string
	phrase *regexp.Regexp
	// An occurrence can satisfy only one group, even for overlapping aliases.
	owner map[string]string
}

func newSearchQuery(raw string, groups [][]string) *searchQuery {
	q := &searchQuery{raw: raw, groups: groups, owner: map[string]string{}}
	for _, group := range groups {
		for _, t := range group {
			if prev, ok := q.owner[t]; !ok || group[0] < prev {
				q.owner[t] = group[0]
			}
		}
	}
	for _, group := range groups {
		q.owner[group[0]] = group[0]
	}
	if len(groups) != 0 {
		parts := strings.Fields(raw)
		for i, v := range parts {
			parts[i] = regexp.QuoteMeta(v)
		}
		// Extremely long queries can exceed the regexp compiler's size limit.
		q.phrase, _ = regexp.Compile("(?i)" + strings.Join(parts, "\\s+"))
	}
	return q
}

type passage struct {
	field, text, section, reason    string
	base, limit, start, end         int // section bounds, then match relative to section
	exact                           bool
	coverage, direct, width, weight int
}
type matchSet struct {
	query   *searchQuery
	weights map[string]int
	best    passage
	more    bool
}

func (m *matchSet) consider(p passage) {
	b := m.best
	switch {
	case b.text == "":
	case p.exact != b.exact:
		if !p.exact {
			return
		}
	case p.coverage != b.coverage:
		if p.coverage < b.coverage {
			return
		}
	case p.direct != b.direct:
		if p.direct < b.direct {
			return
		}
	case p.coverage > 1 && p.width != b.width:
		if p.width > b.width {
			return
		}
	case p.weight != b.weight:
		if p.weight < b.weight {
			return
		}
	default:
		m.more = true
		return
	}
	m.best, m.more = p, false
}

// Never form a passage from words in separate fields or Markdown sections.
func (m *matchSet) scan(field, text, reason string, weight int, markdown bool) {
	p := passage{field: field, text: text, reason: reason, weight: weight}
	if markdown {
		var path []string
		var levels []int
		headings([]byte(text), func(level, start, _ int, name string) {
			m.section(p, start)
			for len(levels) > 0 && levels[len(levels)-1] >= level {
				levels, path = levels[:len(levels)-1], path[:len(path)-1]
			}
			levels, path = append(levels, level), append(path, name)
			p.base, p.section = start, strings.Join(path, " > ")
		})
	}
	m.section(p, len(text))
}

func isWordRune(r rune) bool { return unicode.IsLetter(r) || unicode.IsNumber(r) }

func (m *matchSet) section(p passage, end int) {
	p.limit = end
	text := p.text[p.base:end]
	if text == "" {
		return
	}
	if re := m.query.phrase; re != nil {
		for _, span := range re.FindAllStringIndex(text, -1) {
			a, b := span[0], span[1]
			before, _ := utf8.DecodeLastRuneInString(text[:a])
			after, _ := utf8.DecodeRuneInString(text[b:])
			first, _ := utf8.DecodeRuneInString(text[a:b])
			last, _ := utf8.DecodeLastRuneInString(text[a:b])
			if isWordRune(before) && isWordRune(first) || isWordRune(after) && isWordRune(last) {
				continue
			}
			p.start, p.end, p.exact = a, b, true
			m.consider(p)
		}
	}
	// The best window ends at a matching word. Keep at most one snippet's
	// worth of preceding hits, counting each different query stem once.
	const spanLimit = 170
	type occurrence struct {
		start  int
		group  string
		direct bool
	}
	var hits []occurrence
	seen := map[string]bool{}
	for _, pos := range word.FindAllStringIndex(text, -1) {
		a, b := pos[0], pos[1]
		t := stem(text[a:b])
		group, ok := m.query.owner[t]
		if !ok {
			continue
		}
		m.weights[t] = max(m.weights[t], p.weight)
		if m.best.exact {
			continue
		}
		for len(hits) > 0 && (b-hits[0].start > spanLimit*utf8.UTFMax || utf8.RuneCountInString(text[hits[0].start:b]) > spanLimit) {
			hits = hits[1:]
		}
		hits = append(hits, occurrence{a, group, t == group})
		clear(seen)
		c := p
		c.end = b
		for j := len(hits) - 1; j >= 0; j-- {
			h := hits[j]
			direct, exists := seen[h.group]
			if exists && (direct || !h.direct) {
				continue
			}
			if !exists {
				c.coverage++
			}
			if h.direct {
				c.direct++
			}
			seen[h.group] = h.direct
			c.start = h.start
			c.width = utf8.RuneCountInString(text[c.start:b])
			c.reason = p.reason
			if c.direct == 0 {
				c.reason = "term"
			}
			m.consider(c)
		}
	}
}

func (m *matchSet) fill(item M, file string) {
	p := m.best
	if p.text == "" {
		item["reason"], item["snippet"] = "title", item["title"]
		return
	}
	start, end := p.base+p.start, p.base+p.end
	lineStart := strings.LastIndexByte(p.text[:start], '\n') + 1
	loc := M{
		"field":  p.field,
		"line":   1 + strings.Count(p.text[:start], "\n"),
		"column": 1 + utf8.RuneCountInString(p.text[lineStart:start]),
		"length": utf8.RuneCountInString(strings.ReplaceAll(p.text[start:end], "\r\n", "\n")),
	}
	if p.section != "" {
		loc["section"] = p.section
	}
	if p.field == "/asset" {
		loc["file"] = file
	}
	if m.more {
		item["more_matches"] = true
	}
	item["location"], item["reason"] = loc, p.reason
	item["snippet"] = snippet(p.text[p.base:p.limit], p.start, p.end)
}
