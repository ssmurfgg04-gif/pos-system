package printer

import (
	"context"
	"fmt"
	"net"
	"path/filepath"
	"regexp"
	"sort"
	"sync"
	"time"
)

// Found is one printer the till can see, described in plain words.
type Found struct {
	Target string `json:"target"`
	Name   string `json:"name"`
	// How it is connected: "usb" (installed in Windows), "network",
	// "port" (cable or Bluetooth port).
	How string `json:"how"`
	// Detail is a short plain line under the name.
	Detail string `json:"detail"`
	// Receipt is true when it looks like a receipt printer.
	Receipt bool `json:"receipt"`
	// Bluetooth marks a Bluetooth port.
	Bluetooth bool `json:"bluetooth,omitempty"`
}

var receiptLike = regexp.MustCompile(`(?i)(pos|receipt|thermal|xprinter|\bxp-|epson tm|\btm-|\bstar\b|tsp\d|rongta|bixolon|citizen|zjiang|gprinter|hprt|sewoo|\b58\b|\b80\b|58mm|80mm|generic / text|text only|munbyn|sunmi)`)

// Discover lists the printers this till can reach: printers installed in
// Windows, cable and Bluetooth ports, and network printers on the shop's
// WiFi (anything answering on the receipt-printer port 9100). It takes a
// few seconds at most and only connects outwards, so Windows shows no
// firewall prompt.
func Discover(ctx context.Context) []Found {
	var (
		mu  sync.Mutex
		out []Found
		wg  sync.WaitGroup
	)
	add := func(f []Found) {
		mu.Lock()
		out = append(out, f...)
		mu.Unlock()
	}
	wg.Add(3)
	go func() { defer wg.Done(); add(installedPrinters()) }()
	go func() { defer wg.Done(); add(serialPorts()) }()
	go func() { defer wg.Done(); add(ScanNetwork(ctx, 9100, 450*time.Millisecond)) }()
	wg.Wait()
	order := map[string]int{"usb": 0, "network": 1, "port": 2}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Receipt != out[j].Receipt {
			return out[i].Receipt
		}
		return order[out[i].How] < order[out[j].How]
	})
	return out
}

// localSubnets returns this computer's private IPv4 addresses.
var localSubnets = func() []net.IP {
	var ips []net.IP
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	for _, ifc := range ifaces {
		if ifc.Flags&net.FlagUp == 0 || ifc.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, _ := ifc.Addrs()
		for _, a := range addrs {
			ipn, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			ip4 := ipn.IP.To4()
			if ip4 == nil || !ip4.IsPrivate() {
				continue
			}
			ips = append(ips, ip4)
		}
	}
	return ips
}

// ScanNetwork tries port on every address of each local /24 network.
func ScanNetwork(ctx context.Context, port int, timeout time.Duration) []Found {
	seen := map[string]bool{}
	var hosts []string
	for _, ip := range localSubnets() {
		for i := 1; i < 255; i++ {
			h := net.IPv4(ip[0], ip[1], ip[2], byte(i)).String()
			if seen[h] { // this computer's own address is tried too (a printer-sharing program)
				continue
			}
			seen[h] = true
			hosts = append(hosts, h)
		}
	}
	var (
		mu    sync.Mutex
		found []Found
		wg    sync.WaitGroup
		sem   = make(chan struct{}, 96)
	)
	for _, h := range hosts {
		if ctx.Err() != nil {
			break
		}
		wg.Add(1)
		sem <- struct{}{}
		go func(h string) {
			defer wg.Done()
			defer func() { <-sem }()
			d := net.Dialer{Timeout: timeout}
			c, err := d.DialContext(ctx, "tcp", net.JoinHostPort(h, fmt.Sprint(port)))
			if err != nil {
				return
			}
			c.Close()
			addr := net.JoinHostPort(h, fmt.Sprint(port))
			mu.Lock()
			found = append(found, Found{
				Target: string(NetworkTarget(addr)), Name: "Network printer at " + h,
				How: "network", Detail: "On the shop WiFi or cable network", Receipt: true,
			})
			mu.Unlock()
		}(h)
	}
	wg.Wait()
	sort.Slice(found, func(i, j int) bool {
		return ipLess(found[i].Name, found[j].Name)
	})
	return found
}

func ipLess(a, b string) bool {
	if len(a) != len(b) {
		return len(a) < len(b)
	}
	return a < b
}

// linuxPorts lists Linux USB printer and serial devices.
func linuxPorts() []Found {
	var out []Found
	for _, pat := range []string{"/dev/usb/lp*"} {
		m, _ := filepath.Glob(pat)
		for _, p := range m {
			if linuxLpRe.MatchString(p) {
				out = append(out, Found{Target: "file://" + p, Name: "USB printer (" + filepath.Base(p) + ")", How: "usb", Detail: "Plugged in with a USB cable", Receipt: true})
			}
		}
	}
	for _, pat := range []string{"/dev/ttyUSB*", "/dev/ttyACM*", "/dev/rfcomm*"} {
		m, _ := filepath.Glob(pat)
		for _, p := range m {
			if !linuxTtyRe.MatchString(p) {
				continue
			}
			bt := filepath.Base(p)[:6] == "rfcomm"
			detail := "Cable port"
			if bt {
				detail = "Bluetooth"
			}
			out = append(out, Found{Target: string(SerialTarget(p, DefaultBaud)), Name: "Printer on " + filepath.Base(p), How: "port", Detail: detail, Receipt: true, Bluetooth: bt})
		}
	}
	return out
}
