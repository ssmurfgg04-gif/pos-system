//go:build windows

package printer

import (
	"bytes"
	"errors"
	"fmt"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Windows print queue, RAW mode. A USB receipt printer on Windows is
// installed as a normal printer (port USB001 and so on) and only the
// print queue can reach it. Sending the job as datatype RAW passes our
// ESC/POS bytes straight through the driver, so the receipt prints, cuts
// and opens the drawer exactly like on a network printer, and the shop's
// driver stays installed for every other program.

var (
	winspool              = windows.NewLazySystemDLL("winspool.drv")
	procOpenPrinterW      = winspool.NewProc("OpenPrinterW")
	procClosePrinter      = winspool.NewProc("ClosePrinter")
	procStartDocPrinterW  = winspool.NewProc("StartDocPrinterW")
	procEndDocPrinter     = winspool.NewProc("EndDocPrinter")
	procStartPagePrinter  = winspool.NewProc("StartPagePrinter")
	procEndPagePrinter    = winspool.NewProc("EndPagePrinter")
	procWritePrinter      = winspool.NewProc("WritePrinter")
	procGetPrinterW       = winspool.NewProc("GetPrinterW")
	procGetJobW           = winspool.NewProc("GetJobW")
	procSetJobW           = winspool.NewProc("SetJobW")
	procEnumPrintersW     = winspool.NewProc("EnumPrintersW")
	procGetDefaultPrinter = winspool.NewProc("GetDefaultPrinterW")
)

type docInfo1 struct {
	DocName    *uint16
	OutputFile *uint16
	Datatype   *uint16
}

type printerInfo2 struct {
	ServerName         *uint16
	PrinterName        *uint16
	ShareName          *uint16
	PortName           *uint16
	DriverName         *uint16
	Comment            *uint16
	Location           *uint16
	DevMode            uintptr
	SepFile            *uint16
	PrintProcessor     *uint16
	Datatype           *uint16
	Parameters         *uint16
	SecurityDescriptor uintptr
	Attributes         uint32
	Priority           uint32
	DefaultPriority    uint32
	StartTime          uint32
	UntilTime          uint32
	Status             uint32
	Jobs               uint32
	AveragePPM         uint32
}

type jobInfo1 struct {
	JobID        uint32
	PrinterName  *uint16
	MachineName  *uint16
	UserName     *uint16
	Document     *uint16
	Datatype     *uint16
	StatusText   *uint16
	Status       uint32
	Priority     uint32
	Position     uint32
	TotalPages   uint32
	PagesPrinted uint32
	Submitted    windows.Systemtime
}

// Printer and job status bits (winspool.h).
const (
	printerStatusError       = 0x00000002
	printerStatusPaperJam    = 0x00000008
	printerStatusPaperOut    = 0x00000010
	printerStatusOffline     = 0x00000080
	printerStatusNotAvail    = 0x00001000
	printerStatusUserInterv  = 0x00100000
	printerStatusDoorOpen    = 0x00400000
	printerAttribWorkOffline = 0x00000400

	jobStatusError      = 0x00000002
	jobStatusOffline    = 0x00000020
	jobStatusPaperOut   = 0x00000040
	jobStatusBlocked    = 0x00000200
	jobStatusUserInterv = 0x00000400
	jobStatusDeleted    = 0x00000100
	jobStatusPrinted    = 0x00000080
	jobStatusComplete   = 0x00001000

	jobControlDelete = 5

	enumLocal       = 0x00000002
	enumConnections = 0x00000004
)

// How long Close waits to see the job leave the Windows queue.
var winJobWatch = 8 * time.Second

type winPrinter struct {
	name string
	h    windows.Handle
	buf  bytes.Buffer
}

func openWindowsPrinter(name string) (Device, error) {
	p, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return nil, err
	}
	var h windows.Handle
	r, _, e := procOpenPrinterW.Call(uintptr(unsafe.Pointer(p)), uintptr(unsafe.Pointer(&h)), 0)
	if r == 0 {
		return nil, fmt.Errorf("Windows has no printer named %q: %w", name, e)
	}
	return &winPrinter{name: name, h: h}, nil
}

