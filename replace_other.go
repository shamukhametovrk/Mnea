//go:build !windows

package main

import "os"

func replaceFile(dst, src, bak string) {
	must(os.Link(dst, bak))
	must(os.Rename(src, dst))
}
