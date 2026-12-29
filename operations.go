package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"io"
	"os"
	"slices"
	"strings"
	"unicode/utf8"
)

// operation is the transport-neutral input to a single local transaction.
type operation struct {
	group, action, id, key, seen, scope, channel string
	body                                         M
	file                                         []byte
	files                                        map[int][]byte
	write                                        bool
}

func (o *operation) name() string {
	if o.group == "receipt" || o.group == "plan" {
		return o.group
	}
	if slices.Contains([]string{"accept", "return", "reject"}, o.action) {
		return "review.decide"
	}
	return o.group + "." + o.action
}
func (o *operation) address() string { return o.group + ":" + o.id }
func badRequest(s string)            { fail(2, "BAD_REQUEST", s) }
func forbidden() {
	fail(3, "FORBIDDEN", "Эта операция недоступна по данной ссылке.")
}
func changed(code, msg string) { fail(6, code, msg) }
func requireStamp(got, want string) {
	if got == "" {
		changed("STAMP_REQUIRED", "Сначала откройте сравнение.")
	}
	if got != want {
		changed("STAMP_CHANGED", "Данные изменились. Покажите новый вариант перед решением.")
	}
}
func strictObject(b []byte) M {
	if !utf8.Valid(b) || !json.Valid(b) {
		badRequest("Нужен объект JSON в UTF-8.")
	}
	d := json.NewDecoder(bytes.NewReader(b))
	d.UseNumber()
	readJSONTokens(d)
	var m M
	if json.Unmarshal(b, &m) != nil || m == nil {
		badRequest("Нужен объект JSON.")
	}
	return m
}
func fileBytes(path string) []byte {
	var b []byte
	var e error
	if path == "-" {
		b, e = io.ReadAll(os.Stdin)
	} else {
		b, e = os.ReadFile(path)
	}
	must(e)
	return b
}
func jsonBody(path string) M {
	return strictObject(bytes.TrimPrefix(fileBytes(path), []byte{239, 187, 191}))
}
func (r *request) cliOperation() {
	if r.cmd == "review" || r.cmd == "discussion" || r.cmd == "draft" {
		options := map[string]string{"link": "background no-open", "list": "state cursor", "submit": "title", "decide": "reason comment", "comment": "text target reply"}
		for flag := range r.flags {
			if !slices.Contains(strings.Fields("root json key if-seen "+options[r.args[0]]), flag) {
				usage("Недопустимый параметр --" + flag)
			}
		}
	}
	if r.cmd == "web" || r.cmd == "migrate" || r.has("version") {
		return
	}
	a := r.args
	o := &operation{channel: "cli", scope: "workspace", group: r.cmd, action: a[0], body: M{}, key: r.flag("key"), seen: r.flag("if-seen")}
	validCount := func(n int) {
		if len(a) != n {
			usage("Проверьте параметры команды " + r.cmd)
		}
	}
	if len(a) > 1 {
		o.id = a[1]
	}
	switch r.cmd {
	case "review", "discussion":
		if r.cmd == "discussion" && !slices.Contains([]string{"show", "comment", "resolve"}, o.action) {
			usage("Доступны show, comment, resolve.")
		}
		switch o.action {
		case "link":
			validCount(2)
			return
		case "list":
			validCount(1)
			o.body = M{"state": r.flag("state"), "cursor": r.flag("cursor")}
		case "show", "source", "take":
			validCount(2)
		case "submit":
			validCount(2)
			o.body = M{"plan": o.id, "title": r.flag("title")}
			o.id = ""
		case "decide":
			validCount(3)
			o.action = a[2]
			if !slices.Contains([]string{"return", "accept", "reject"}, o.action) {
				usage("Выберите accept, return или reject.")
			}
			if r.has("reason") {
				o.body["reason"] = r.flag("reason")
			}
			if r.has("comment") {
				var ids []any
				for _, c := range r.flags["comment"] {
					ids = append(ids, c)
				}
				o.body["comments"] = ids
			}
		case "comment":
			validCount(2)
			o.body["text"] = r.flag("text")
			if r.has("target") {
				o.body["target"] = r.flag("target")
			}
			if r.has("reply") {
				o.body["reply_to"] = r.flag("reply")
			}
		case "replace", "publish-edit":
			validCount(3)
			o.body["plan"] = a[2]
		case "resolve":
			validCount(3)
			o.body["comment"] = a[2]
		default:
			usage("Неизвестное действие с предложением.")
		}
	case "draft":
		switch o.action {
		case "list":
			validCount(1)
		case "new":
			validCount(2)
			o.body = jsonBody(a[1])
			o.id = ""
		case "save", "rebase":
			validCount(3)
			o.body = jsonBody(a[2])
		case "publish":
			validCount(3)
			o.body["plan"] = a[2]
		case "show", "copy", "check", "discard":
			validCount(2)
		case "upload":
			validCount(3)
			o.file = fileBytes(a[2])
		default:
			usage("Неизвестное действие с черновиком.")
		}
	case "receipt":
		o.id = a[0]
		o.action = "show"
	case "plan":
		o.action = "prepare"
		o.id = r.flag("from-version")
		o.body, o.files = replacementFile(a[0])
	}
	o.write = !slices.Contains([]string{"list", "show", "source", "file"}, o.action)
	r.op = o
}

var operationFields = map[string]string{
	"submit": "plan title", "replace": "plan", "publish-edit": "plan", "take": "", "accept": "", "return": "reason comments",
	"reject": "reason", "comment": "target text reply_to", "resolve": "comment", "upload": "", "check": "", "discard": "", "copy": "",
	"publish": "plan", "new": "base changes reason", "save": "changes reason", "rebase": "changes base reason source_stamp confirmed_targets",
	"prepare": "base changes confirmed_targets",
}

