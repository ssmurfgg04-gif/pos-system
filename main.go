package main

import (
	"context"
	"embed"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/gin-gonic/gin"

	"posapp/internal/cloudmeta"
	"posapp/internal/config"
	"posapp/internal/database"
	"posapp/internal/handlers"
	"posapp/internal/landelivery"
	"posapp/internal/mdns"
	"posapp/internal/offsite"
	"posapp/internal/router"
	"posapp/internal/services"
	"posapp/internal/settings"
	"posapp/internal/tenants"
	"posapp/internal/update"
	"posapp/internal/ws"
)

//go:embed all:frontend/dist
var frontendFiles embed.FS

// Version is stamped at build time (-ldflags "-X main.version=…").
var version = "dev"

const usage = `usage:
  ledgerpos                 desktop mode (default): local app on 127.0.0.1,
                            data under the OS user directory, opens its own
                            app window (Windows) or your browser elsewhere
  ledgerpos android         phone till, run by the APK's service (env:
                            LEDGERPOS_DATA_DIR, LEDGERPOS_LISTEN, LEDGERPOS_LAN)
  ledgerpos serve           server/appliance mode: env-driven (PORT, DB_PATH,
                            DB_DRIVER, POSTGRES_DSN, MDNS_ENABLED, …), binds :PORT
  ledgerpos uninstall       remove the desktop app (shortcuts, registry, files)
  ledgerpos version         print build version
  ledgerpos reset-owner     controlled recovery for a locked-out owner:
                            mints a single-use recovery code (valid until
                            used) for --username. Run it ON THE TILL that
                            holds the store's database. Finish the reset in
                            the app: Login → Forgot password.
  ledgerpos restore-backup  download + decrypt an off-site snapshot:
                            --endpoint PROJECT-URL --bucket NAME
                            --api-key KEY --passphrase PASS
                            [--key REMOTE-KEY] [--out FILE] [--force] [--list]
                            or, through LedgerPOS online (v1.18):
                            --online [--list] [--device TILL] [--key NAME]
                            [--passphrase BACKUP-KEY] [--db FILE] [--out FILE]`

func main() {
	// v1.18: only release builds (version stamped by the release
	// workflow) talk to the live cloud; a home-built copy stays off it
	// unless LEDGERPOS_ALLOW_PROD_CLOUD=1. The guard wraps the default
	// HTTP transport, so every cloud call is covered.
	cloudmeta.SetBuildVersion(version)
	cloudmeta.InstallDefaultGuard()
	args := os.Args[1:]
	if len(args) == 0 {
		os.Exit(runDesktop())
		return
	}
	switch args[0] {
	case "serve":
		runServer()
	case "android": // Android standalone till (see android_mode.go)
		os.Exit(runAndroid())
	case "uninstall", "--uninstall":
		os.Exit(runUninstall())
	case "version", "--version", "-v":
		fmt.Printf("%s %s (%s/%s)\n", appName, version, runtimeGOOS, runtimeGOARCH)
	case "restore-backup":
		os.Exit(runRestoreBackup(args[1:]))
	case "reset-owner":
		os.Exit(runResetOwner(args[1:]))
	case "help", "--help", "-h":
		fmt.Println(usage)
	default:
		fmt.Fprintf(os.Stderr, "unknown command %q\n\n%s\n", args[0], usage)
		os.Exit(2)
	}
}

// runServer is the appliance path: every knob comes from the environment.
func runServer() {
	cfg := config.Load()
	startApp(cfg, ":"+cfg.Port, nil, nil)
}

