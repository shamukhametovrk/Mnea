package main

import (
	"golang.org/x/sys/windows"
	"runtime"
	"unsafe"
)

func replaceFile(dst, src, bak string) {
	a, e := windows.UTF16PtrFromString(dst)
	must(e)
	b, e := windows.UTF16PtrFromString(src)
	must(e)
	c, e := windows.UTF16PtrFromString(bak)
	must(e)
	proc := windows.NewLazySystemDLL("kernel32.dll").NewProc("ReplaceFileW")
	ok, _, err := proc.Call(uintptr(unsafe.Pointer(a)), uintptr(unsafe.Pointer(b)), uintptr(unsafe.Pointer(c)), 0, 0, 0)
	runtime.KeepAlive(a)
	runtime.KeepAlive(b)
	runtime.KeepAlive(c)
	if ok == 0 {
		must(err)
	}
}
