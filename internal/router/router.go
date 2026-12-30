// Package router wires every endpoint with its permission gates.
package router

import (
	"errors"
	"io/fs"
	"log"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"posapp/internal/auth"
	"posapp/internal/handlers"
	"posapp/internal/services"
)

// New builds the gin engine. Public: health, login, PIN, pin-users,
// branding, and the embedded SPA. (No M-Pesa webhook: Daraja was retired
// in v1.4.4 and Buni callbacks land on the token-checked cloud function,
// which the till claims via SweepBuni.) Everything else needs
// Bearer auth plus the route's permission.
func New(h *handlers.H, frontend fs.FS) *gin.Engine {
	r := gin.New()
	// Client IP (M4): gin's default trusts X-Forwarded-For from ANY peer,
	// so rotating that header handed out fresh per-IP buckets and defeated
	// the login, PIN, signup and pin-users limiters. Trust no proxy unless
	// the operator fronts the till with one (Caddy/nginx for TLS, README)
	// and lists it in TRUSTED_PROXIES (comma-separated IPs/CIDRs).
	if err := r.SetTrustedProxies(trustedProxies()); err != nil {
		log.Printf("[router] TRUSTED_PROXIES invalid (%v), trusting no proxy", err)
		_ = r.SetTrustedProxies(nil)
	}
	r.Use(gin.Recovery())
	r.Use(requestLimits())
	r.Use(secureHeaders())
	r.Use(corsMiddleware())

	// Auth middleware: Bearer token → shop from claim → fresh principal
	// from that shop's file. Unknown shops and cross-shop tokens 403.
	authRequired := func(c *gin.Context) {
		header := c.GetHeader("Authorization")
		token := strings.TrimPrefix(header, "Bearer ")
		if token == "" || header == token {
			c.AbortWithStatusJSON(401, gin.H{"error": "Authorization header required"})
			return
		}
		p, svc, code, msg := session(h, token)
		if code != 0 {
			c.AbortWithStatusJSON(code, gin.H{"error": msg})
			return
		}
		shopID := p.ShopID
		auth.TouchLastSeen(svc.DB(), shopID, p.ID)
		auth.WithPrincipal(c, p)
		auth.WithShopID(c, shopID)
		handlers.WithShopService(c, svc)
		// Seeded defaults stop working until rotated: only identity,
		// rotation, and public-config endpoints stay reachable.
		if p.MustRotate {
			path := c.Request.URL.Path
			allowed := path == "/api/v1/me" ||
				path == "/api/v1/branding" ||
				path == "/api/v1/health" ||
				strings.HasPrefix(path, "/api/v1/auth/") ||
				strings.HasSuffix(path, "/password") ||
				strings.HasSuffix(path, "/pin")
			if !allowed {
				c.AbortWithStatusJSON(403, gin.H{"error": "password rotation required"})
				return
			}
		}
		c.Next()
	}
	// The WebSocket runs the same session check on connect and on every
	// keepalive, so revoked users stop receiving live events (L1).
	if h.Hub != nil {
		h.Hub.SetAuthorizer(func(token string) (string, error) {
			p, _, code, msg := session(h, token)
			if code != 0 {
				return "", errors.New(msg)
			}
			return p.ShopID, nil
		})
	}
	perm := auth.RequirePermission
	permAny := auth.RequirePermissionAny

	api := r.Group("/api/v1")

	// ---- Public ----
	api.GET("/health", func(c *gin.Context) {
		c.JSON(200, gin.H{"status": "ok"})
	})
	api.GET("/system/desktop", h.DesktopInfo)
	api.POST("/auth/login", h.Login)
	api.GET("/auth/pin-users", h.PinUsers)
	api.POST("/auth/pin", h.PinLogin)
	api.POST("/timeclock/punch", h.PinPunch) // v1.12: clock in/out from the PIN pad (own PIN)
	// Authentication lifecycle: first-run owner setup (replaces seeded
	// demo accounts) + the recovery-code forgot-password flow.
	api.GET("/auth/has-users", h.HasUsers)
	api.POST("/auth/bootstrap", h.Bootstrap)
	api.POST("/auth/forgot-password", h.ForgotPassword)
	// Team join link redemption (public: the single-use token IS the
	// credential — minted by the cloud, expiring, shown once).
	api.POST("/auth/team-join", h.TeamJoin)
	// Forgot-PIN recovery (public: the requester is locked out by
	// definition). The cloud gates every step on device identity; the
	// owner till approves and reads out a single-use code.
	api.POST("/auth/forgot-pin", h.ForgotPinRequest)
	api.GET("/auth/forgot-pin/status", h.ForgotPinStatus)
	api.POST("/auth/forgot-pin/redeem", h.ForgotPinRedeem)
	// Owner cloud sign-in (public: the cloud verifies the portal
	// credential and approves the device server-side) — for an owner
	// reinstalling the app or setting up a new till for an existing
	// business, so first-run never forces "create a new store".
	api.POST("/auth/owner-signin", h.OwnerSignin)
	api.POST("/auth/signup", h.Signup)
	api.GET("/branding", h.Branding)
	api.GET("/settings/logo", h.GetLogo)
	// Product photos are marketing content served to <img> tags (which
	// cannot send Authorization headers) — public like the brand logo.
	api.GET("/products/:id/image", h.GetProductImage)

	// WebSocket: browsers cannot send an Authorization header on a socket,
	// so this route sits outside authRequired. The hub authenticates the
	// first message itself ({"token":...}, 10s, 4KB) and scopes broadcasts
	// to the token's shop.
	api.GET("/ws", gin.WrapH(h.Hub))

	// v1.15 (item 15): the read-only assistant endpoint. It takes an owner
	// token made in Settings (lpk_…), never a staff session, and only
	// reads. Browsers are refused (an Origin header from another site),
	// so a web page on the shop network cannot use a token it finds.
	mcpRL := auth.NewRateLimiter(time.Minute, 120)
	mcpAuth := func(c *gin.Context) {
		header := c.GetHeader("Authorization")
		tok := strings.TrimSpace(strings.TrimPrefix(header, "Bearer "))
		if o := c.GetHeader("Origin"); o != "" && !sameOrigin(o, c.Request.Host) {
			c.AbortWithStatusJSON(403, gin.H{"error": "origin not allowed"})
			return
		}
		shop, ok := services.APITokenShop(tok)
		if !ok || header == tok {
			c.Header("WWW-Authenticate", `Bearer realm="ledgerpos"`)
			c.AbortWithStatusJSON(401, gin.H{"error": "an assistant token from Settings is required"})
			return
		}
		if !mcpRL.Allow(c.ClientIP() + "|" + tok[:min(len(tok), 16)]) {
			c.AbortWithStatusJSON(429, gin.H{"error": "too many requests, slow down"})
			return
		}
		if shop == "" {
			shop = h.DefaultShop
		}
		var svc *services.Service
		if h.Shops != nil {
			s, err := h.Shops.Service(shop)
			if err != nil {
				c.AbortWithStatusJSON(401, gin.H{"error": "invalid token"})
				return
			}
			svc = s
		} else {
			svc = h.Svc
		}
		_, name, live := svc.CheckAPIToken(tok)
		if !live {
			c.Header("WWW-Authenticate", `Bearer realm="ledgerpos"`)
			c.AbortWithStatusJSON(401, gin.H{"error": "invalid or removed token"})
			return
		}
		handlers.WithShopService(c, svc)
		c.Set(handlers.MCPTokenName, name)
		c.Next()
	}
	r.POST("/api/mcp", mcpAuth, h.MCP)
	r.GET("/api/mcp", func(c *gin.Context) {
		c.Header("Allow", "POST")
		c.AbortWithStatusJSON(405, gin.H{"error": "use POST"})
	})

	// ---- Authenticated ----
	authd := api.Group("", authRequired)
	authd.GET("/me", h.Me)
	authd.POST("/me/recovery-code", h.NewRecoveryCode)
	authd.GET("/shops", h.MyShops)
	authd.POST("/auth/switch", h.SwitchShop)

	// Products & categories (POS reads; manage gated).
	authd.GET("/products", h.ListProducts)
	authd.GET("/product-units", h.ListAllProductUnits) // v1.15: the till's pack barcodes and prices
	authd.GET("/scale/config", h.ScaleConfig)          // v1.15: scale label formats, scale wired here
	authd.GET("/scale/label", h.ScaleLabel)
	authd.GET("/scale/read", h.ReadScale)
	authd.GET("/products/low-stock", perm("products.view"), h.ListLowStock)
	authd.GET("/categories", h.ListCategories)

	prod := authd.Group("", perm("products.manage"))
	prod.GET("/etims/classes", h.EtimsClasses)
	prod.POST("/products", h.CreateProduct)
	prod.PUT("/products/:id", h.UpdateProduct)
	prod.POST("/products/variants", h.CreateVariantProduct) // v1.19 sizes and colours
	prod.POST("/products/:id/variants", h.AddVariants)
	prod.DELETE("/products/:id", h.DeactivateProduct)
	prod.GET("/products/:id/units", h.ListProductUnits)
	prod.POST("/products/:id/units", h.CreateProductUnit)
	prod.PUT("/product-units/:id", h.UpdateProductUnit)
	prod.DELETE("/product-units/:id", h.DeleteProductUnit)
	prod.POST("/products/:id/adjust-stock", h.AdjustStock)
	prod.POST("/products/:id/dispose", h.DisposeStock)
	// v1.8.0: batch/expiry tracking (lots, goods-in, recall).
	prod.GET("/products/:id/batches", h.ListProductBatches)
	prod.POST("/products/:id/batches", h.CreateBatchGoodsIn)
	prod.POST("/batches/:id/recall", h.RecallBatch)
	prod.POST("/products/:id/image", h.UploadProductImage)
	prod.DELETE("/products/:id/image", h.DeleteProductImage)
	prod.POST("/products/import", h.ProductsImport)
	prod.GET("/products/export", h.ProductsExport)
	prod.GET("/products/template", h.ProductsTemplate)
	prod.POST("/categories", h.CreateCategory)
	prod.PUT("/categories/:id", h.UpdateCategory)
	prod.DELETE("/categories/:id", h.DeleteCategory)

	// Orders & payments.
	authd.GET("/orders", perm("orders.view"), h.ListOrders)
	authd.GET("/orders/cashiers", perm("orders.view"), h.ListOrderCashiers)
	authd.GET("/orders/:id", perm("orders.view"), h.GetOrder)
	authd.GET("/orders/:id/receipt-image", perm("orders.view"), h.ReceiptImage)
	authd.POST("/orders/checkout", perm("pos.sell"), h.Checkout)
	// v1.15 lay-by: open and pay need selling rights, cancel needs void.
	authd.GET("/layby-config", perm("pos.sell"), h.LaybyConfig)
	authd.GET("/laybys", perm("pos.sell"), h.ListLaybys)
	authd.GET("/laybys/:id", perm("pos.sell"), h.GetLayby)
	authd.POST("/laybys", perm("pos.sell"), h.CreateLayby)
	authd.POST("/laybys/:id/payments", perm("pos.sell"), h.PayLayby)
	authd.POST("/laybys/payments/:paymentId/print", perm("pos.sell"), h.PrintLaybyPayment)
	authd.POST("/laybys/:id/complete", perm("pos.sell"), h.CompleteLayby)
	authd.POST("/laybys/:id/cancel", perm("pos.void"), h.CancelLayby)
	// v1.15 (item 15): add-on webhooks and assistant tokens (owner).
	authd.GET("/webhooks", perm("settings.manage"), h.ListWebhooks)
	authd.POST("/webhooks", perm("settings.manage"), h.CreateWebhook)
	authd.PUT("/webhooks/:id", perm("settings.manage"), h.UpdateWebhook)
	authd.POST("/webhooks/:id/secret", perm("settings.manage"), h.RotateWebhookSecret)
	authd.POST("/webhooks/:id/test", perm("settings.manage"), h.TestWebhook)
	authd.DELETE("/webhooks/:id", perm("settings.manage"), h.DeleteWebhook)
	authd.GET("/api-tokens", perm("settings.manage"), h.ListAPITokens)
	authd.POST("/api-tokens", perm("settings.manage"), h.CreateAPIToken)
	authd.DELETE("/api-tokens/:id", perm("settings.manage"), h.RevokeAPIToken)
	authd.POST("/orders/:id/void", perm("pos.void"), h.VoidOrder)
	authd.POST("/orders/:id/settle", perm("pos.sell"), h.SettleTab)
	authd.POST("/orders/:id/settle-stk", perm("pos.sell"), h.SettleTabSTK) // v1.15
	authd.POST("/orders/:id/stkpush", perm("pos.sell"), h.RetrySTK)
	authd.POST("/orders/:id/manual", perm("payments.manual"), h.ManualConfirm)
	authd.POST("/orders/:id/recheck", perm("pos.sell"), h.OrderRecheck)
	authd.POST("/orders/:id/whatsapp-send", perm("orders.view"), h.SendWhatsappNow)
	authd.POST("/orders/:id/receipt-phone", perm("orders.view"), h.SetReceiptPhone) // v1.17.1
	// WhatsApp receipts: automatic sends ride payment completion (no
	// cashier step, no per-order endpoint). These admin endpoints manage
	// the queue — the failed-sends list, a retry, and the setup test.
	authd.GET("/whatsapp/jobs", perm("settings.manage"), h.ListWhatsappJobs)
	authd.POST("/whatsapp/jobs/:id/retry", perm("settings.manage"), h.RetryWhatsappJob)
	authd.POST("/whatsapp/test", perm("settings.manage"), h.TestWhatsapp)
	authd.POST("/whatsapp/verify-receipt", perm("settings.manage"), h.VerifyReceipt)
	authd.GET("/payments/config", h.PaymentConfig)
	authd.POST("/sync", perm("pos.sell"), h.Sync)

	// Parked sales (pos.hold) — hold, list, resume-read, discard.
	hold := authd.Group("", perm("pos.hold"))
	hold.POST("/held-sales", h.HoldSale)
	hold.GET("/held-sales", h.ListHeldSales)
	hold.DELETE("/held-sales/:id", h.DeleteHeldSale)

	// Void-reason catalog: every till offers the same reasons, and the
	// catalog itself team-syncs (settings.manage to edit).
	authd.GET("/void-reasons", h.ListVoidReasons)
	vr := authd.Group("", perm("settings.manage"))
	vr.POST("/void-reasons", h.CreateVoidReason)
	vr.PUT("/void-reasons/:id", h.UpdateVoidReason)

	// Reports / shifts. DailyReport doubles as the multi-store
	// consolidated summary (?shop=all sums every shop the user
	// belongs to, with per-shop rows).
	authd.GET("/reports/daily", perm("reports.view"), h.ConsolidatedDailyReport)
	authd.GET("/reports/disposals", perm("reports.view"), h.DisposalReport)
	authd.GET("/reports/expiry", perm("reports.view"), h.ExpiryReport)
	authd.GET("/reports/monthly", perm("reports.view"), h.MonthlyReport)
	authd.GET("/reports/monthly.csv", perm("reports.view"), h.MonthlyReportCSV)
	authd.GET("/mpesa-check", perm("payments.reconcile"), h.MpesaCheckReport)
	authd.POST("/mpesa-check/import", perm("payments.reconcile"), h.MpesaStatementImport)
	authd.POST("/shifts/open", perm("shifts.manage"), h.OpenShift)
	authd.POST("/shifts/close", perm("shifts.manage"), h.CloseShift)
	authd.GET("/shifts/current", perm("shifts.manage"), h.CurrentShift)
	authd.GET("/shifts", perm("shifts.manage"), h.ListShifts)
	// v1.15: who can approve a step over a limit (supervisor PIN box).
	authd.GET("/approvers", h.ListApprovers)
	// X/Z cash-session report (X = live for the caller's open shift,
	// Z = any closed shift via ?shift=id).
	authd.GET("/shifts/report", perm("shifts.manage"), h.ShiftReportXZ)

	// Time clock + timecards (v1.12). Everyone clocks themselves;
	// managers see and correct everyone's.
	authd.GET("/timeclock/me", h.MyClock)
	authd.POST("/timeclock/me", h.MyPunch)
	tc := authd.Group("", perm("timecards.manage"))
	tc.GET("/timecards", h.Timecards)
	tc.GET("/timecards.csv", h.TimecardsCSV)
	tc.POST("/timecards", h.AddTimeEntry)
	tc.PUT("/timecards/:id", h.EditTimeEntry)
	tc.POST("/timecards/:id/void", h.VoidTimeEntry)
	tc.PUT("/timecard-rates/:userId", h.SetHourlyRate)

	// Stock transfers between the shops of one business (v1.12).
	tr := authd.Group("", perm("transfers.manage"))
	tr.GET("/transfers", h.ListTransfers)
	tr.POST("/transfers", h.SendTransfer)
	tr.POST("/transfers/cancel", h.CancelTransfer)
	tr.POST("/transfers/:id/receive", h.ReceiveTransfer)

	// The books for QuickBooks / Xero (v1.12).
	ac := authd.Group("", perm("accounting.export"))
	ac.GET("/accounting/journal", h.AccountingJournal)
	ac.GET("/accounting/export.csv", h.AccountingExport)
	ac.GET("/accounting/accounts", h.AccountingAccounts)
	ac.PUT("/accounting/accounts", h.SaveAccountingAccounts)

	// Customer promotions by SMS / WhatsApp (v1.12). Consent is part of
	// the customer record; anyone who manages customers can record it.
	authd.PUT("/customers/:id/marketing", perm("customers.manage"), h.SetMarketingConsent)
	authd.POST("/promotions/opt-out", permAny("marketing.send", "customers.manage"), h.PromoOptOut)
	pm := authd.Group("", perm("marketing.send"))
	pm.GET("/promotions", h.ListPromos)
	pm.POST("/promotions", h.CreatePromo)
	pm.POST("/promotions/audience", h.PromoAudience)
	pm.POST("/promotions/test", h.PromoTest)
	pm.GET("/promotions/:id", h.GetPromo)
	pm.POST("/promotions/:id/:action", h.PromoAction)
	// SMS reminders to customers who owe. Sending one is messaging work;
	// the shop's message and the automatic switch are the owner's.
	pm.GET("/debt-reminders", h.DebtReminders)
	pm.POST("/debt-reminders/preview", h.PreviewDebtReminders)
	pm.GET("/customers/:id/reminder", h.CustomerReminder)
	pm.POST("/customers/:id/reminder", h.SendDebtReminder)
	authd.PUT("/debt-reminders", perm("settings.money"), h.SaveDebtReminders)
	authd.POST("/debt-reminders/test", perm("settings.money"), h.TestDebtReminder)
	authd.PUT("/customers/:id/reminders-off", perm("customers.manage"), h.SetDebtReminderOff)

	// Design board.
	authd.GET("/design", perm("design.view"), h.ListDesignJobs)
	// Creating a job is a DELEGATION action (the front desk hands
	// work to the studio), matching the service rule — not a
	// design.manage one (that governs moving/attaching). One rule at
	// every layer: UI "+ Job" = router = CreateDesignJob.
	authd.POST("/design", perm("orders.assign"), h.CreateDesignJob)
	design := authd.Group("", perm("design.manage"))
	design.PUT("/design/:id", h.UpdateDesignJob)
	design.POST("/design/:id/move", h.MoveDesignJob)
	// Job attachments: share files with the team (upload/manage gated,
	// download rides design.view).
	design.POST("/design/:id/files", h.UploadDesignFile)
	design.DELETE("/design/:id/files/:fileId", h.DeleteDesignFile)
	authd.GET("/design/:id/files", perm("design.view"), h.ListDesignFiles)
	authd.GET("/design/:id/files/:fileId", perm("design.view"), h.DownloadDesignFile)

	// Customers & tabs.
	custv := authd.Group("", perm("customers.view"))
	custv.GET("/customers", h.ListCustomers)
	custv.GET("/customers/:id/ledger", h.CustomerLedger)
	custv.GET("/customers/:id/orders", h.CustomerOrders)
	custv.GET("/customers/:id/statement", h.CustomerStatement) // v1.15
	custv.GET("/receivables/ageing", h.DebtAgeing)             // v1.15
	custm := authd.Group("", perm("customers.manage"))
	custm.POST("/customers", h.CreateCustomer)
	custm.PUT("/customers/:id", h.UpdateCustomer)
	custm.POST("/customers/:id/adjustments", h.RecordCustomerAdjustment)
	custm.POST("/customers/:id/opening-balance", h.AddOpeningBalance)
	custm.POST("/customers/:id/ledger/:entryId/reverse", h.ReverseLedgerEntry)
	custm.POST("/customers/:id/credit-topup", h.TopUpCredit)
	// Walk-in till payments ride pos.sell: cashiers take them all day.
	authd.POST("/customers/:id/payments", perm("pos.sell"), h.RecordCustomerPayment)

	// Returns & refunds (v1.6.3): the counter serves a customer walking
	// back with a receipt; browsing ride orders.view, posting needs
	// returns.manage.
	authd.GET("/returns", permAny("returns.manage", "orders.view"), h.ListReturns)
	authd.GET("/returns/:id", perm("orders.view"), h.GetReturn)
	authd.POST("/returns", perm("returns.manage"), h.CreateReturn)
	authd.POST("/returns/:id/print", perm("orders.view"), h.PrintReturn)
	// Stock ledger (v1.6.3): read-only audit trail of every stock change.
	authd.GET("/stock-movements", perm("products.view"), h.ListStockMovements)
	authd.GET("/products/:id/movements", perm("products.view"), h.ListProductMovements)

	// Expenses (v1.6.3): the money side of the day.
	authd.GET("/expenses", perm("expenses.view"), h.ListExpenses)
	authd.GET("/expenses/types", perm("expenses.view"), h.ListExpenseTypes)
	authd.POST("/expenses", perm("expenses.manage"), h.CreateExpense)

	// Suppliers & stock-in.
	supv := authd.Group("", perm("suppliers.view"))
	supv.GET("/suppliers", h.ListSuppliers)
	supv.GET("/purchase-orders", h.ListPOs)
	supv.GET("/purchase-orders/:id", h.GetPO)
	supv.GET("/stock-takes", h.ListTakes)
	supv.GET("/stock-takes/:id", h.GetTake)
	supm := authd.Group("", perm("suppliers.manage"))
	supm.POST("/suppliers", h.CreateSupplier)
	supm.PUT("/suppliers/:id", h.UpdateSupplier)
	supm.POST("/purchase-orders", h.CreatePO)
	supm.POST("/purchase-orders/:id/receive", h.ReceivePO)
	supm.POST("/purchase-orders/:id/cancel", h.CancelPO)
	// v1.19: stock from a photo of a supplier's invoice (read, review, add).
	supm.GET("/stock-invoices/ready", h.InvoicePhotoReady)
	supm.POST("/stock-invoices/read", h.ReadInvoicePhoto)
	supm.POST("/stock-invoices", h.AddInvoiceStock)
	supm.GET("/suppliers/:id/item-names", h.SupplierItemNames)
	// v1.15: supplier invoices and customs imports KRA lists for this PIN.
	supv.GET("/etims/supplier-invoices", h.EtimsSupplierInvoices)
	supv.GET("/etims/imports", h.EtimsImports)
	supm.POST("/etims/supplier-invoices/refresh", h.EtimsRefreshSupplierInvoices)
	supm.POST("/etims/supplier-invoices/:id/decide", h.EtimsDecideSupplierInvoice)
	supm.POST("/etims/imports/refresh", h.EtimsRefreshImports)
	supm.POST("/etims/imports/:id/decide", h.EtimsDecideImport)
	supm.POST("/stock-takes", h.CreateTake)
	supm.POST("/stock-takes/:id/count", h.CountTake)
	supm.POST("/stock-takes/:id/apply", h.ApplyTake)
	supm.POST("/stock-takes/:id/cancel", h.CancelTake)

	// Users & roles.
	users := authd.Group("", perm("users.manage"))
	users.GET("/users", h.ListUsers)
	users.GET("/team", h.TeamOverview)
	users.POST("/users", h.CreateUser)
	users.PUT("/users/:id", h.UpdateUser)
	users.DELETE("/users/:id", h.DeactivateUser)
	users.POST("/users/:id/remove", h.RemoveUser)
	// Everyone rotates their own credentials (self-service); managing
	// others still needs users.manage (enforced inside the handlers).
	authd.PUT("/users/:id/password", h.SetPassword)
	authd.PUT("/users/:id/pin", h.SetPIN)

	roles := authd.Group("", perm("roles.manage"))
	roles.GET("/roles", h.ListRoles)
	roles.GET("/roles/:id", h.GetRole)
	roles.GET("/permissions", h.Permissions)
	roles.POST("/roles", h.CreateRole)
	roles.PUT("/roles/:id", h.UpdateRole)
	roles.PUT("/roles/:id/dashboard", h.SetRoleDashboard)
	roles.DELETE("/roles/:id", h.DeleteRole)

	// Settings, printer, audit, system.
	authd.GET("/settings", perm("settings.manage"), h.GetSettings)
	authd.PUT("/settings", perm("settings.manage"), h.UpdateSettings)
	authd.POST("/settings/logo", perm("settings.manage"), h.UploadLogo)
	authd.DELETE("/settings/logo", perm("settings.manage"), h.DeleteLogo)
	authd.POST("/settings/test-print", perm("printer.test"), h.TestPrint)
	authd.POST("/printer/kick", perm("printer.test"), h.KickDrawer)
	authd.GET("/print-jobs", perm("printer.test"), h.ListPrintJobs)
	authd.GET("/printers/find", perm("printer.test"), h.FindPrinters) // v1.17
	authd.GET("/printer/status", h.PrinterStatus)                     // v1.17: any signed-in user
	authd.POST("/orders/:id/print", perm("orders.view"), h.PrintOrder)
	authd.GET("/audit", perm("audit.view"), h.ListAudit)
	authd.POST("/system/backup", perm("settings.manage"), h.RunBackup)
	authd.GET("/system/backups", perm("settings.manage"), h.ListBackups)
	authd.GET("/system/health", perm("settings.manage"), h.SystemHealth)
	authd.GET("/system/offsite", perm("settings.manage"), h.OffsiteStatus)
	authd.GET("/system/offsite/key", perm("settings.manage"), h.OffsiteKey) // v1.18, owner-level only
	authd.GET("/system/update", perm("settings.manage"), h.UpdateStatus)
	authd.POST("/system/update/refresh", perm("settings.manage"), h.UpdateRefresh)
	authd.POST("/system/update/download", perm("settings.manage"), h.UpdateDownload)
	authd.POST("/system/update/install", perm("settings.manage"), h.UpdateInstall)
	authd.POST("/system/update/undo", perm("settings.manage"), h.UndoUpdate)
	// Desktop-mode admin shutdown (no-op in server mode: OnQuit unset).
	authd.POST("/system/quit", perm("settings.manage"), h.QuitApp)

	// Team sync admin (Settings → Team): link tills through Supabase.
	ts := authd.Group("", perm("settings.manage"))
	ts.GET("/team-sync", h.TeamSyncStatus)
	ts.PUT("/team-sync", h.TeamSyncConfigure)
	ts.POST("/team-sync/create", h.TeamSyncCreate)
	ts.POST("/team-sync/now", h.TeamSyncNow)
	ts.POST("/team-sync/retry-failed", h.TeamSyncRetryFailed)
	ts.POST("/team-sync/recover-restore", h.TeamSyncRecoverRestore)
	ts.POST("/team-sync/use-cloud", h.TeamSyncUseCloud)
	// Multi-store: stores under one owner cloud + device assignment.
	ts.POST("/team-sync/stores", h.TeamStoreCreate)
	// v1.9: a shop registers as its OWN business in the cloud.
	ts.POST("/team-sync/register-business", h.TeamRegisterBusiness)
	// v1.9: where this store's M-Pesa money goes (own till / own STK).
	ts.GET("/payments/profile", h.PaymentProfileGet)
	ts.PUT("/payments/profile", h.PaymentProfileSet)
	// v1.15: check typed M-Pesa codes with Safaricom (own Daraja app).
	ts.GET("/payments/code-check", h.SafaricomCheckGet)
	ts.PUT("/payments/code-check", h.SafaricomCheckSet)
	// v1.10: KRA eTIMS (OSCU) through LedgerPOS Cloud.
	ts.GET("/etims/status", h.EtimsStatus)
	ts.POST("/etims/connect", h.EtimsConnect)
	ts.POST("/etims/disable", h.EtimsDisable)
	ts.PUT("/etims/defaults", h.EtimsDefaults)
	ts.POST("/etims/retry", h.EtimsRetry)
	ts.POST("/etims/branch-warning/dismiss", h.EtimsDismissBranchWarning)
	ts.GET("/etims/notices", h.EtimsNotices)
	ts.POST("/etims/notices/refresh", h.EtimsRefreshNotices)
	ts.POST("/etims/notices/:id/read", h.EtimsNoticeRead)
	ts.POST("/team-sync/assign", h.TeamDeviceAssign)
	ts.POST("/team-sync/remove", h.TeamDeviceRemove)
	ts.POST("/team-sync/approve", h.TeamDeviceApprove)
	// Team join links (owner mints; workers redeem from a new machine).
	ts.POST("/team-sync/invites", h.TeamInviteCreate)
	ts.POST("/team-sync/invites/revoke", h.TeamInviteRevoke)
	// Forgot-PIN recovery: open requests from locked tills + approve.
	ts.GET("/team-sync/pin-resets", h.PinResetList)
	ts.POST("/team-sync/pin-resets/approve", h.PinResetApprove)
	// Owner-approval dialog: mint + cache the cloud owner capability
	// (v1.3.2 — cloud owner RPCs verify a HUMAN, not just a device).
	ts.POST("/team-sync/owner-approval", h.TeamOwnerApproval)
	ts.GET("/team-sync/owner-approval", h.TeamOwnerApprovalStatus)
	// v1.18: "Owner checks" row (owner cloud login on/off; setting it
	// also needs the owner-level check inside the handler).
	ts.GET("/team-sync/owner-checks", h.OwnerChecksGet)
	ts.POST("/team-sync/owner-checks", h.OwnerChecksSet)

	// Stocktake + gift cards (count sessions, code redemption).
	ct := authd.Group("", perm("suppliers.manage"))
	ct.GET("/stock-counts", h.ListStockCounts)
	ct.POST("/stock-counts", h.StartStockCount)
	ct.GET("/stock-counts/:id", h.GetStockCount)
	ct.PUT("/stock-counts/:id/lines", h.SaveCountLine)
	ct.POST("/stock-counts/:id/complete", h.CompleteStockCount)
	authd.POST("/gift-cards/redeem", perm("credit.manage"), h.RedeemGiftCard)
	authd.GET("/gift-cards", perm("credit.manage"), h.ListGiftCards)

	// v1.6.2: contacting customers is orders.notify work, but tills running
	// roles created before that key existed hold pos.sell — either opens the
	// interface (the cyber-café machines were locked out before).
	authd.POST("/orders/:id/notify", permAny("orders.notify", "pos.sell"), h.NotifyOrderReady)
	// Host-side WhatsApp launcher: the desktop app's WebView2 shell swallows
	// window.open and custom-protocol navigation, so the Go process (native,
	// same machine) hands whatsapp:// to the OS itself. Same gate as notify.
	authd.POST("/whatsapp-open", permAny("orders.notify", "pos.sell"), h.WhatsAppOpen)
	// Quotations: view for the till floor, manage to edit the pipeline.
	authd.GET("/quotes", perm("quotes.view"), h.ListQuotes)
	authd.GET("/quotes/:id", perm("quotes.view"), h.GetQuote)
	qm := authd.Group("", perm("quotes.manage"))
	qm.POST("/quotes", h.CreateQuote)
	qm.PUT("/quotes/:id", h.UpdateQuote)
	qm.POST("/quotes/:id/status", h.SetQuoteStatus)
	qm.POST("/quotes/:id/convert", h.ConvertQuote)
	authd.POST("/design-jobs/:id/notify", permAny("orders.notify", "pos.sell"), h.NotifyJobReady)
	authd.GET("/orders/:id/events", perm("orders.view"), h.GetOrderEvents)
	authd.POST("/orders/:id/notes", perm("orders.view"), h.AddOrderNote)
	authd.POST("/orders/:id/jobs", perm("orders.assign"), h.CreateJobFromOrder)
	authd.GET("/assignees", perm("orders.assign"), h.ListAssignees)
	// ---- Embedded SPA ----
	// NOTE: gin only runs group middleware for matched routes, so the
	// static file serving must live inside NoRoute (the handler for
	// every unmatched path): try the real file first, then fall back
	// to index.html for client-side routes. API 404s stay JSON.
	if frontend != nil {
		r.GET("/", serveIndex(frontend))
		r.NoRoute(func(c *gin.Context) {
			if strings.HasPrefix(c.Request.URL.Path, "/api/") {
				c.JSON(404, gin.H{"error": "not found"})
				return
			}
			if c.Request.Method == http.MethodGet && serveStatic(frontend, c) {
				return
			}
			serveIndex(frontend)(c)
		})
	}
	return r
}