// ensureDefaultShop adopts the pre-tenancy database as the "default" shop
// (zero data migration) and registers every existing username for routing.
// Returns the default shop id.
//
// DATA-LOSS GUARD: adoption is skipped ONLY when the legacy pos.db is
// already referenced by some registered shop. A named shop created later
// (join link, second signup) no longer leaves pos.db orphaned — if it
// holds data and nobody points at it, it is adopted as its own shop so
// the inventory stays reachable. Users from that orphan also get
// re-registered so their logins land where their work lives.
func ensureDefaultShop(reg *tenants.Registry, db *database.DB, dbPath, storeName string) string {
	abs, err := filepath.Abs(dbPath)
	if err != nil {
		abs = dbPath
	}
	// Already registered? Nothing to do.
	for _, s := range reg.ShopList {
		if sameFile(s.DBFile, abs) {
			return s.ID
		}
	}
	// Legacy pos.db not referenced anywhere — does it hold data?
	var products, users int64
	_ = db.QueryRow(`SELECT COUNT(*) FROM products`).Scan(&products)
	_ = db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&users)
	if len(reg.ShopList) == 0 || products > 0 || users > 0 {
		name := storeName
		if len(reg.ShopList) > 0 {
			name = strings.TrimSpace(storeName + " (recovered)")
		}
		shop, err := reg.CreateShop(name, abs, time.Now().UTC().Format(time.RFC3339))
		if err != nil {
			log.Fatalf("tenant registry: %v", err)
		}
		rows, err := db.Query(`SELECT username FROM users`)
		if err == nil {
			defer rows.Close()
			for rows.Next() {
				var u string
				if err := rows.Scan(&u); err == nil {
					_ = reg.RegisterUser(u, shop.ID) // best-effort; dupes impossible here
				}
			}
		}
		if len(reg.ShopList) > 1 {
			log.Printf("RECOVERED %s as shop %q (%d products, %d users), it was no longer referenced by the registry", abs, name, products, users)
		} else {
			log.Printf("adopted %s as default shop %s", abs, shop.ID)
		}
		return shop.ID
	}
	// Named shops exist and pos.db is empty — leave it alone.
	for _, s := range reg.ShopList {
		if s.Name != "" {
			return s.ID
		}
	}
	return ""
}

// sameFile compares two paths after cleaning (no syscalls — best effort).
func sameFile(a, b string) bool {
	if a == b {
		return true
	}
	ra, err1 := filepath.Abs(a)
	rb, err2 := filepath.Abs(b)
	if err1 != nil || err2 != nil {
		return false
	}
	// Windows paths are case-insensitive.
	la, lb := strings.ToLower(ra), strings.ToLower(rb)
	return la == lb || filepath.Base(la) == filepath.Base(lb) && filepath.Dir(la) == filepath.Dir(lb)
}

// desktopMeta carries the desktop-mode facts into startApp.
type desktopMeta struct {
	Port     string
	FirstRun bool
	OnReady  func() // invoked once the listener accepts (open the browser)
	Platform string // "android" for the phone till; empty elsewhere
}

