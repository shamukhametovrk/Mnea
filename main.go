package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"
)

const version = "2.0.0-dev.1"

type M = map[string]any
type request struct {
	browser          bool
	ws               *localWorkspace
	scope, filename  string
	rawAsset         bool
	assetBytes       []byte
	op               *operation
	workspaceProject string

	boundPlan             string
	proposalPage, preview bool
	recordsOnly           bool
	draft                 snapshot
	input                 *input
	templateHash          string
	cmd, root, rev        string
	args                  []string
	flags                 map[string][]string
	issues                []M
	tx                    *sql.Tx
	seq                   int
	serve                 func()
}
type failure struct {
	status int
	issues []M
}

func issue(code, msg string) M          { return M{"severity": "error", "code": code, "message": msg} }
func fail(status int, code, msg string) { panic(failure{status, []M{issue(code, msg)}}) }
func usage(msg string)                  { fail(2, "USAGE", msg) }
func (r *request) warn(code, msg string) {
	r.issues = append(r.issues, M{"severity": "warning", "code": code, "message": msg})
}
func must(err error) {
	if err == nil {
		return
	}
	if errors.Is(err, sql.ErrNoRows) {
		fail(4, "NOT_FOUND", "Запись или редакция не найдена.")
	}
	if strings.Contains(err.Error(), "SQLITE_BUSY") || strings.Contains(err.Error(), "SQLITE_LOCKED") {
		fail(7, "BUSY", err.Error())
	}
	fail(7, "IO_ERROR", err.Error())
}
func str(v any) string    { s, _ := v.(string); return s }
func arr(v any) []any     { a, _ := v.([]any); return a }
func obj(v any) M         { m, _ := v.(M); return m }
func asJSON(v any) []byte { b, e := json.Marshal(v); must(e); return b }
func nullable(v string) any {
	if v == "" {
		return nil
	}
	return v
}
func (r *request) flag(k string) string {
	if len(r.flags[k]) == 0 {
		return ""
	}
	return r.flags[k][0]
}
func (r *request) has(k string) bool { return len(r.flags[k]) != 0 }
func (r *request) number(k string, d, lo, hi int) int {
	if !r.has(k) {
		return d
	}
	n, e := strconv.Atoi(r.flag(k))
	if e != nil || n < lo || n > hi {
		usage(fmt.Sprintf("--%s от %d до %d", k, lo, hi))
	}
	return n
}

type command struct {
	syntax, example, description, flags string
	min, max                            int
}

