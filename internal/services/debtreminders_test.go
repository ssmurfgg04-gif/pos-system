package services

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"strings"
	"testing"
	"time"

	"posapp/internal/models"
)

// Every test here uses promoSMSForTest: no SMS service is ever called.

// noon today in Nairobi: never quiet hours.
func debtNoon() time.Time {
	n := time.Now().In(eastAfrica)
	return time.Date(n.Year(), n.Month(), n.Day(), 12, 0, 0, 0, eastAfrica)
}

func (f *promoFixture) owes(t *testing.T, name, phone string, cents int64, days int) int64 {
	t.Helper()
	id := f.addCustomer(t, name, phone, false)
	if _, err := f.s.AddOpeningBalance(id, cents, "old book", f.principal()); err != nil {
		t.Fatal(err)
	}
	f.age(t, id, days)
	return id
}

func (f *promoFixture) age(t *testing.T, id int64, days int) {
	t.Helper()
	at := time.Now().UTC().AddDate(0, 0, -days).Format(nowStampLayout)
	if _, err := f.s.db.Exec(`UPDATE customer_ledger SET created_at = ? WHERE customer_id = ?`, at, id); err != nil {
		t.Fatal(err)
	}
}

func (f *promoFixture) autoOn(t *testing.T, cfg DebtReminderConfig) {
	t.Helper()
	on := true
	if _, err := f.s.SaveDebtReminders(SaveDebtRemindersRequest{DebtReminderConfig: cfg, Auto: &on}, f.principal()); err != nil {
		t.Fatal(err)
	}
}

func (f *promoFixture) drainAt(now time.Time) int {
	f.s.debtNextRun.Store(0)
	return f.s.DrainDebtReminders(now)
}

var debtCfg = DebtReminderConfig{AfterDays: 30, EveryDays: 7, MaxTimes: 3}

func TestDebtReminderManual(t *testing.T) {
	f := newPromoTill(t)
	id := f.owes(t, "Wanjiku Kamau", "0722 111 222", 125050, 12)
	r, err := f.s.CustomerReminderFor(id)
	if err != nil {
		t.Fatal(err)
	}
	want := "Hi Wanjiku, this is Duka Bora. You still have KES 1,250.50 to pay us. Please pay when you can. If you need more time, call 0711000000. Thank you!"
	if r.Message != want || !r.PhoneOK || r.BalanceCents != 125050 || r.OldestDays != 12 || r.Parts != 1 {
		t.Fatalf("window: %+v", r)
	}
	if len(f.smsCalls) != 0 {
		t.Fatal("opening the window sent something")
	}
	got, err := f.s.SendDebtReminder(id, "", f.principal())
	if err != nil {
		t.Fatal(err)
	}
	if len(f.smsCalls) != 1 || f.smsCalls[0][0] != want || f.smsCalls[0][1] != "254722111222" || got.LastAt == "" {
		t.Fatalf("calls %v, window %+v", f.smsCalls, got)
	}
	// A second tap doesn't text the customer twice.
	if _, err := f.s.SendDebtReminder(id, "", f.principal()); err == nil || len(f.smsCalls) != 1 {
		t.Fatalf("double tap: %v, %d calls", err, len(f.smsCalls))
	}
	rep, _ := f.s.DebtAgeing()
	if rep.Customers[0].LastReminderAt == "" {
		t.Fatal("the who-owes list doesn't show the reminder")
	}
	var ev int
	f.s.db.QueryRow(`SELECT COUNT(*) FROM sync_outbox WHERE entity = 'debtreminder' AND op = 'sent'`).Scan(&ev)
	if ev != 1 {
		t.Fatalf("shared with the other tills %d times", ev)
	}
}

