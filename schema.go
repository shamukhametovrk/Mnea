package main

import (
	"embed"
	"encoding/json"
	js "github.com/santhosh-tekuri/jsonschema/v6"
	"strings"
	"sync"
)

//go:embed spec/cli/*.schema.json spec/architecture/schema.sql
var resources embed.FS
var schemaCache sync.Map

func schemaPath(e error) string {
	var longest []string
	var walk func(*js.ValidationError)
	walk = func(v *js.ValidationError) {
		if len(v.InstanceLocation) > len(longest) {
			longest = v.InstanceLocation
		}
		for _, c := range v.Causes {
			walk(c)
		}
	}
	if v, ok := e.(*js.ValidationError); ok {
		walk(v)
	}
	return "/" + strings.Join(longest, "/")
}
func schema(name string) M {
	if x, ok := schemaCache.Load(name); ok {
		return x.(M)
	}
	base := name
	if name != "change" && name != "response" && name != "record" {
		base = "record"
	}
	raw, e := resources.ReadFile("spec/cli/" + base + ".schema.json")
	must(e)
	var m M
	must(json.Unmarshal(raw, &m))
	defs := obj(m["definitions"])
	if rev := obj(defs["revision"]); rev != nil {
		rev["pattern"] = strings.Replace(str(rev["pattern"]), "(?!current$)", "", 1)
		rev["not"] = M{"const": "current"}
	}
	if base != name {
		if name != strings.ToUpper(name) || defs[name] == nil {
			usage("Неизвестная схема " + name)
		}
		m = M{"$schema": m["$schema"], "definitions": defs, "$ref": "#/definitions/" + name}
	}
	schemaCache.Store(name, m)
	return m
}

var validators sync.Map

func validate(name string, v any) error {
	s, ok := validators.Load(name)
	if !ok {
		c := js.NewCompiler()
		uri := "https://docs.invalid/" + name + ".json"
		must(c.AddResource(uri, schema(name)))
		compiled, err := c.Compile(uri)
		must(err)
		validators.Store(name, compiled)
		s = compiled
	}
	return s.(*js.Schema).Validate(v)
}
