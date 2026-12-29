//go:build !windows

package main

import "golang.org/x/sys/unix"

func freeSpace(path string) uint64 {
	var stats unix.Statfs_t
	must(unix.Statfs(path, &stats))
	return uint64(stats.Bavail) * uint64(stats.Bsize)
}