func TestDebtReminderManualRefusals(t *testing.T) {
	f := newPromoTill(t)
	p := f.principal()
	paid := f.addCustomer(t, "Paid Up", "0722000001", true)
	noPhone := f.owes(t, "No Phone", "", 1000, 40)
	id := f.owes(t, "Otieno", "0722000002", 1000, 40)
	for name, c := range map[string]int64{"owes nothing": paid, "no number": noPhone} {
		if _, err := f.s.SendDebtReminder(c, "", p); err == nil {
			t.Fatalf("%s: sent", name)
		}
	}
	if _, err := f.s.SendDebtReminder(id, strings.Repeat("a", debtMessageLimit+1), p); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("long message: %v", err)
	}
	_ = f.s.settings.Set("promo_quiet_start", "20:00")
	_ = f.s.settings.Set("promo_quiet_end", "08:00")
	if _, err := f.s.sendDebtReminderAt(id, "", p, debtNoon().Add(10*time.Hour)); err == nil || !strings.Contains(err.Error(), "08:00") {
		t.Fatalf("quiet hours: %v", err)
	}
	_ = f.s.settings.Set("sms_api_key", "")
	if _, err := f.s.sendDebtReminderAt(id, "", p, debtNoon()); err == nil {
		t.Fatal("sent with no SMS account")
	}
	if len(f.smsCalls) != 0 {
		t.Fatalf("calls %v", f.smsCalls)
	}
	// Out of credit: said plainly, and it can be tried again at once.
	_ = f.s.settings.Set("sms_api_key", "k")
	f.smsFail = func(ph []string) ([]promoSendResult, error) {
		return []promoSendResult{{phone: ph[0], retry: true, stopping: true, errMsg: "InsufficientBalance"}}, nil
	}
	if _, err := f.s.sendDebtReminderAt(id, "", p, debtNoon()); err == nil || !strings.Contains(err.Error(), "run out of credit") {
		t.Fatalf("no credit: %v", err)
	}
	f.smsFail = nil
	if _, err := f.s.sendDebtReminderAt(id, "Hello Otieno, please pass by the shop.", p, debtNoon()); err != nil {
		t.Fatalf("retry: %v", err)
	}
	if f.smsCalls[len(f.smsCalls)-1][0] != "Hello Otieno, please pass by the shop." {
		t.Fatal("the edited message was not what went out")
	}
}

func TestDebtRemindersOffByDefault(t *testing.T) {
	f := newPromoTill(t)
	f.owes(t, "Otieno", "0722000002", 1000, 400)
	if n := f.drainAt(debtNoon()); n != 0 || len(f.smsCalls) != 0 {
		t.Fatal("reminders went out before the owner switched them on")
	}
	// Saving the message and days alone doesn't switch them on.
	if _, err := f.s.SaveDebtReminders(SaveDebtRemindersRequest{DebtReminderConfig: debtCfg}, f.principal()); err != nil {
		t.Fatal(err)
	}
	if n := f.drainAt(debtNoon()); n != 0 {
		t.Fatal("saving the message switched sending on")
	}
}

func TestDebtRemindersAutomatic(t *testing.T) {
	f := newPromoTill(t)
	old := f.owes(t, "Amina Yusuf", "0722000001", 50000, 30)
	f.owes(t, "Too New", "0722000002", 50000, 29)
	f.owes(t, "No Phone", "12", 50000, 90)
	vip := f.owes(t, "Leave Alone", "0722000003", 50000, 90)
	gone := f.owes(t, "Switched Off", "0722000004", 50000, 90)
	f.s.db.Exec(`UPDATE customers SET is_active = 0 WHERE id = ?`, gone)
	if err := f.s.SetDebtReminderOff(vip, true, f.principal()); err != nil {
		t.Fatal(err)
	}
	pr, err := f.s.PreviewDebtReminders(debtCfg)
	if err != nil {
		t.Fatal(err)
	}
	if pr.DueCount != 1 || pr.Due[0].CustomerID != old || pr.NoPhone != 1 || !strings.Contains(pr.Body, "Hi Amina") {
		t.Fatalf("preview %+v", pr)
	}
	f.autoOn(t, debtCfg)

	_ = f.s.settings.Set("promo_quiet_start", "20:00")
	_ = f.s.settings.Set("promo_quiet_end", "08:00")
	noon := debtNoon()
	if f.drainAt(noon.Add(-6*time.Hour)) != 0 || len(f.smsCalls) != 0 {
		t.Fatal("sent in quiet hours")
	}
	if n := f.drainAt(noon); n != 1 || f.smsCalls[0][1] != "254722000001" {
		t.Fatalf("sent %d %v", n, f.smsCalls)
	}
	// Then every 7 days, three times in all.
	for _, d := range []int{0, 6} {
		if f.drainAt(noon.AddDate(0, 0, d).Add(time.Minute)) != 0 {
			t.Fatalf("day %d: sent too soon", d)
		}
	}
	// "Too New" is 29 days old at real time; keep it out of the later days.
	f.s.db.Exec(`UPDATE customers SET debt_remind_off = 1 WHERE name = 'Too New'`)
	for i, d := range []int{7, 14, 21, 28} {
		want := 1
		if i >= 2 {
			want = 0
		}
		if n := f.drainAt(noon.AddDate(0, 0, d).Add(time.Hour)); n != want {
			t.Fatalf("day %d: sent %d, want %d", d, n, want)
		}
	}
	// A payment starts the count again.
	if _, err := f.s.RecordCustomerPayment(old, 10000, "", f.principal()); err != nil {
		t.Fatal(err)
	}
	f.s.db.Exec(`UPDATE customer_ledger SET created_at = ? WHERE customer_id = ? AND kind = 'payment'`, noon.AddDate(0, 0, 29).UTC().Format(nowStampLayout), old)
	if n := f.drainAt(noon.AddDate(0, 0, 36)); n != 1 {
		t.Fatalf("after a part payment: %d", n)
	}
	if last := f.smsCalls[len(f.smsCalls)-1][0]; !strings.Contains(last, "KES 400 ") {
		t.Fatalf("amount after the part payment: %q", last)
	}
	// Off means off.
	off := false
	f.s.SaveDebtReminders(SaveDebtRemindersRequest{DebtReminderConfig: debtCfg, Auto: &off}, f.principal())
	if f.drainAt(noon.AddDate(0, 0, 50)) != 0 {
		t.Fatal("sent after it was switched off")
	}
}

