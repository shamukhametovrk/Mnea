package main

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestPassageBoundaries(t *testing.T) {
	find := func(q string, fields M) M {
		t.Helper()
		d := &doc{fields: fields}
		query := newSearchQuery(q, snapshot{}.expand(q))
		score, hit := query.rank("REQ-001", d)
		if score == 0 {
			t.Fatal("no result for", q)
		}
		return hit
	}
	criteria := M{"title": "Текущие правила", "acceptance_criteria": []any{
		M{"given": "Перемещение", "then": "запрещено"},
		M{"given": "Перемещение очень строго запрещено", "then": "Перемещение тут запрещено"},
	}}
	for _, q := range []string{"перемещение запрещено", "запрещено перемещение"} {
		result := find(q, criteria)
		if obj(result["location"])["field"] != "/acceptance_criteria/1/then" || result["snippet"] != "Перемещение тут запрещено" {
			t.Errorf("wrong field %v", result)
		}
	}
	q := "ОТКРЫТЬ  архив"
	hit := find(q, M{"body": "# Начало\nОткрыть архив.\n# Конец\nОткрыть архив."})
	if hit["more_matches"] != true || obj(hit["location"])["section"] != "Начало" || strings.Contains(str(hit["snippet"]), "Конец") {
		t.Fatal(hit)
	}
	hit = find("вход", M{"title": "Подвход", "statement": "🔎 Вход."})
	if obj(hit["location"])["field"] != "/statement" {
		t.Fatal(hit)
	}
	hit = find("планы книги", M{"body": "# Тест\nПланы\n# Книги\nПланы или книги"})
	if obj(hit["location"])["section"] != "Книги" {
		t.Fatal(hit)
	}
	hit = find("статус", M{"body": "# Записи\n~~~\n# Образец\n~~~\nСтатус"})
	if obj(hit["location"])["section"] != "Записи" {
		t.Fatal(hit)
	}
}

func TestFindPassage(t *testing.T) {
	root := t.TempDir()
	rev := str(checkCall(t, root, 0, "init")["revision"])
	content := "# Правила\r\n\r\n## Обычный режим\r\n\r\nПеремещение разрешено.\r\n\r\n" +
		strings.Repeat("Описание других возможностей.\r\n", 40) + "\r\n## Исключение\r\n\r\n📌 Перемещение запрещено в архиве.\r\n"
	must(os.WriteFile(filepath.Join(root, "rules.md"), []byte(content), 0600))
	plan := filepath.Join(root, "plan.json")
	must(os.WriteFile(plan, asJSON(M{"v": 1, "base": rev, "changes": []M{
		{"op": "create", "type": "SRC", "set": M{"title": "Перемещение", "file": "rules.md"}, "attach": "rules.md"},
	}}), 0600))
	p := obj(checkCall(t, root, 0, "plan", plan)["data"])
	rev = str(checkCall(t, root, 0, "apply", str(p["plan"]))["revision"])
	for _, q := range []string{"Перемещение запрещено", "запрещено перемещение"} {
		result := checkCall(t, root, 0, "find", q, "--at", rev)
		items := arr(obj(result["data"])["items"])
		if len(items) != 1 {
			t.Fatalf("%s: %v", q, items)
		}
		hit := obj(items[0])
		want := M{"field": "/asset", "file": "rules.md", "section": "Правила > Исключение", "line": float64(50), "column": float64(3), "length": float64(len([]rune("Перемещение запрещено")))}
		if hit["reason"] != "asset" || !strings.Contains(str(hit["snippet"]), "Перемещение запрещено в архиве") || !reflect.DeepEqual(hit["location"], want) {
			t.Errorf("%s: %v", q, hit)
		}
	}
}
