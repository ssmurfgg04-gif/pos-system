//go:build !windows

package printer

import "errors"

func openWindowsPrinter(string) (Device, error) {
	return nil, errors.New("Windows printers can only be used on a Windows till")
}

func installedPrinters() []Found { return nil }