func checkFields(m M, fields string) {
	for k := range m {
		if !slices.Contains(strings.Fields(fields), k) {
			badRequest("Недопустимое поле " + k)
		}
	}
}
func (o *operation) normalize() {
	if len(o.key) == 0 || len(o.key) > 200 || strings.TrimSpace(o.key) != o.key {
		badRequest("Укажите ключ повтора операции.")
	}
	fields, ok := operationFields[o.action]
	if !ok {
		badRequest("Неизвестное действие.")
	}
	checkFields(o.body, fields)
	for k, v := range o.body {
		switch k {
		case "changes", "confirmed_targets":
			if arr(v) == nil {
				badRequest("Нужен список операций.")
			}
		case "comments":
			ids := []string{}
			if arr(v) == nil {
				badRequest("Нужен список замечаний.")
			}
			for _, item := range arr(v) {
				if str(item) == "" {
					badRequest("Укажите замечание.")
				}
				ids = append(ids, str(item))
			}
			slices.Sort(ids)
			o.body[k] = slices.Compact(ids)
		case "target":
			if v == nil {
				delete(o.body, k)
				continue
			}
			if str(v) == "" {
				badRequest("Неизвестный адрес.")
			}
		default:
			s, ok := v.(string)
			if !ok {
				badRequest("Нужна строка в " + k)
			}
			if k == "title" || k == "reason" || k == "text" {
				s = strings.TrimSpace(s)
				o.body[k] = s
			}
			if k == "reason" && s == "" {
				delete(o.body, k)
			}
		}
	}
	if o.action == "comment" && str(o.body["text"]) == "" {
		badRequest("Введите замечание.")
	}
	if o.action == "submit" && (str(o.body["title"]) == "" || utf8.RuneCountInString(str(o.body["title"])) > 160) {
		badRequest("Название должно содержать от 1 до 160 символов.")
	}
	if utf8.RuneCountInString(str(o.body["reason"])) > 4000 || utf8.RuneCountInString(str(o.body["text"])) > 4000 {
		badRequest("Допускается до 4000 символов.")
	}
	if strings.Contains(" submit replace publish-edit publish ", " "+o.action+" ") && str(o.body["plan"]) == "" {
		badRequest("Укажите план.")
	}
}
func (r *request) tick() { run(r.tx, "UPDATE activity SET tick=tick+1") }
func (r *request) activity() int {
	var t int
	must(r.tx.QueryRow("SELECT tick FROM activity").Scan(&t))
	return t
}

func (r *request) operate() M {
	o := r.op
	if !o.write && o.group != "receipt" {
		return r.dispatch()
	}
	var fingerprint string
	key := o.key
	if o.write {
		o.normalize()
		fs := map[int]string{}
		for i, b := range o.files {
			fs[i] = digest(b)
		}
		fingerprint = digest(asJSON([]any{r.projectID(), o.address(), o.action, o.seen, o.body, digest(o.file), fs}))
	} else {
		key = o.id
	}
	var stored, scope, raw, action string
	err := r.tx.QueryRow("SELECT fingerprint,scope,result,action FROM receipts WHERE request_key=?", key).Scan(&stored, &scope, &raw, &action)
	if err == nil {
		if o.scope != "workspace" && (o.scope != scope || !slices.Contains([]string{"accept", "reject", "return", "comment"}, action)) {
			forbidden()
		}
		if o.write && stored != fingerprint {
			changed("KEY_CONFLICT", "Ключ уже использован для другого действия.")
		}
		var saved M
		must(json.Unmarshal([]byte(raw), &saved))
		r.rev = str(saved["revision"])
		if !o.write {
			return saved
		}
		data := obj(saved["data"])
		// Recover transient projections without recording a second copy of the form.
		if o.group == "draft" {
			var alive bool
			if o.action == "check" {
				must(r.tx.QueryRow("SELECT EXISTS(SELECT 1 FROM temporary_plans WHERE plan_id=? AND expires_at>?)", data["plan"], clock().Unix()).Scan(&alive))
				if alive {
					for k, v := range r.changeSet(str(data["plan"]), false) {
						data[k] = v
					}
				}
			} else if data["draft"] != nil && data["save"] != nil {
				must(r.tx.QueryRow("SELECT EXISTS(SELECT 1 FROM drafts WHERE draft=? AND save=?)", data["draft"], data["save"]).Scan(&alive))
				if alive {
					return r.draftRow(str(data["draft"]))
				}
			}
		}
		return data
	}
	if err != sql.ErrNoRows || !o.write {
		must(err)
	}
	result := r.dispatch()
	// The receipt is compact even when a form or comparison contains megabytes of data.
	slim := M{}
	for k, v := range result {
		switch k {
		case "changes", "problems", "keys", "consequences", "titles", "affected", "assigned", "review_questions", "reason":
			continue
		}
		slim[k] = v
	}
	saved := M{"command": o.name(), "revision": r.rev, "data": slim}
	run(r.tx, "INSERT INTO receipts VALUES(?,?,?,?,?,?)", key, fingerprint, o.action, o.address(), string(asJSON(saved)), now())
	return result
}

func (r *request) dispatch() M {
	switch r.op.group {
	case "review", "discussion", "plan":
		return r.reviewAction()
	case "draft":
		return r.draftAction()
	}
	badRequest("Неизвестная команда.")
	return nil
}
