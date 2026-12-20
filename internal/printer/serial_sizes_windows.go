//go:build windows

package printer

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

var unsafeSizeofDCB = unsafe.Sizeof(windows.DCB{})