var commands = map[string]command{
	"migrate":    {"[--dry-run]", "migrate --dry-run", "Проверить и обновить формат базы с резервной копией.", "dry-run", 0, 0},
	"web":        {"[--background] [--no-open] [--port N]", "web", "Рабочая область владельца.", "background no-open port", 0, 0},
	"review":     {"list|show|submit|source|comment|resolve|decide|replace|link|take|publish-edit ...", "review list --json", "Согласование точной версии. Для записи нужны --key и метка --if-seen для уже переданной версии.", "state cursor key if-seen title text comment reason target reply background no-open", 1, 3},
	"discussion": {"show|comment|resolve REV [COMMENT]", "discussion show r_example --json", "Обсуждение опубликованной редакции.", "key if-seen text target reply", 2, 3},
	"draft":      {"list|show|new|save|rebase|check|publish|discard|copy|upload ...", "draft list --json", "Черновики рабочей области. Запись с --key и --if-seen для изменений.", "key if-seen", 1, 3},
	"receipt":    {"KEY", "receipt request_1 --json", "Восстановить результат операции.", "", 1, 1},
	"init":       {"[--update-instructions] [--dry-run]", "init --dry-run", "Подготовить текущую папку. --update-instructions обновляет целый блок существующего проекта. --dry-run только показывает будущие действия.", "dry-run update-instructions", 0, 0},
	"status":     {"", "status --json", "Корень, состояние инструкций, текущая редакция, число открытых вопросов и следующий BR.", "", 0, 0},
	"schema":     {"NAME", "schema REQ", "Имена: change, record, response, BRD, BR, BRL, UC, REQ, TERM, ARCH, ART, SRC, QST, GUIDE.", "", 1, 1},
	"view":       {"[REF | --plan PLAN] [--port N] [--no-open] [--background]", "view BRD --no-open", "Открыть документ или предложение в браузере. --background запускает фоновый просмотр одного плана без открытия окна.", "port no-open plan background", 0, 1},
	"find":       {"[QUERY] [--type TYPE] [--kind KIND] [--state STATE] [--limit N] [--cursor TOKEN] [--at REV]", "find карточки --type REQ", "Поиск. Без запроса выводит список. --type можно повторять. Лимит по умолчанию 20 (1–100).", "type kind state limit cursor at version plan", 0, 1},
	"show":       {"REF... [--at REV | --plan PLAN] [--asset | --context]", "show REQ-001 --context", "Чтение в указанном порядке. --context добавляет прямые связи в обе стороны. --asset читает один оригинал.", "asset context at plan version", 1, 1000000},
	"trace":      {"REF [--direction in|out|both] [--depth N] [--mentions] [--at REV]", "trace TERM-001 --mentions", "Связи в обе стороны, по умолчанию один переход (1–5). Для TERM можно запросить упоминания.", "direction depth mentions at version plan", 1, 1},
	"check":      {"[--at REV]", "check --json", "Проверить все записи и связи.", "at", 0, 0},
	"plan":       {"FILE | - | --show PLAN", "plan change.yaml --json", "Проверить YAML/JSON и подготовить изменение на 24 часа. - читает stdin. --show открывает готовый план.", "show from-version if-seen key", 0, 1},
	"apply":      {"PLAN", "apply p_example", "После подтверждения владельца сохранить ровно одну редакцию. При потере ответа повторите тот же идентификатор.", "", 1, 1},
	"history":    {"[REF] [--limit N] [--cursor TOKEN]", "history BRD", "Последние изменения, по умолчанию 20 (1–100).", "limit cursor", 0, 1},
	"diff":       {"FROM TO [REF]", "diff r_example current BRD", "Сравнить редакции или один материал между ними.", "", 2, 3},
}

