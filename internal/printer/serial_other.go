//go:build !windows && !linux

package printer

import "errors"

func openSerial(string, int) (Device, error) {
	return nil, errors.New("printers on a cable port are not supported on this computer")
}