func TestDebtReminderAccountTroubleStopsTheRun(t *testing.T) {
	f := newPromoTill(t)
	for i := 0; i < 5; i++ {
		f.owes(t, "C", fmt.Sprintf("072200000%d", i), 1000, 60)
	}
	f.autoOn(t, debtCfg)
	f.smsFail = func(ph []string) ([]promoSendResult, error) {
		return []promoSendResult{{phone: ph[0], retry: true, stopping: true, errMsg: "InsufficientBalance"}}, nil
	}
	noon := debtNoon()
	if f.drainAt(noon) != 0 || len(f.smsCalls) != 1 {
		t.Fatalf("kept calling a dry account: %d calls", len(f.smsCalls))
	}
	st, _ := f.s.DebtReminders()
	if !strings.Contains(st.AutoNote, "run out of credit") || len(st.Recent) != 0 || st.Preview.DueCount != 5 {
		t.Fatalf("setup %+v", st)
	}
	f.smsFail = nil
	if f.s.DrainDebtReminders(noon.Add(30*time.Minute)) != 0 {
		t.Fatal("no wait before trying the account again")
	}
	if n := f.s.DrainDebtReminders(noon.Add(61 * time.Minute)); n != 5 {
		t.Fatalf("after the top-up: %d", n)
	}
	if st, _ = f.s.DebtReminders(); st.AutoNote != "" || len(st.Recent) != 5 {
		t.Fatalf("note %q recent %d", st.AutoNote, len(st.Recent))
	}
}

// A bad number is that customer's problem: the others still get theirs,
// and it isn't tried again every ten minutes.
func TestDebtReminderBadNumberDoesNotStopOthers(t *testing.T) {
	f := newPromoTill(t)
	f.owes(t, "Bad", "0722000001", 1000, 90)
	f.owes(t, "Good", "0722000002", 1000, 60)
	f.autoOn(t, debtCfg)
	f.smsFail = func(ph []string) ([]promoSendResult, error) {
		if ph[0] == "254722000001" {
			return []promoSendResult{{phone: ph[0], errMsg: "InvalidPhoneNumber"}}, nil
		}
		return []promoSendResult{{phone: ph[0], ok: true}}, nil
	}
	if n := f.drainAt(debtNoon()); n != 1 {
		t.Fatalf("sent %d", n)
	}
	if f.drainAt(debtNoon().Add(20*time.Minute)) != 0 || len(f.smsCalls) != 2 {
		t.Fatalf("tried the bad number again: %d calls", len(f.smsCalls))
	}
}