// startApp boots the whole stack and blocks until SIGINT/SIGTERM or an
// admin POST /system/quit (desktop mode only). desk == nil → server mode.
func startApp(cfg *config.Config, addr string, desk *desktopMeta, onQuit chan struct{}) {
	gin.SetMode(cfg.GinMode)

	// Deployment secrets (.env next to the database) load BEFORE anything
	// reads the environment — OFFSITE_ENDPOINT and friends belong in
	// the file, not in a settings form. Real env vars always win.
	config.LoadEnvFileNear(cfg.SQLitePath)
	cloudmeta.Reload()
	services.ReloadCloud()
	cloudmeta.AnnounceIfOff()

	// Staged rollback ("Undo update"): restore pre-update databases and
	// registry BEFORE anything opens them.
	restoreDataDir := filepath.Dir(cfg.SQLitePath)
	if restoreDataDir == "" || restoreDataDir == "." {
		restoreDataDir = "."
	}
	if reason := handlers.RestorePending(restoreDataDir); reason != "" {
		log.Printf("ROLLBACK applied: %s", reason)
	}

	db, err := database.Open(cfg.DBDriver, cfg.SQLitePath, cfg.PostgresDSN)
	if err != nil {
		log.Fatalf("database: %v", err)
	}
	if err := db.Migrate(); err != nil {
		failedBoot(db, restoreDataDir, fmt.Errorf("migrate: %w", err))
	}
	if err := db.Seed(cfg.SeedDemoData); err != nil {
		failedBoot(db, restoreDataDir, fmt.Errorf("seed: %w", err))
	}
	// Secrets at rest (mpesa_passkey on legacy tills, sync_service_key,
	// ...): the vault key lives NEXT TO the database, outside it — a
	// copied DB file alone reveals no payment secrets. Existing
	// plaintext rows are re-encrypted transparently on this boot.
	keyDir := filepath.Dir(cfg.SQLitePath)
	if keyDir == "" || keyDir == "." {
		keyDir = "."
	}
	settings.UseKeyFile(filepath.Join(keyDir, "secret.key"))
	st, err := settings.New(db)
	if err != nil {
		log.Fatalf("settings: %v", err)
	}

	// Tenant registry: existing single-shop boxes adopt their database
	// as the "default" shop (zero data migration); new boxes start empty.
	regDir := filepath.Dir(cfg.SQLitePath)
	if regDir == "" || regDir == "." {
		regDir = "."
	}
	reg, err := tenants.Load(regDir)
	if err != nil {
		log.Fatalf("tenants: %v", err)
	}
	storeName := st.Get("store_name")
	if storeName == "" {
		storeName = "My Shop"
	}
	defaultShop := ensureDefaultShop(reg, db, cfg.SQLitePath, storeName)
	masterSecret := reg.EnsureJWTSecret(st.Get("jwt_secret"))

	hub := ws.NewHub(func() []byte { return []byte(masterSecret) })
	go hub.Run()

	dbPool := tenants.NewPool(reg, cfg.DBDriver, cfg.PostgresDSN)
	dbPool.Inject(defaultShop, db)
	shopPool := services.NewShopPool(dbPool, hub, nil)
	defSvc, err := shopPool.Service(defaultShop)
	if err != nil {
		log.Fatalf("shop service: %v", err)
	}
	// Each shop has its own print queue (v1.17); the first shop's printer
	// is the till's printer, which other shops borrow until they choose
	// one of their own.
	pw := defSvc.Printer()
	shopPool.SetPrinter(pw)

	h := handlers.New(db, defSvc.Settings(), defSvc, hub, pw)
	h.Tenants = reg
	h.Shops = shopPool
	h.DefaultShop = defaultShop
	h.MasterSecret = []byte(masterSecret)
	h.Updater = update.NewChecker(version, update.Repo, defSvc.Settings())
	h.Version = version
	// Version stamps team-sync heartbeats (device roster shows releases).
	defSvc.SetVersion(version)
	shopPool.SetVersion(version)
	if ow, err := shopPool.Uploader(defaultShop); err == nil {
		h.Offsite = ow
	}

	h.Desktop.SignupAllowed = os.Getenv("ALLOW_SIGNUP") == "true"
	if desk != nil {
		h.Desktop = handlers.DesktopStatus{
			Desktop:       true,
			Version:       version,
			FirstRun:      desk.FirstRun,
			Port:          desk.Port,
			SignupAllowed: os.Getenv("ALLOW_SIGNUP") == "true",
			Platform:      desk.Platform,
		}
		if onQuit != nil {
			h.OnQuit = func() { close(onQuit) }
		}
	}

	// Frontend assets from the embedded build (single binary deploys).
	frontend, err := fs.Sub(frontendFiles, "frontend/dist")
	if err != nil {
		log.Fatalf("embed: %v", err)
	}
	engine := router.New(h, frontend)

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	// Background workers: each shop's print queue runs from here (shops
	// opened later start theirs on open); sweeper, backups, and uploads
	// run per shop (default shop starts here, rest on open).
	shopPool.StartPrinters(ctx)
	h.Shops.EnsureStarted(ctx, h.DefaultShop)
	if !otaDisabled() {
		go h.Updater.StartLoop(ctx)
	}
	// OTA engine: stage releases as they appear, install at the first
	// quiet moment. This is how tills actually get updates — the old
	// flow needed a human to click Install on every machine, and the
	// fleet fell versions behind.
	go func() {
		if otaDisabled() {
			// Android: updates ship as a new APK; the binary is read-only.
			log.Printf("OTA updater disabled on this platform")
			return
		}
		tick := time.NewTicker(15 * time.Minute)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				h.AutoApplyTick(ctx)
			}
		}
	}()
	// Central key vault: pull payment/deployment config from the cloud
	// (device-gated RPC + anon public rows) and keep it fresh — rotation
	// is a SQL UPDATE in Supabase, never a site visit. Real env wins.
	defSvc.StartCloudConfig(ctx)

	// LAN presence: broadcast this till on the shop WiFi and serve the
	// tiny delivery endpoint sibling tills talk to (PIN-reset code
	// hand-off). Best-effort everywhere — a blocked multicast or a
	// firewall prompt must never take the till down; the owner can
	// always read the code aloud as before.
	// v1.17: on a Windows desktop till, the network listener and the mDNS
	// announcement only start once a second till is on this till's team
	// roster. They are what makes Windows show its firewall popup on
	// first start, and a one-till shop has no sibling to talk to. A
	// cashier pressing Cancel there also left Windows blocking the app
	// for good. Server/appliance mode keeps announcing from the start
	// (LAN terminals find the server that way).
	startLAN := func() {
		if lan, err := landelivery.Start(ctx, atoi(cfg.Port),
			func() landelivery.Identity {
				id := landelivery.Identity{
					DeviceName: defSvc.DeviceName(),
					AppVersion: version,
				}
				if devID, team, ok := defSvc.PublicSyncIdentity(); ok {
					id.DeviceID = devID
					id.Team = team
				}
				return id
			},
			func() int64 { return defSvc.PendingPinResetRequestID() },
			func(requestID int64, code string) error {
				return defSvc.StorePushedPinResetCode(requestID, code)
			}); err != nil {
			log.Printf("[lan] delivery unavailable: %v", err)
			mdns.Broadcast(ctx, st.GetString("app_name", "Point of Sale"), atoi(cfg.Port))
		} else {
			mdns.Broadcast(ctx, st.GetString("app_name", "Point of Sale"), lan.Port)
			// Publish the LAN delivery address on the next
			// heartbeat: sibling tills reach this machine directly
			// even on WiFi networks that block multicast.
			defSvc.SetLanAddr(fmt.Sprintf("%s:%d", mdns.LANIP(), lan.Port))
		}
	}
	if cfg.MDNSEnabled {
		if desk == nil || runtimeGOOS != "windows" {
			startLAN()
		} else {
			go func() {
				wait := 20 * time.Second
				for {
					select {
					case <-ctx.Done():
						return
					case <-time.After(wait):
					}
					if siblings, _ := defSvc.HasSiblingTills(); siblings {
						startLAN()
						return
					}
					wait = 5 * time.Minute
				}
			}()
		}
	}

	// Slowloris / slow-reader / idle-connection limits (M3). The write
	// budget covers big CSV exports on a slow link. The router lifts these
	// deadlines for the WebSocket (the hub sets its own) and the
	// minutes-long OTA download, and caps request bodies per route.
	srv := &http.Server{
		Addr:              addr,
		Handler:           engine,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       60 * time.Second,
		WriteTimeout:      5 * time.Minute,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    64 << 10,
	}

	// Own the listener so the port is known before serving starts
	// (desktop mode needs it for the browser URL + port file).
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		log.Fatalf("listen: %v", err)
	}
	// Serve first, then the ready hook: OnReady may block (the native
	// app window runs its message loop there until the user closes it),
	// and Serve must already be accepting or the window loads a dead
	// page. Shutdown still flows through the quit channel below.
	go func() {
		log.Printf("%s listening on %s (db=%s, mpesa=%s)", st.GetString("app_name", "Point of Sale"), ln.Addr().String(), cfg.DBDriver, st.GetString("mpesa_env", "mock"))
		if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
			log.Fatalf("serve: %v", err)
		}
	}()
	if desk != nil && desk.OnReady != nil {
		go func() { desk.OnReady() }()
	}

	// Block until OS signal or (desktop mode) admin quit.
	sigDone := make(chan struct{})
	go func() {
		<-ctx.Done()
		close(sigDone)
	}()
	select {
	case <-sigDone:
		log.Printf("shutting down...")
	case <-onQuit:
		log.Printf("quit requested by admin session, shutting down...")
	}

	// Stop background workers BEFORE closing the database — otherwise
	// the sweeper/backup/sync loops race db.Close() through the shutdown
	// window (update-quit corruption risk found in the data-loss audit).
	stop()

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutdownCtx)
	_ = db.Close()

	// Undo-update relaunch: the rolled-back exe takes over seamlessly.
	if exe := handlers.RelaunchAfterQuit(restoreDataDir); exe != "" {
		log.Printf("relaunching rolled-back build: %s", exe)
		go handlers.RelaunchExternal(exe)
	}
}

