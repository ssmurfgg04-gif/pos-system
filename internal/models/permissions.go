package models

// PermissionDef describes one permission in the catalog. Roles are dynamic
// (admin-editable); these are the building blocks.
type PermissionDef struct {
	Key   string `json:"key"`
	Group string `json:"group"`
	Label string `json:"label"`
}

// PermissionCatalog is the full server-enforced permission list.
var PermissionCatalog = []PermissionDef{
	{Key: "pos.sell", Group: "Selling", Label: "Checkout and sell"},
	{Key: "pos.void", Group: "Selling", Label: "Void / cancel orders"},
	{Key: "pos.hold", Group: "Selling", Label: "Park and resume sales"},
	{Key: "orders.view", Group: "Selling", Label: "View order history"},
	{Key: "quotes.view", Group: "Selling", Label: "View quotations"},
	{Key: "quotes.manage", Group: "Selling", Label: "Create and manage quotations"},
	{Key: "orders.assign", Group: "Selling", Label: "Assign and delegate jobs to staff"},
	{Key: "orders.perform", Group: "Selling", Label: "Work on jobs assigned to you"},
	{Key: "orders.notify", Group: "Selling", Label: "Contact customers (WhatsApp, ready pickups)"},
	{Key: "returns.manage", Group: "Selling", Label: "Process returns and refunds"},
	{Key: "customers.view", Group: "Selling", Label: "View customers and tabs"},
	{Key: "customers.manage", Group: "Selling", Label: "Manage customers, credit and tabs"},
	{Key: "payments.manual", Group: "Payments", Label: "Enter manual M-Pesa receipt codes"},
	{Key: "payments.reconcile", Group: "Payments", Label: "Check M-Pesa codes against the M-Pesa statement"},
	{Key: "payments.override_price", Group: "Payments", Label: "Override line item prices"},
	{Key: "payments.apply_discount", Group: "Payments", Label: "Apply order discounts"},
	{Key: "limits.override", Group: "Payments", Label: "Give or approve a discount or write-off above the cap"},
	{Key: "loyalty.redeem", Group: "Payments", Label: "Redeem loyalty points as payment"},
	{Key: "credit.manage", Group: "Payments", Label: "Top up and take store credit payments"},
	{Key: "products.view", Group: "Catalog", Label: "View products and stock"},
	{Key: "products.manage", Group: "Catalog", Label: "Manage products, categories, photos, CSV import"},
	{Key: "suppliers.view", Group: "Catalog", Label: "View suppliers and purchase orders"},
	{Key: "suppliers.manage", Group: "Catalog", Label: "Manage suppliers, receive stock, stock takes"},
	{Key: "reports.view", Group: "Insights", Label: "View sales reports"},
	{Key: "expenses.view", Group: "Insights", Label: "View expenses"},
	{Key: "expenses.manage", Group: "Insights", Label: "Record and manage expenses"},
	{Key: "orders.view.all", Group: "Insights", Label: "Browse all individual sales (every till and cashier)"},
	{Key: "shifts.manage", Group: "Shifts", Label: "Open and close shifts"},
	{Key: "shifts.signoff", Group: "Shifts", Label: "Sign off a cash-up that is over or short by more than the limit"},
	{Key: "timecards.manage", Group: "Shifts", Label: "See and correct everyone's timecards and pay rates"},
	{Key: "transfers.manage", Group: "Catalog", Label: "Send and receive stock between shops"},
	{Key: "accounting.export", Group: "Insights", Label: "Export the books (QuickBooks / Xero)"},
	{Key: "marketing.send", Group: "Selling", Label: "Send promotions and payment reminders to customers (SMS / WhatsApp)"},
	{Key: "design.view", Group: "Production", Label: "View design board"},
	{Key: "design.manage", Group: "Production", Label: "Manage design jobs and attachments"},
	{Key: "users.manage", Group: "Administration", Label: "Manage users"},
	{Key: "roles.manage", Group: "Administration", Label: "Manage roles and dashboards"},
	{Key: "settings.manage", Group: "Administration", Label: "Manage settings"},
	{Key: "settings.money", Group: "Administration", Label: "Manage eTIMS and payment settings for every till"},
	{Key: "audit.view", Group: "Administration", Label: "View audit log"},
	{Key: "printer.test", Group: "Administration", Label: "Test receipt printer"},
}

// PermissionGroups returns group -> keys, for UI rendering.
func PermissionGroups() (order []string, groups map[string][]PermissionDef) {
	groups = map[string][]PermissionDef{}
	for _, p := range PermissionCatalog {
		if _, ok := groups[p.Group]; !ok {
			order = append(order, p.Group)
		}
		groups[p.Group] = append(groups[p.Group], p)
	}
	return order, groups
}

func ValidPermission(key string) bool {
	for _, p := range PermissionCatalog {
		if p.Key == key {
			return true
		}
	}
	return false
}

// AllPermissions returns every key (used by the seeded Admin role).
func AllPermissions() []string {
	out := make([]string, 0, len(PermissionCatalog))
	for _, p := range PermissionCatalog {
		out = append(out, p.Key)
	}
	return out
}

// SeededRolePermissions defines the system default roles, mapped to the
// business vocabulary: Owner, Front Desk (manager), Branding and Cyber
// (creative-service sales + execution), Designer, plus the legacy Admin
// (identical to Owner) and Cashier.
//
// Server-side scoping on top of these sets:
//   - Designer can only SEE and UPDATE jobs assigned to them (enforced in
//     the design service, not just hidden in the UI);
//   - delegation (moving a job between staff, assigning) requires
//     orders.assign — designers and Branding/Cyber cannot re-delegate.
var SeededRolePermissions = map[string][]string{
	"Admin": AllPermissions(),
	"Owner": AllPermissions(),
	"Front Desk": {
		"pos.sell", "pos.void", "pos.hold", "orders.view",
		"orders.assign", "orders.perform", "orders.notify",
		"quotes.view", "quotes.manage",
		"customers.view", "customers.manage",
		"payments.manual", "payments.apply_discount", "loyalty.redeem", "credit.manage",
		"products.view", "reports.view", "shifts.manage", "shifts.signoff", "limits.override",
		"returns.manage", "expenses.view",
		"design.view", "design.manage", "transfers.manage",
	},
	"Branding": {
		"pos.sell", "pos.hold", "orders.view", "orders.perform", "orders.notify",
		"quotes.view", "quotes.manage",
		"customers.view", "customers.manage",
		"payments.manual", "payments.apply_discount", "loyalty.redeem",
		"products.view", "shifts.manage",
		"design.view", "design.manage",
	},
	"Cyber": {
		"pos.sell", "pos.hold", "orders.view", "orders.perform", "orders.notify",
		"quotes.view", "quotes.manage",
		"customers.view", "customers.manage",
		"payments.manual", "payments.apply_discount", "loyalty.redeem",
		"products.view", "shifts.manage",
		"design.view", "design.manage",
	},
	"Designer": {
		"design.view", "design.manage", "orders.perform",
		"products.view", "orders.view", "quotes.view",
	},
	"Cashier": {
		// v1.6.2: orders.notify joins the till — contacting a customer
		// about their sale/receipt is cashier work (the cyber-café
		// machines complained the WhatsApp interface was admin-only).
		// v1.6.3: returns.manage + expenses.view — the counter serves a
		// customer with a receipt and records the day's petty spend.
		"pos.sell", "pos.void", "orders.view", "orders.notify", "payments.manual",
		"shifts.manage", "customers.view", "quotes.view",
		"returns.manage", "expenses.view",
	},
}