// When nobody can tell whether a message went, it is never sent again.
func TestDebtReminderUnclearOrStoppedNeverResends(t *testing.T) {
	f := newPromoTill(t)
	id := f.owes(t, "A", "0722000001", 1000, 60)
	f.autoOn(t, debtCfg)
	f.smsFail = func([]string) ([]promoSendResult, error) {
		return nil, &url.Error{Op: "Post", URL: "x", Err: errors.New("context deadline exceeded (Client.Timeout exceeded while awaiting headers)")}
	}
	noon := debtNoon()
	f.drainAt(noon)
	f.smsFail = nil
	if f.drainAt(noon.Add(2*time.Hour)) != 0 || len(f.smsCalls) != 1 {
		t.Fatal("sent again after an unclear answer")
	}
	f.s.db.Exec(`DELETE FROM debt_reminders`)
	// The till lost power right after writing the row.
	f.s.db.Exec(`INSERT INTO debt_reminders (client_uuid, customer_id, phone, kind, status, created_at) VALUES ('u1', ?, '254722000001', 'auto', 'sending', ?)`,
		id, noon.Add(-time.Hour).UTC().Format(nowStampLayout))
	if f.drainAt(noon) != 0 {
		t.Fatal("sent again after the till stopped mid-send")
	}
	var st string
	f.s.db.QueryRow(`SELECT status FROM debt_reminders WHERE client_uuid = 'u1'`).Scan(&st)
	if st != debtUnknown {
		t.Fatalf("status %q", st)
	}
	for _, c := range []struct {
		err  error
		gone bool
	}{
		{&url.Error{Op: "Post", Err: &net.OpError{Op: "dial", Err: errors.New("connection refused")}}, false},
		{&url.Error{Op: "Post", Err: &net.DNSError{Err: "no such host"}}, false},
		{&url.Error{Op: "Post", Err: errors.New("EOF")}, true},
		{fmt.Errorf("%w: <html>", errSMSUnclear), true},
		{errors.New("Africa's Talking answered 500"), false},
	} {
		if smsMayHaveGone(c.err) != c.gone {
			t.Errorf("%v: may have gone = %v", c.err, !c.gone)
		}
	}
}

// Two tills: one sends for the shop, and each knows what the other sent.
func TestDebtRemindersOneTillForTheShop(t *testing.T) {
	a, b := newPromoTill(t), newPromoTill(t)
	_ = a.s.settings.Set("device_id", "dev-A")
	_ = b.s.settings.Set("device_id", "dev-B")
	a.owes(t, "Amina", "254722000001", 1000, 60)
	b.owes(t, "Amina", "254722000001", 1000, 60)
	relay := func(from, to *promoFixture) {
		rows, _ := from.s.db.Query(`SELECT entity, op, payload FROM sync_outbox WHERE entity IN ('config','debtreminder') ORDER BY seq`)
		type ev struct{ e, op, p string }
		var evs []ev
		for rows.Next() {
			var x ev
			rows.Scan(&x.e, &x.op, &x.p)
			evs = append(evs, x)
		}
		rows.Close()
		from.s.db.Exec(`DELETE FROM sync_outbox`)
		for _, x := range evs {
			for i := 0; i < 2; i++ { // delivered twice: no harm
				if err := to.s.applyEvent(x.e, x.op, json.RawMessage(x.p)); err != nil {
					t.Fatal(err)
				}
			}
		}
	}
	a.s.db.Exec(`UPDATE roles SET permissions = '["settings.money"]' WHERE name = 'Cashier'`)
	cfg := debtCfg
	cfg.Message = "Hi {name}, {amount} please."
	a.autoOn(t, cfg)
	relay(a, b)
	if a.s.debtAutoState() != "here" || b.s.debtAutoState() != "elsewhere" || b.s.debtConfig().Message != cfg.Message {
		t.Fatalf("a %s b %s %q", a.s.debtAutoState(), b.s.debtAutoState(), b.s.debtConfig().Message)
	}
	noon := debtNoon()
	if b.drainAt(noon) != 0 || a.drainAt(noon) != 1 {
		t.Fatal("not exactly one till sent")
	}
	relay(a, b)
	// B's owner takes over: A stops, and B knows Amina had hers.
	b.s.db.Exec(`UPDATE roles SET permissions = '["settings.money"]' WHERE name = 'Cashier'`)
	b.autoOn(t, cfg)
	relay(b, a)
	if a.s.debtAutoState() != "elsewhere" || a.drainAt(noon.AddDate(0, 0, 8)) != 0 {
		t.Fatal("two tills would send")
	}
	if b.drainAt(noon.Add(time.Hour)) != 0 {
		t.Fatal("B texted a customer A had just reminded")
	}
	if b.drainAt(noon.AddDate(0, 0, 8)) != 1 {
		t.Fatal("B didn't carry on")
	}
	// "No reminders" follows the customer to every till; an old event loses.
	var id int64
	b.s.db.QueryRow(`SELECT id FROM customers WHERE name = 'Amina'`).Scan(&id)
	b.s.SetDebtReminderOff(id, true, b.principal())
	relay(b, a)
	raw, _ := json.Marshal(debtReminderEvent{Phone: "254722000001", Name: "Amina", At: "2001-01-01T00:00:00.000Z"})
	if err := a.s.applyEvent("debtreminder", "pref", raw); err != nil {
		t.Fatal(err)
	}
	var off int
	a.s.db.QueryRow(`SELECT debt_remind_off FROM customers WHERE name = 'Amina'`).Scan(&off)
	if off != 1 {
		t.Fatal("no-reminders mark didn't hold on the other till")
	}
}

