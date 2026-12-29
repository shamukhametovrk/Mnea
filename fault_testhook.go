//go:build faulttest

package main

import (
	"os"
	"strconv"
	"time"
)

func init() {
	if t, e := strconv.Atoi(os.Getenv("MNEA_IDLE_SECONDS")); e == nil && t > 0 {
		reviewIdle = time.Duration(t) * time.Second
	}
	if t, e := strconv.ParseInt(os.Getenv("MNEA_NOW"), 10, 64); e == nil {
		clock = func() time.Time { return time.Unix(t, 0) }
	}
}

func checkpoint(where string) {
	if os.Getenv("MNEA_STOP") == where {
		os.Exit(88)
	}
}