func atoi(s string) int {
	n, err := strconv.Atoi(s)
	if err != nil {
		return 0
	}
	return n
}

// runResetOwner is the controlled recovery path for an owner who cannot
// sign in (and has no staff left to mint them a join link). It must be run
// on the machine that holds the store's database — physical access IS the
// authentication here — and it never reveals or bypasses a password: it
// mints a single-use recovery code that the owner then redeems through the
// app's Forgot-password flow, where the replacement password is chosen and
// the use is audited.
func runResetOwner(args []string) int {
	fs := flag.NewFlagSet("reset-owner", flag.ContinueOnError)
	username := fs.String("username", "", "owner username to recover")
	yes := fs.Bool("yes", false, "skip the confirmation prompt")
	if err := fs.Parse(args); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 2
	}
	if strings.TrimSpace(*username) == "" {
		fmt.Fprintln(os.Stderr, "reset-owner: --username is required")
		return 2
	}
	dir, err := userDataDir()
	if err != nil {
		fmt.Fprintln(os.Stderr, "reset-owner:", err)
		return 1
	}
	dbPath := filepath.Join(dir, "pos.db")
	if !fileExists(dbPath) {
		fmt.Fprintf(os.Stderr, "reset-owner: no database found at %s, run this on the till that holds the store's data\n", dbPath)
		return 1
	}
	if !*yes {
		fmt.Printf("This mints a single-use recovery code for %q on THIS machine's store (%s).\n", *username, dbPath)
		fmt.Print("Continue? [y/N] ")
		var answer string
		if _, err := fmt.Scanln(&answer); err != nil || (answer != "y" && answer != "Y") {
			fmt.Println("Aborted, nothing changed.")
			return 1
		}
	}
	db, err := database.Open("sqlite", dbPath, "")
	if err != nil {
		fmt.Fprintln(os.Stderr, "reset-owner:", err)
		return 1
	}
	defer db.Close()
	if err := db.Migrate(); err != nil {
		fmt.Fprintln(os.Stderr, "reset-owner:", err)
		return 1
	}
	st, err := settings.New(db)
	if err != nil {
		fmt.Fprintln(os.Stderr, "reset-owner:", err)
		return 1
	}
	svc := services.New(db, st, nil, nil)
	var userID int64
	var fullName string
	if err := db.QueryRow(`SELECT id, COALESCE(full_name, username) FROM users WHERE LOWER(username) = LOWER(?) AND is_active = 1`, *username).Scan(&userID, &fullName); err != nil {
		fmt.Fprintf(os.Stderr, "reset-owner: no active user named %q on this machine\n", *username)
		return 1
	}
	code, err := svc.IssueRecoveryCode(userID)
	if err != nil {
		fmt.Fprintln(os.Stderr, "reset-owner:", err)
		return 1
	}
	svc.Audit(userID, *username, "RECOVERY_CODE_ISSUED", "user", *username, "reset-owner CLI")
	fmt.Printf("\nRecovery code for %s (%s):\n\n    %s\n\n", fullName, *username, code)
	fmt.Println("Open the app, choose Forgot password, enter the code and the new password.")
	fmt.Println("The code is single-use, it stops working the moment the password is reset.")
	return 0
}