// Write collects the receipt; Close sends it as one job.
func (w *winPrinter) Write(p []byte) (int, error) { return w.buf.Write(p) }

func (w *winPrinter) Close() error {
	defer procClosePrinter.Call(uintptr(w.h))
	if w.buf.Len() == 0 {
		return nil
	}
	if st, ok := w.Status(0); ok && st.Problem() != "" {
		return &HandsOff{Msg: st.Problem()}
	}
	docName, _ := windows.UTF16PtrFromString("LedgerPOS receipt")
	raw, _ := windows.UTF16PtrFromString("RAW")
	di := docInfo1{DocName: docName, Datatype: raw}
	job, _, e := procStartDocPrinterW.Call(uintptr(w.h), 1, uintptr(unsafe.Pointer(&di)))
	if job == 0 {
		return fmt.Errorf("Windows would not start the print job: %w", e)
	}
	if r, _, e := procStartPagePrinter.Call(uintptr(w.h)); r == 0 {
		procEndDocPrinter.Call(uintptr(w.h))
		return fmt.Errorf("Windows would not start the page: %w", e)
	}
	data := w.buf.Bytes()
	var written uint32
	r, _, e := procWritePrinter.Call(uintptr(w.h), uintptr(unsafe.Pointer(&data[0])), uintptr(len(data)), uintptr(unsafe.Pointer(&written)))
	procEndPagePrinter.Call(uintptr(w.h))
	procEndDocPrinter.Call(uintptr(w.h))
	if r == 0 || int(written) != len(data) {
		w.cancel(uint32(job))
		return fmt.Errorf("Windows did not take the whole receipt: %w", e)
	}
	return w.watch(uint32(job))
}

// watch follows the job in the Windows queue for a few seconds. A job
// that errors (printer unplugged, out of paper, offline) is deleted, so
// it can't print by itself later on top of our retry.
func (w *winPrinter) watch(job uint32) error {
	deadline := time.Now().Add(winJobWatch)
	for {
		st, found := w.jobStatus(job)
		if !found || st&(jobStatusPrinted|jobStatusComplete|jobStatusDeleted) != 0 {
			return nil // gone from the queue: printed
		}
		switch {
		case st&jobStatusPaperOut != 0:
			w.cancel(job)
			return &HandsOff{Msg: "The printer is out of paper."}
		case st&jobStatusOffline != 0:
			w.cancel(job)
			return &HandsOff{Msg: "The printer is switched off, unplugged or set to offline in Windows."}
		case st&(jobStatusError|jobStatusBlocked|jobStatusUserInterv) != 0:
			w.cancel(job)
			return &HandsOff{Msg: "Windows could not print on this printer. Check it is on and plugged in."}
		}
		if time.Now().After(deadline) {
			return nil // still printing slowly, no error: treat as sent
		}
		time.Sleep(300 * time.Millisecond)
	}
}

func (w *winPrinter) jobStatus(job uint32) (uint32, bool) {
	var need uint32
	procGetJobW.Call(uintptr(w.h), uintptr(job), 1, 0, 0, uintptr(unsafe.Pointer(&need)))
	if need == 0 {
		return 0, false
	}
	buf := make([]byte, need)
	r, _, _ := procGetJobW.Call(uintptr(w.h), uintptr(job), 1, uintptr(unsafe.Pointer(&buf[0])), uintptr(need), uintptr(unsafe.Pointer(&need)))
	if r == 0 {
		return 0, false
	}
	ji := (*jobInfo1)(unsafe.Pointer(&buf[0]))
	return ji.Status, true
}

func (w *winPrinter) cancel(job uint32) {
	procSetJobW.Call(uintptr(w.h), uintptr(job), 0, 0, jobControlDelete)
}