func help(name string) {
	if name == "" {
		fmt.Println("Mnea", version, "· управление проектной документацией\nВ корне выполните mnea init, затем mnea view.\nКоманды: init status schema view web migrate find show trace check plan apply history diff review discussion draft receipt\nСправка: mnea COMMAND --help · mnea --version")
		return
	}
	c := commands[name]
	fmt.Printf("mnea %s %s [--root DIR] [--json]\n%s\nПример: mnea %s\nПо умолчанию используется текущая редакция. --root задаёт точный корень.\nКоды выхода: 1 сбой, 2 ввод, 3 проект, 4 не найдено, 5 данные, 6 конфликт, 7 ресурс.\n", name, c.syntax, c.description, c.example)
}
func (r *request) parse(tokens []string) {
	c, ok := commands[r.cmd]
	if !ok {
		usage("Неизвестная команда. Выполните mnea --help.")
	}
	r.flags = map[string][]string{}
	stop := false
	for i := 0; i < len(tokens); i++ {
		t := tokens[i]
		if !stop && t == "--" {
			stop = true
			continue
		}
		if stop || !strings.HasPrefix(t, "-") || t == "-" {
			r.args = append(r.args, t)
			continue
		}
		k := strings.TrimPrefix(t, "--")
		if k == t || !slices.Contains(strings.Fields(c.flags+" root json"), k) || r.has(k) && k != "type" && k != "comment" {
			usage("Неизвестный или повторный параметр " + t)
		}
		val := "true"
		if !slices.Contains([]string{"json", "no-open", "background", "dry-run", "update-instructions", "asset", "context", "mentions"}, k) {
			i++
			if i >= len(tokens) || tokens[i] == "" || strings.HasPrefix(tokens[i], "--") {
				usage("Ожидается значение " + t)
			}
			val = tokens[i]
		}
		r.flags[k] = append(r.flags[k], val)
	}
	if len(r.args) < c.min || len(r.args) > c.max || r.cmd == "plan" && (r.has("show") == (len(r.args) == 1)) {
		usage("Синтаксис: mnea " + r.cmd + " " + c.syntax)
	}
	if r.has("version") && (r.has("at") || r.has("plan")) || r.has("at") && r.has("plan") || r.has("asset") && (len(r.args) != 1 || r.has("context")) || r.has("mentions") && (r.has("depth") || r.has("direction")) {
		usage("Несовместимые параметры")
	}
	if r.cmd == "plan" && (r.has("from-version") && r.has("show") || !r.has("from-version") && (r.has("if-seen") || r.has("key"))) {
		usage("Укажите файл и источник для замены или используйте обычный план.")
	}
	if r.cmd == "view" && r.has("background") && (!r.has("plan") || r.has("port")) {
		usage("--background требует --plan и автоматический выбор порта.")
	}
	if r.cmd == "view" && r.has("plan") && len(r.args) > 0 {
		usage("Укажите документ или план.")
	}
}
func (r *request) execute(tokens []string) (out M, status int) {
	out = M{"v": 1, "command": nullable(r.cmd), "ok": false, "data": nil}
	r.issues = []M{}
	defer func() {
		if x := recover(); x != nil {
			if e, ok := x.(failure); ok {
				status = e.status
				r.issues = append(r.issues, e.issues...)
			} else {
				status = 1
				r.issues = append(r.issues, issue("INTERNAL", fmt.Sprint(x)))
			}
			out["data"] = nil
		}
		out["issues"] = r.issues
		out["revision"] = nullable(r.rev)
	}()
	if tokens != nil {
		r.parse(tokens)
	}
	if r.cmd == "web" || r.cmd == "migrate" || r.cmd == "review" || r.cmd == "draft" || r.cmd == "discussion" || r.cmd == "receipt" || r.has("from-version") || r.has("version") {
		out["v"] = 2
		if r.op == nil {
			r.cliOperation()
		}
		if r.op != nil {
			out["command"] = r.op.name()
		} else if r.cmd == "review" {
			out["command"] = "review.link"
		}
	}
	out["data"] = r.run()
	out["ok"] = true
	return
}
func (r *request) run() M {
	if r.cmd == "schema" {
		name := r.args[0]
		return M{"name": name, "schema": schema(name)}
	}
	r.root = resolve(r.flag("root"), r.cmd == "init")
	if r.cmd == "init" {
		return r.initProject()
	}
	if r.cmd == "migrate" {
		return r.migrate()
	}
	write := r.op != nil && r.op.write || r.cmd == "apply" || r.cmd == "plan" && !r.has("show")
	if r.cmd == "plan" && write && r.op == nil {
		r.input = readInput(r.args[0])
	}
	db := openStore(r.root, write)
	defer db.Close()
	tx, e := db.Begin()
	must(e)
	r.tx = tx
	defer tx.Rollback()
	r.verify(false)
	if r.workspaceProject != "" && r.workspaceProject != r.projectID() {
		fail(3, "FORBIDDEN", "Изменился проект. Откройте рабочую область заново.")
	}
	if write || r.op != nil || r.cmd == "web" || r.cmd == "review" {
		r.requireV2(write)
	}
	r.selectRev(r.flag("at"))
	if r.preview || r.proposalPage {
		result := r.readProposal()
		if r.proposalPage {
			must(tx.Commit())
			return result
		}
	}
	var data M
	switch {
	case r.op != nil:
		data = r.operate()
	case r.cmd == "web" || r.cmd == "review":
		scope := "workspace"
		if r.cmd == "review" {
			scope = "review:" + r.args[1]
			r.reviewRow(r.args[1])
		}
		project := r.projectID()
		must(tx.Commit())
		return r.startWorkspace(scope, project)
	case r.cmd == "status":
		data = r.status()
		if r.boundPlan != "" {
			data["proposal"] = r.proposalState(r.boundPlan)
		}
	case r.cmd == "view":
		if r.has("plan") && pinned(tx, r.flag("plan")) {
			changed("REVIEW_REQUIRED", "Откройте версию в рабочей области.")
		}
		if r.has("background") {
			plan := r.flag("plan")
			switch r.proposalState(plan)["state"] {
			case "pending":
				// Do not hold a read lock during process startup or HTTP probes.
				must(tx.Commit())
				return r.launchReview(plan)
			case "expired":
				fail(6, "PLAN_EXPIRED", "Срок плана истёк.")
			case "stale":
				stale()
			case "published":
				fail(4, "PLAN_NOT_FOUND", "Предложение уже опубликовано.")
			default:
				fail(4, "PLAN_NOT_FOUND", "Предложение не найдено.")
			}
		}
		data = r.view()
	case slices.Contains([]string{"show", "find", "history", "trace", "check", "diff"}, r.cmd):
		data = r.readData()
	default:
		data = r.work()
	}
	must(tx.Commit())
	if write {
		checkpoint("after-commit")
	}
	return data
}
func printHuman(r *request, out M) {
	for _, i := range r.issues {
		fmt.Fprintln(os.Stderr, i["code"], i["message"], str(i["id"]), str(i["field"]), str(i["target"]))
	}
	data := obj(out["data"])
	if data == nil {
		return
	}
	switch r.cmd {
	case "schema":
		data = obj(data["schema"])
	case "diff":
		for _, c := range data["changes"].([]M) {
			fmt.Println(c["id"])
			for _, field := range c["fields"].([]M) {
				fmt.Println("  " + str(field["field"]))
				for _, side := range []string{"before", "after"} {
					if value, ok := field[side]; ok {
						prefix := "- "
						if side == "after" {
							prefix = "+ "
						}
						s, ok := value.(string)
						if !ok {
							s = string(asJSON(value))
						}
						for _, line := range strings.Split(s, "\n") {
							fmt.Println(prefix + line)
						}
					}
				}
			}
			if c["asset"] != nil {
				fmt.Println("  Вложение", string(asJSON(c["asset"])))
			}
		}
		return
	case "view", "web":
		fmt.Println(data["url"])
		return
	case "show":
		if r.has("asset") {
			fmt.Print(data["content"])
			return
		}
	case "find":
		for _, v := range data["items"].([]M) {
			fmt.Printf("%s  %s\n", v["id"], v["title"])
			if loc := obj(v["location"]); loc != nil {
				label := str(loc["file"])
				if label == "" {
					label = str(loc["field"])
				}
				fmt.Printf("%s:%d:%d", label, loc["line"], loc["column"])
				if section := str(loc["section"]); section != "" {
					fmt.Print("  ", section)
				}
				if v["more_matches"] == true {
					fmt.Print("  (есть другие совпадения)")
				}
				fmt.Println()
			}
			fmt.Println(v["snippet"])
		}
		return
	}
	b, _ := json.MarshalIndent(data, "", "  ")
	fmt.Println(string(b))
}
func main() {
	argv := os.Args[1:]
	if len(argv) == 0 || argv[0] == "--help" {
		help("")
		return
	}
	if argv[0] == "--version" {
		fmt.Println("mnea", version, "· CLI v1 + v2")
		return
	}
	if _, ok := commands[argv[0]]; ok && len(argv) == 2 && argv[1] == "--help" {
		help(argv[0])
		return
	}
	r := &request{cmd: argv[0]}
	out, n := r.execute(argv[1:])
	flags := argv[1:]
	if end := slices.Index(flags, "--"); end >= 0 {
		flags = flags[:end]
	}
	if slices.Contains(flags, "--json") {
		fmt.Println(string(asJSON(out)))
	} else {
		printHuman(r, out)
	}
	if n == 0 && r.serve != nil {
		r.serve()
	}
	os.Exit(n)
}