// runRestoreBackup downloads (latest or named key) and decrypts an off-site
// snapshot. Flags only — scriptable for a dead-box recovery.
func runRestoreBackup(args []string) int {
	fs := flag.NewFlagSet("restore-backup", flag.ContinueOnError)
	endpoint := fs.String("endpoint", "", "Supabase project URL")
	bucket := fs.String("bucket", "", "storage bucket name")
	apikey := fs.String("api-key", "", "service_role key (or env OFFSITE_API_KEY)")
	pass := fs.String("passphrase", "", "backup passphrase (or env OFFSITE_PASSPHRASE)")
	key := fs.String("key", "", "exact remote key (default: newest under --prefix)")
	prefix := fs.String("prefix", "shop", "key prefix for --list / newest lookup")
	out := fs.String("out", "pos-restored.db", "decrypted output file")
	list := fs.Bool("list", false, "list remote keys and exit")
	force := fs.Bool("force", false, "overwrite existing --out file")
	online := fs.Bool("online", false, "v1.18: use this till's LedgerPOS online link (no endpoint, bucket or key needed)")
	device := fs.String("device", "", "with --online: restore that till's newest backup (default: newest of any till)")
	dbFlag := fs.String("db", "", "with --online: this till's database (default: the desktop data folder)")
	if err := fs.Parse(args); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 2
	}
	if *online {
		return runRestoreOnline(*dbFlag, *device, *key, *pass, *out, *list, *force)
	}
	if *apikey == "" {
		*apikey = os.Getenv("OFFSITE_API_KEY")
	}
	if *pass == "" {
		*pass = os.Getenv("OFFSITE_PASSPHRASE")
	}
	cfg := offsite.Config{ProjectURL: *endpoint, Bucket: *bucket, Key: *apikey, Prefix: *prefix}
	if cfg.ProjectURL == "" || cfg.Bucket == "" || cfg.Key == "" {
		fmt.Fprintln(os.Stderr, "restore-backup: endpoint, bucket, and api key are required")
		return 2
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	if *list {
		keys, err := offsite.ListObjects(ctx, cfg, *prefix+"/")
		if err != nil {
			fmt.Fprintln(os.Stderr, "list:", err)
			return 1
		}
		for _, k := range keys {
			fmt.Printf("%s  %s\n", k.LastModified, k.Name)
		}
		return 0
	}
	if *key == "" {
		keys, err := offsite.ListObjects(ctx, cfg, *prefix+"/")
		if err != nil {
			fmt.Fprintln(os.Stderr, "list:", err)
			return 1
		}
		if len(keys) == 0 {
			fmt.Fprintln(os.Stderr, "restore-backup: no snapshots under prefix "+*prefix)
			return 1
		}
		best := keys[0].Name
		for _, k := range keys[1:] {
			if k.Name > best {
				best = k.Name
			}
		}
		*key = best
	}
	if *pass == "" {
		fmt.Fprintln(os.Stderr, "restore-backup: passphrase is required")
		return 2
	}
	if _, err := os.Stat(*out); err == nil && !*force {
		fmt.Fprintf(os.Stderr, "restore-backup: %s exists (use --force)\n", *out)
		return 1
	}
	rc, err := offsite.DownloadObject(ctx, cfg, *key)
	if err != nil {
		fmt.Fprintln(os.Stderr, "download:", err)
		return 1
	}
	tmp, err := os.CreateTemp("", "restore-*.enc")
	if err != nil {
		rc.Close()
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	tmpName := tmp.Name()
	_, err = io.Copy(tmp, rc)
	rc.Close()
	tmp.Close()
	if err != nil {
		os.Remove(tmpName)
		fmt.Fprintln(os.Stderr, "download:", err)
		return 1
	}
	if err := offsite.DecryptFile(tmpName, *pass, *out); err != nil {
		os.Remove(tmpName)
		fmt.Fprintln(os.Stderr, "decrypt:", err)
		return 1
	}
	os.Remove(tmpName)
	fmt.Printf("restored %s -> %s\n", *key, *out)
	return 0
}

// runRestoreOnline lists or restores off-till backups saved through
// LedgerPOS online (v1.18). It uses this till's own cloud identity, so it
// must run on a till that is approved in the shop (a replacement till joins
// with a join link first). The backup key comes from --passphrase, or from
// this till's own settings when it is the till that made the backup.
func runRestoreOnline(dbPath, device, name, pass, out string, list, force bool) int {
	if dbPath == "" {
		dir, err := userDataDir()
		if err != nil {
			fmt.Fprintln(os.Stderr, "restore-backup:", err)
			return 1
		}
		dbPath = filepath.Join(dir, "pos.db")
	}
	if !fileExists(dbPath) {
		fmt.Fprintf(os.Stderr, "restore-backup: no database found at %s, run this on a till that is connected to the shop\n", dbPath)
		return 1
	}
	db, err := database.Open("sqlite", dbPath, "")
	if err != nil {
		fmt.Fprintln(os.Stderr, "restore-backup:", err)
		return 1
	}
	defer db.Close()
	if err := db.Migrate(); err != nil {
		fmt.Fprintln(os.Stderr, "restore-backup:", err)
		return 1
	}
	st, err := settings.New(db)
	if err != nil {
		fmt.Fprintln(os.Stderr, "restore-backup:", err)
		return 1
	}
	svc := services.New(db, st, nil, nil)
	tf, ok := svc.TillFiles()
	if !ok {
		fmt.Fprintln(os.Stderr, "restore-backup: this till is not connected to LedgerPOS online (Settings → Team)")
		return 1
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
	defer cancel()
	if list {
		files, err := offsite.CloudList(ctx, tf)
		if err != nil {
			fmt.Fprintln(os.Stderr, "list:", err)
			return 1
		}
		for _, f := range files {
			fmt.Printf("%s  %-36s  %s  %d bytes\n", f.CreatedAt, f.Device, f.Name, f.Size)
		}
		return 0
	}
	if pass == "" {
		pass = st.Get(offsite.PassphraseKey)
	}
	if pass == "" {
		fmt.Fprintln(os.Stderr, "restore-backup: the backup key is required (--passphrase; the owner sees it in Settings → System)")
		return 2
	}
	if _, err := os.Stat(out); err == nil && !force {
		fmt.Fprintf(os.Stderr, "restore-backup: %s exists (use --force)\n", out)
		return 1
	}
	f, err := offsite.CloudRestore(ctx, tf, device, name, pass, out)
	if err != nil {
		fmt.Fprintln(os.Stderr, "restore-backup:", err)
		return 1
	}
	fmt.Printf("restored %s (till %s) -> %s\n", f.Name, f.Device, out)
	return 0
}

// failedBoot handles a database upgrade that failed at boot. On Windows,
// right after an update, it puts the previous version back by itself
// (data and program, review #17) and starts it; otherwise, or when that
// is not safe, it stops with the error as before.
func failedBoot(db *database.DB, dataDir string, cause error) {
	if runtimeGOOS != "windows" || version == "dev" || !db.IsSQLite() {
		log.Fatalf("%v", cause)
	}
	exe, err := os.Executable()
	if err != nil {
		log.Fatalf("%v (no automatic rollback: %v)", cause, err)
	}
	if real, rerr := filepath.EvalSymlinks(exe); rerr == nil {
		exe = real
	}
	salesSince := func(t time.Time) int {
		var n int
		if err := db.QueryRow(`SELECT COUNT(*) FROM orders WHERE datetime(created_at) >= datetime(?)`,
			t.UTC().Format("2006-01-02 15:04:05")).Scan(&n); err != nil {
			return -1 // unknown: never restore over what can't be counted
		}
		return n
	}
	why, ok := handlers.AutoRollbackFailedUpgrade(dataDir, version, exe, cause, salesSince, func() { _ = db.Close() })
	if !ok {
		log.Fatalf("%v (no automatic rollback: %s)", cause, why)
	}
	log.Printf("%v: rolled back to the previous version, restarting it", cause)
	handlers.RelaunchExternal(exe)
	os.Exit(1)
}
