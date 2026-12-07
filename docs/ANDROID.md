# LedgerPOS on Android: the phone is the till

The APK runs the **same audited Go till** as the PC builds, on the phone. The
WebView shows the bundled React UI, which talks to the till on
`http://127.0.0.1:<port>` with the normal bearer token. The phone joins team
sync like any PC till. LAN-terminal mode (connect to a PC till on the WiFi)
is still available.

## Architecture

```
MainActivity (Capacitor WebView, origin https://appassets.androidplatform.net)
  ├─ AndroidGate.tsx   first launch: "This phone is the till" | "Connect to a till on this WiFi"
  │                    waits for the till's health check, error screen + "Send logs"
  ├─ TillPlugin        JS bridge: mode, start/restart, logs, battery, Bluetooth, share
  └─ TillService       foreground service (specialUse), START_STICKY, partial wake lock
       ├─ exec nativeLibraryDir/libledgerpos.so android      ← the Go till
       │     env: LEDGERPOS_DATA_DIR=filesDir/till, LEDGERPOS_LISTEN=127.0.0.1:8765,
       │          LEDGERPOS_LAN=0|1, LEDGERPOS_DNS=<active network DNS>, TZ=<phone zone>,
       │          GOMEMLIMIT=160MiB, GOGC=75
       │     stdout/stderr → filesDir/till/logs/till.log (rotated at 2 MB)
       │     health probe /api/v1/health; restart with backoff 2s…60s, gives up after 8
       └─ BtPrintBridge     127.0.0.1:9101 → paired Bluetooth (SPP) ESC/POS printer
BootReceiver: optional start on boot / after APK update
```

Why the binary is a `.so`: Android 10+ forbids exec from writable app dirs (W^X).
`nativeLibraryDir` is exec-allowed, so the till ships as
`jniLibs/<abi>/libledgerpos.so` and `packagingOptions.jniLibs.useLegacyPackaging true`
makes the installer extract it there.

### ABIs

| ABI | Go target | Notes |
| --- | --- | --- |
| arm64-v8a | `GOOS=android GOARCH=arm64` | most phones |
| armeabi-v7a | `GOOS=linux GOARCH=arm GOARM=7`, static | many cheap Tecno/itel/Infinix phones run 32-bit userland. `android/arm` needs cgo external linking, so this is a static Linux binary (runs on the Android kernel). |
| x86_64 | `GOOS=linux GOARCH=amd64`, static | emulators |

Built by `scripts/android-build-till.sh` (run after `npm run build`; the binary
embeds `frontend/dist`). Each binary is ~30 MB uncompressed.

### Go-side hooks (small on purpose)

- `ledgerpos android` subcommand (`android_mode.go`): loopback-only unless
  `LEDGERPOS_LAN=1`; data, tmp, logs and backups under `LEDGERPOS_DATA_DIR`;
  `HOME`/`TMPDIR`/`SQLITE_TMPDIR` point there; mDNS off by default;
  `CORS_EXTRA_ORIGINS` gets the WebView origin; OTA updater off (the APK is the
  update channel).
- `platform_fix.go` / `platform_phone_fixes.go`: embedded tzdata and `time.Local`
  from `TZ` (falls back to Africa/Nairobi, never UTC). If `/etc/resolv.conf` is
  missing, a pure-Go resolver uses the phone's DNS, then 1.1.1.1 / 8.8.8.8 / 9.9.9.9.
  `SSL_CERT_DIR` is set to the Conscrypt APEX (Android 14+) and `/system/etc/security/cacerts`.
- `/api/v1/desktop` status reports `platform: "android"`.
- 32-bit: a few untyped constants overflowed `int` on GOARCH=arm. They are now
  explicit `int64`. `go vet` passes for linux/arm.

### Printing (Bluetooth ESC/POS)

1. Pair the printer in Android Bluetooth settings.
2. LedgerPOS → Settings → System → *This phone* → Bluetooth receipt printer → Choose.
3. Settings → Printer → set the target to `tcp://127.0.0.1:9101` → Save → Test print.

The Go print queue writes raw ESC/POS to the bridge, and the bridge forwards it
over RFCOMM. Retries, the drawer kick and test prints work unchanged.

### Sharing / WhatsApp

Android WebView has no Web Share API. `installAndroidShareShim()` adds
`navigator.share` backed by `ACTION_SEND`, so the existing receipt-share flow
hands the receipt image to WhatsApp (or any app). `whatsapp://` deep links
open through Capacitor's external-URL handling.

## Reliability on cheap phones

- Foreground service + ongoing notification + partial wake lock + `START_STICKY`.
- On first ready, the user is asked to exempt the app from battery
  optimisation. OEM-specific steps are shown for Tecno/Infinix/itel
  (Phone Master, auto-start), Samsung (Never sleeping apps), Xiaomi, Oppo/Realme/Vivo
  and Huawei. They are also in Settings → System.
- `GOMEMLIMIT=160MiB` keeps the heap small on 1–2 GB phones.
- SQLite + clean SIGTERM shutdown: the service sends SIGTERM and waits 5 s.
  The WAL survives a hard kill.
- The port is chosen once (8765, or the next free one) and kept, because the
  till URL is stored in the SPA.

## Manual test checklist

Run on at least one 32-bit phone (Tecno/itel, armeabi-v7a) and one recent Samsung (Android 14+).

1. **Install**: `adb install ledgerpos-android-*.apk`. Check that `unzip -l` lists
   `lib/<abi>/libledgerpos.so` for all 3 ABIs.
2. **First launch**: the chooser appears. Pick *This phone is the till*. You
   should see "Starting the till…", then the login/signup screen within ~60 s.
   Allow notifications; the "LedgerPOS till is running" notification is visible.
3. **Battery prompt**: shown once. "Allow background running" opens the system
   dialog.
4. **Offline sale**: turn on airplane mode, ring up a cash sale, print or share the
   receipt, and check that it appears in Orders and Reports with the right local
   time (EAT).
5. **Close the app**: swipe it from recents. The notification stays. Reopen: no
   restart delay.
6. **Kill the till**: `adb shell kill <pid of libledgerpos.so>`. It restarts
   within seconds and the UI recovers.
7. **Reboot**: with "Start the till when the phone turns on" on, the notification
   appears after unlock. Open the app; your data is intact.
8. **Sync with a PC till**: link the phone into the team (Settings → Team),
   make sales on both, and confirm that both see each other's sales and stock.
   DNS and TLS work on mobile data and WiFi.
9. **Bluetooth print**: pair a 58 mm printer, choose it, set the target to
   `tcp://127.0.0.1:9101`, and test print. Turn the printer off, sell, turn it on:
   the queued receipt prints.
10. **WhatsApp receipt**: share a receipt with a customer number. WhatsApp opens
    with the image.
11. **Battery killers**: leave the phone locked for 2 h on battery (Tecno/Infinix
    with Phone Master defaults, then with the whitelist). Record whether the
    till survived and whether sync caught up.
12. **Terminal mode**: Settings → System → Change → connect to a PC till's LAN
    address. Then switch back to standalone; the phone's own data is still there.
13. **Send logs**: force a failure (for example `adb shell pm clear` while running)
    and check that "Send logs" opens the share sheet with `till.log`.
14. **Upgrade**: install a newer APK over the old one. The till restarts
    (MY_PACKAGE_REPLACED) and the data is kept.
