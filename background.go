package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"time"

	"github.com/gofrs/flock"
)

var reviewIdle = 30 * time.Minute

// The cache holds only a loopback port. Bind the session to both the
// canonical project and its random plan, never to the port alone.
func reviewSession(root, plan string) string {
	return "review_" + digest([]byte(root+"\x00"+plan))
}

func portPath(root, plan string) (string, error) {
	dir, err := os.UserCacheDir()
	if err != nil {
		return "", err
	}
	key := digest([]byte(reviewSession(root, plan)))
	return filepath.Join(dir, "Mnea", "views", key+".port"), nil
}

func reviewURL(host, session string) string {
	return "http://" + host + "/?review=" + session + "#proposal"
}

func reviewBinding(root, plan string) string {
	return digest([]byte("Mnea reader\x00" + root + "\x00" + plan))
}

func (r *request) runningReview(path, plan string) string {
	b, err := os.ReadFile(path)
	port, parse := strconv.ParseUint(string(b), 10, 16)
	if err != nil || parse != nil || port == 0 {
		return ""
	}
	host := "127.0.0.1:" + strconv.Itoa(int(port))
	session := reviewSession(r.root, plan)
	client := http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{DisableKeepAlives: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	// Check the listener before sending any credential to a cached port.
	resp, err := client.Head("http://" + host + "/")
	if err != nil {
		return ""
	}
	resp.Body.Close()
	if resp.StatusCode != 200 || resp.Header.Get("X-Mnea-Binding") != reviewBinding(r.root, plan) {
		return ""
	}
	req, _ := http.NewRequest("HEAD", "http://"+host+"/api/proposal", nil)
	req.Header.Set("X-Mnea-Review", session)
	resp, err = client.Do(req)
	if err != nil {
		return ""
	}
	resp.Body.Close()
	if resp.StatusCode != 200 || resp.Header.Get("X-Mnea-Base") != r.rev {
		return ""
	}
	return reviewURL(host, session)
}

func (r *request) launchReview(plan string) M {
	path, err := portPath(r.root, plan)
	must(err)
	must(os.MkdirAll(filepath.Dir(path), 0700))
	lock := flock.New(filepath.Join(filepath.Dir(path), "launch.lock"))
	must(lock.Lock())
	defer lock.Unlock()
	if link := r.runningReview(path, plan); link != "" {
		return M{"url": link, "mode": "proposal"}
	}
	exe, err := os.Executable()
	must(err)
	child := exec.Command(exe, "view", "--root", r.root, "--plan", plan, "--no-open", "--json")
	child.Env = append(os.Environ(), "MNEA_REVIEW_CHILD=1")
	detachReader(child)
	pipe, err := child.StdoutPipe()
	must(err)
	must(child.Start())
	defer pipe.Close()
	started := false
	defer func() {
		if !started {
			_ = child.Process.Kill()
			_ = child.Wait()
		}
	}()
	timer := time.AfterFunc(15*time.Second, func() { _ = pipe.Close() })
	defer timer.Stop()
	var response struct {
		OK   bool
		Data struct{ URL string }
	}
	if err = json.NewDecoder(io.LimitReader(pipe, 1<<20)).Decode(&response); err != nil || !response.OK {
		fail(7, "VIEW_START", "Не удалось запустить просмотр предложения.")
	}
	address := r.runningReview(path, plan)
	if address == "" || response.Data.URL != address {
		fail(7, "VIEW_START", "Не удалось проверить ссылку на изменения.")
	}
	started = true
	_ = child.Process.Release()
	return M{"url": address, "mode": "proposal"}
}

// Only a background review exits on idle. A normal viewer runs until the owner stops it.
func (r *request) trackReview(port int) func() {
	path, err := portPath(r.root, r.flag("plan"))
	must(err)
	// Do not follow stale links in the local cache when writing.
	if err = os.Remove(path); err != nil && !os.IsNotExist(err) {
		must(err)
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	must(err)
	_, err = fmt.Fprint(f, port)
	closeErr := f.Close()
	must(err)
	must(closeErr)
	return func() {
		if b, err := os.ReadFile(path); err == nil && string(b) == strconv.Itoa(port) {
			_ = os.Remove(path)
		}
	}
}