// session resolves a bearer token to a fresh principal from its shop's
// file: signature, shop, active account, and not issued before the last
// password change. code is 0 on success, else the HTTP status to answer.
func session(h *handlers.H, token string) (*auth.Principal, *services.Service, int, string) {
	info, err := auth.ParseTokenInfo(h.MasterSecret, token)
	userID, shopID, issuedAt := info.UserID, info.ShopID, info.Issued
	if err != nil {
		return nil, nil, 401, "invalid or expired token"
	}
	if shopID == "" {
		shopID = h.DefaultShop // legacy pre-tenancy tokens
	}
	svc, err := h.Shops.Service(shopID)
	if err != nil {
		return nil, nil, 403, "unknown shop"
	}
	p, err := auth.LoadPrincipal(svc.DB(), userID)
	if err != nil {
		return nil, nil, 403, "account unavailable"
	}
	// Sessions die with the credentials they were issued for.
	// Millisecond-exact via the iat_ms claim (plain iat is only
	// second-precision, which cannot order same-second events).
	changedAt := auth.ParseChangedAt(p.PasswordChangedAt)
	if p.PasswordChangedAt != "" && issuedAt.Before(changedAt) {
		return nil, nil, 401, "session expired, sign in again"
	}
	p.ShopID = shopID
	p.LinkedShops, p.LinkedAt = info.Linked, info.LinkedAt
	return p, svc, 0, ""
}

