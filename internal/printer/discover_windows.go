//go:build windows

package printer

import (
	"regexp"
	"strings"

	"golang.org/x/sys/windows/registry"
)

var virtualPrinter = regexp.MustCompile(`(?i)(microsoft print to pdf|xps document writer|onenote|fax|send to|pdf|anydesk|teamviewer)`)

// installedPrinters lists the printers installed in Windows, leaving out
// the built-in "print to file" ones that can't print a receipt.
func installedPrinters() []Found {
	list, err := windowsPrinters()
	if err != nil {
		return nil
	}
	def := defaultPrinterName()
	var out []Found
	for _, p := range list {
		if virtualPrinter.MatchString(p.name) || virtualPrinter.MatchString(p.driver) {
			continue
		}
		detail := "Installed in Windows"
		port := strings.ToUpper(p.port)
		switch {
		case strings.HasPrefix(port, "USB"):
			detail = "USB cable, installed in Windows"
		case strings.HasPrefix(port, "COM"):
			detail = "Cable or Bluetooth port, installed in Windows"
		case strings.HasPrefix(port, "BTH") || strings.Contains(port, "BLUETOOTH"):
			detail = "Bluetooth, installed in Windows"
		case strings.HasPrefix(p.name, `\\`):
			detail = "Shared from another computer"
		case strings.Contains(port, "IP_") || strings.Count(port, ".") == 3:
			detail = "Network printer, installed in Windows"
		}
		if strings.EqualFold(p.name, def) {
			detail += " (Windows default)"
		}
		out = append(out, Found{
			Target: string(WindowsTarget(p.name)), Name: p.name, How: "usb", Detail: detail,
			Receipt: receiptLike.MatchString(p.name) || receiptLike.MatchString(p.driver),
		})
	}
	return out
}

// serialPorts lists COM ports from the registry, marking Bluetooth ones.
func serialPorts() []Found {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, `HARDWARE\DEVICEMAP\SERIALCOMM`, registry.QUERY_VALUE)
	if err != nil {
		return nil
	}
	defer k.Close()
	names, err := k.ReadValueNames(0)
	if err != nil {
		return nil
	}
	var out []Found
	for _, dev := range names {
		port, _, err := k.GetStringValue(dev)
		if err != nil || !comRe.MatchString(port) {
			continue
		}
		port = strings.ToUpper(port)
		low := strings.ToLower(dev)
		bt := strings.Contains(low, "bth") || strings.Contains(low, "bluetooth")
		detail := "Cable port"
		switch {
		case bt:
			detail = "Bluetooth (pair the printer in Windows first)"
		case strings.Contains(low, "usbser") || strings.Contains(low, "vcp") || strings.Contains(low, "ch34") || strings.Contains(low, "prolific") || strings.Contains(low, "silab"):
			detail = "USB cable (serial adapter)"
		}
		out = append(out, Found{
			Target: string(SerialTarget(port, DefaultBaud)), Name: "Printer on " + port, How: "port",
			Detail: detail, Receipt: bt || strings.Contains(detail, "USB"), Bluetooth: bt,
		})
	}
	return out
}
