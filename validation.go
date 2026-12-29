package main

import (
	"bytes"
	"encoding/json"
	"path"
	"strings"
	"unicode/utf8"
)

// json.Valid has checked syntax. Inspect object tokens before decoding into maps.
func readJSONTokens(dec *json.Decoder) {
	tok, e := dec.Token()
	if e != nil {
		badInput(e.Error())
	}
	if tok != json.Delim('{') && tok != json.Delim('[') {
		return
	}
	seen := map[string]bool{}
	for dec.More() {
		if tok == json.Delim('{') {
			k, err := dec.Token()
			if err != nil {
				badInput(err.Error())
			}
			name := str(k)
			if seen[name] {
				badInput("Повтор поля " + name)
			}
			seen[name] = true
		}
		readJSONTokens(dec)
	}
	if _, e := dec.Token(); e != nil {
		badInput(e.Error())
	}
}
func fieldFailure(id, field, target string) {
	v := issue("INVALID_RECORD", "Поле не относится к "+id)
	if target != "" {
		v = issue("BROKEN_REF", "Неизвестное локальное имя "+target)
		v["target"] = target
	}
	v["id"] = id
	v["field"] = field
	panic(failure{5, []M{v}})
}
func assetPath(id string, d *doc) any {
	if file := str(d.fields["file"]); file != "" {
		return path.Join(path.Dir(docPath(id)), strings.ReplaceAll(file, "\\", "/"))
	}
	return nil
}
func isText(b []byte) bool { return !bytes.Contains(b, []byte{0}) && utf8.Valid(b) }
