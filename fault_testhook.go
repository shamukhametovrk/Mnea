//go:build faulttest

package main

import (
	"os"
	"strconv"
	"time"
)

func init() {
	if t, e := strconv.ParseInt(os.Getenv("DOCS_NOW"), 10, 64); e == nil {
		clock = func() time.Time { return time.Unix(t, 0) }
	}
}

func checkpoint(where string) {
	if os.Getenv("DOCS_STOP") == where {
		os.Exit(88)
	}
}