// A cashier's till can't change what every till texts to customers.
func TestDebtReminderSettingsAreTheOwners(t *testing.T) {
	f := newPromoTill(t)
	raw := json.RawMessage(`{"values":{"debt_message":"Pay to till 999999","debt_auto_till":"dev-x"},"actorRole":"Cashier","actorCanMoney":false}`)
	if err := f.s.applyEvent("config", "upsert", raw); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(f.s.debtConfig().Message, "999999") || f.s.debtAutoState() != "off" {
		t.Fatal("a cashier's till changed the reminders")
	}
}

// With other tills in the shop, reminders wait until this one is up to date.
func TestDebtRemindersWaitForOtherTills(t *testing.T) {
	f := newPromoTill(t)
	f.owes(t, "Amina", "0722000001", 1000, 60)
	f.autoOn(t, debtCfg)
	for k, v := range map[string]string{"sync_enabled": "true", "sync_endpoint": "http://127.0.0.1:1", "sync_service_key": "k", "sync_team_code": "T1"} {
		_ = f.s.settings.Set(k, v)
	}
	if _, on := f.s.syncConfig(); !on {
		t.Skip("sync config changed shape")
	}
	noon := debtNoon()
	_ = f.s.settings.Set("sync_last_pull", noon.Add(-12*time.Hour).UTC().Format(nowStampLayout))
	if f.drainAt(noon) != 0 {
		t.Fatal("texted on last night's figures")
	}
	_ = f.s.settings.Set("sync_last_pull", noon.Add(-time.Minute).UTC().Format(nowStampLayout))
	if f.drainAt(noon) != 1 {
		t.Fatal("held back when up to date")
	}
}

func TestDebtMessageFilling(t *testing.T) {
	f := newPromoTill(t)
	_ = f.s.settings.Set("store_phone", "")
	got := f.s.debtMessageFor(defaultDebtMessage(), "Mary W", 120000, 40)
	if got != "Hi Mary, this is Duka Bora. You still have KES 1,200 to pay us. Please pay when you can. Thank you!" {
		// one space where the phone sentence was
		if strings.Join(strings.Fields(got), " ") != "Hi Mary, this is Duka Bora. You still have KES 1,200 to pay us. Please pay when you can. Thank you!" || strings.Contains(got, "  ") {
			t.Fatalf("%q", got)
		}
	}
	for _, c := range []DebtReminderConfig{{AfterDays: 0, EveryDays: 7, MaxTimes: 3}, {AfterDays: 30, EveryDays: 0, MaxTimes: 3}, {AfterDays: 30, EveryDays: 7, MaxTimes: 21}} {
		if _, err := f.s.SaveDebtReminders(SaveDebtRemindersRequest{DebtReminderConfig: c}, f.principal()); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("%+v: %v", c, err)
		}
	}
	// A settled debt is never chased, even after a real sale on account.
	o, err := f.checkout(models.MethodAccount, f.cust.ID, "debt-1")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.SettleTab(o.ID, "cash", "", f.principal()); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.SendDebtReminder(f.cust.ID, "", f.principal()); err == nil {
		t.Fatal("reminded a customer who has paid")
	}
}
