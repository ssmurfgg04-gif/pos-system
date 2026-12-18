//go:build !linux && !windows

package scale

func devicePath(p string) string { return p }

func openPort(string, int) (port, error) { return nil, ErrUnsupported }

func isTimeout(error) bool { return false }
