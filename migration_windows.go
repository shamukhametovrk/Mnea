package main

import "golang.org/x/sys/windows"

func freeSpace(path string) uint64 {
	p, err := windows.UTF16PtrFromString(path)
	must(err)
	var available uint64
	must(windows.GetDiskFreeSpaceEx(p, &available, nil, nil))
	return available
}
