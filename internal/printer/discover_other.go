//go:build !windows

package printer

func serialPorts() []Found { return linuxPorts() }