// trustedProxies parses TRUSTED_PROXIES; nil (trust none) when unset.
func trustedProxies() []string {
	var out []string
	for _, p := range strings.Split(os.Getenv("TRUSTED_PROXIES"), ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

// Request limits (M3). One LAN client must not be able to exhaust the
// till's memory (one huge body) or its connections (slowloris). The
// server sets Read/Write/ReadHeader/Idle timeouts (main.go); body caps
// differ by route, and two routes lift the server deadlines: the
// WebSocket is long-lived (the hub sets its own per-read/per-write
// deadlines) and the OTA download handler legitimately runs for minutes.
const (
	defaultBodyLimit = 1 << 20 // JSON APIs
	uploadBodyLimit  = 4 << 20 // 2 MB images/logo + multipart overhead; CSV import; offline sync batches
	designBodyLimit  = 8 << 20 // 5 MB design attachments + overhead
	invoiceBodyLimit = 9 << 20 // 4 invoice photos of 2 MB + overhead
)

// bodyLimitFor returns the body cap for a matched route pattern.
func bodyLimitFor(route string) int64 {
	switch route {
	case "/api/v1/design/:id/files":
		return designBodyLimit
	case "/api/v1/stock-invoices/read":
		return invoiceBodyLimit
	case "/api/v1/products/:id/image", "/api/v1/settings/logo", "/api/v1/products/import",
		"/api/v1/whatsapp/verify-receipt", "/api/v1/sync":
		return uploadBodyLimit
	}
	return defaultBodyLimit
}

func requestLimits() gin.HandlerFunc {
	return func(c *gin.Context) {
		route := c.FullPath()
		// Best-effort: test recorders cannot set deadlines.
		rc := http.NewResponseController(c.Writer)
		switch route {
		case "/api/v1/ws":
			_ = rc.SetReadDeadline(time.Time{})
			_ = rc.SetWriteDeadline(time.Time{})
			c.Next()
			return
		case "/api/v1/system/update/download":
			_ = rc.SetWriteDeadline(time.Time{})
		}
		if c.Request.Body != nil {
			c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, bodyLimitFor(route))
		}
		c.Next()
	}
}

// serveStatic serves a real embedded file (with proper MIME) when it
// exists. Returns false when the path is not a file (SPA fallback ahead).
func serveStatic(frontend fs.FS, c *gin.Context) bool {
	path := strings.TrimPrefix(c.Request.URL.Path, "/")
	if path == "" {
		return false
	}
	f, err := frontend.Open(path)
	if err != nil {
		return false
	}
	st, serr := f.Stat()
	f.Close()
	if serr != nil || st.IsDir() {
		return false
	}
	http.FileServer(http.FS(frontend)).ServeHTTP(c.Writer, c.Request)
	return true
}

// secureHeaders sets the browser-facing defense headers on every
// response. The CSP is the XSS backstop for the desktop webview AND any
// browser tab on the LAN: scripts may only come from this origin. The
// third-party exception the old Paystack popup toolkit needed is gone
// with that integration (v1.4.4) — the allowlist is now same-origin only.
// Inline handlers and third-party packages are refused; style-src keeps
// 'unsafe-inline' because React style attributes need it.
func secureHeaders() gin.HandlerFunc {
	csp := strings.Join([]string{
		"default-src 'self'",
		"script-src 'self'",
		"script-src-elem 'self'",
		"style-src 'self' 'unsafe-inline'",
		"img-src 'self' data: blob:",
		"font-src 'self' data:",
		"connect-src 'self' https://*.supabase.co ws: wss:",
		"frame-ancestors 'self'",
		"object-src 'none'",
		"base-uri 'self'",
		"form-action 'self'",
	}, "; ")
	// The free invoice reader (v1.19) is compiled code (WebAssembly) that runs
	// in its own worker. A worker follows the rules sent with its own file, so
	// only that file may compile code; the app's pages still may not.
	reader := strings.Replace(csp, "script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'", 1)
	return func(c *gin.Context) {
		if c.Request.URL.Path == "/ocr/worker.min.js" {
			c.Header("Content-Security-Policy", reader)
		} else {
			c.Header("Content-Security-Policy", csp)
		}
		c.Header("X-Content-Type-Options", "nosniff")
		c.Header("X-Frame-Options", "SAMEORIGIN")
		c.Header("Referrer-Policy", "no-referrer")
		// camera=(self): the till may scan barcodes with the device camera
		// (v1.15); other sites framed in can never use it.
		c.Header("Permissions-Policy", "camera=(self), microphone=(), geolocation=()")
		c.Next()
	}
}

func corsMiddleware() gin.HandlerFunc {
	// Strict origin allowlist. The appliance serves its own SPA (same-origin)
	// and dev-mode Vite proxies through :3000, so legitimate browser clients
	// never need cross-origin CORS. The previous wildcard (`*`) let ANY website
	// open in a cashier's browser read the staff/PIN list cross-origin —
	// the /auth/pin-users enumeration surface. Extra origins (e.g. BYO-domain
	// hosting) can be listed in CORS_EXTRA_ORIGINS (comma-separated).
	// Non-allowlisted origins get no ACAO header (browsers block the read)
	// and preflights get 403.
	allowed := map[string]bool{
		"http://localhost:5173":  true,
		"http://127.0.0.1:5173":  true,
		"https://localhost:5173": true,
		"http://localhost:3000":  true,
		"http://127.0.0.1:3000":  true,
		// The official Android client (frontend/android, Capacitor): the
		// WebView origin is fixed and first-party, so it ships allowlisted
		// — a till needs no per-shop CORS config for the APK to work.
		"https://appassets.androidplatform.net": true,
		"capacitor://localhost":                 true,
	}
	for _, o := range strings.Split(os.Getenv("CORS_EXTRA_ORIGINS"), ",") {
		if o = strings.TrimSpace(o); o != "" {
			allowed[o] = true
		}
	}
	return func(c *gin.Context) {
		origin := c.GetHeader("Origin")
		// No Origin header = same-origin / server-to-server; an Origin equal
		// to the request host is the SPA served by this very process.
		sameOrigin := origin == "" ||
			origin == "http://"+c.Request.Host ||
			origin == "https://"+c.Request.Host
		if !sameOrigin && allowed[origin] {
			c.Header("Access-Control-Allow-Origin", origin)
			c.Header("Vary", "Origin")
			c.Header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
			c.Header("Access-Control-Allow-Headers", "Authorization, Content-Type")
		}
		if c.Request.Method == http.MethodOptions {
			if sameOrigin || allowed[origin] {
				c.AbortWithStatus(http.StatusNoContent)
			} else {
				c.AbortWithStatus(http.StatusForbidden)
			}
			return
		}
		c.Next()
	}
}

func serveIndex(frontend fs.FS) gin.HandlerFunc {
	return func(c *gin.Context) {
		data, err := fs.ReadFile(frontend, "index.html")
		if err != nil {
			c.String(500, "frontend not built")
			return
		}
		c.Data(200, "text/html; charset=utf-8", data)
	}
}

// sameOrigin reports whether an Origin header names this server (a
// browser page the till itself served).
func sameOrigin(origin, host string) bool {
	o := strings.TrimPrefix(strings.TrimPrefix(origin, "https://"), "http://")
	return o != "" && strings.EqualFold(o, host)
}