// Status reads what Windows knows about the printer. Most USB receipt
// printer drivers report nothing, so "no problem flags" counts as unknown.
func (w *winPrinter) Status(time.Duration) (DeviceStatus, bool) {
	pi, ok := getPrinterInfo2(w.h)
	if !ok {
		return DeviceStatus{}, false
	}
	s := pi.status
	st := DeviceStatus{
		PaperOut:  s&printerStatusPaperOut != 0,
		CoverOpen: s&printerStatusDoorOpen != 0,
		Offline:   s&(printerStatusOffline|printerStatusNotAvail) != 0 || pi.attributes&printerAttribWorkOffline != 0,
		Error:     s&(printerStatusError|printerStatusPaperJam|printerStatusUserInterv) != 0,
	}
	if st.Problem() == "" {
		return DeviceStatus{}, false
	}
	return st, true
}

type printerInfo struct {
	name, port, driver string
	status, attributes uint32
}

func getPrinterInfo2(h windows.Handle) (printerInfo, bool) {
	var need uint32
	procGetPrinterW.Call(uintptr(h), 2, 0, 0, uintptr(unsafe.Pointer(&need)))
	if need == 0 {
		return printerInfo{}, false
	}
	buf := make([]byte, need)
	r, _, _ := procGetPrinterW.Call(uintptr(h), 2, uintptr(unsafe.Pointer(&buf[0])), uintptr(need), uintptr(unsafe.Pointer(&need)))
	if r == 0 {
		return printerInfo{}, false
	}
	pi := (*printerInfo2)(unsafe.Pointer(&buf[0]))
	return printerInfo{
		name: windows.UTF16PtrToString(pi.PrinterName), port: windows.UTF16PtrToString(pi.PortName),
		driver: windows.UTF16PtrToString(pi.DriverName), status: pi.Status, attributes: pi.Attributes,
	}, true
}

// windowsPrinters lists the printers installed in Windows (this computer's
// and shared ones it is connected to), with the default first.
func windowsPrinters() ([]printerInfo, error) {
	flags := uintptr(enumLocal | enumConnections)
	var need, count uint32
	procEnumPrintersW.Call(flags, 0, 2, 0, 0, uintptr(unsafe.Pointer(&need)), uintptr(unsafe.Pointer(&count)))
	if need == 0 {
		return nil, nil
	}
	buf := make([]byte, need)
	r, _, e := procEnumPrintersW.Call(flags, 0, 2, uintptr(unsafe.Pointer(&buf[0])), uintptr(need), uintptr(unsafe.Pointer(&need)), uintptr(unsafe.Pointer(&count)))
	if r == 0 {
		if errors.Is(e, syscall.Errno(0)) {
			return nil, nil
		}
		return nil, e
	}
	size := unsafe.Sizeof(printerInfo2{})
	def := defaultPrinterName()
	var out []printerInfo
	for i := uint32(0); i < count; i++ {
		pi := (*printerInfo2)(unsafe.Pointer(&buf[uintptr(i)*size]))
		p := printerInfo{
			name: windows.UTF16PtrToString(pi.PrinterName), port: windows.UTF16PtrToString(pi.PortName),
			driver: windows.UTF16PtrToString(pi.DriverName), status: pi.Status, attributes: pi.Attributes,
		}
		if strings.EqualFold(p.name, def) {
			out = append([]printerInfo{p}, out...)
		} else {
			out = append(out, p)
		}
	}
	return out, nil
}

func defaultPrinterName() string {
	var n uint32
	procGetDefaultPrinter.Call(0, uintptr(unsafe.Pointer(&n)))
	if n == 0 {
		return ""
	}
	buf := make([]uint16, n)
	if r, _, _ := procGetDefaultPrinter.Call(uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&n))); r == 0 {
		return ""
	}
	return windows.UTF16ToString(buf)
}
