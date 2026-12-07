package app.ledgerpos.android;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.TimeZone;

/**
 * Foreground service that owns the till process (the Go binary shipped as
 * jniLibs/<abi>/libledgerpos.so, exec'd from nativeLibraryDir — the only
 * app location Android 10+ allows exec from). Restarts it with backoff if
 * it dies; START_STICKY so the OS brings the service back after a kill.
 */
public class TillService extends Service {
    static final String TAG = "LedgerTill";
    static final String CHANNEL = "till";
    static final int NOTIF_ID = 8765;
    public static final String ACTION_STOP = "app.ledgerpos.android.STOP";

    // Observable state for TillPlugin (single process, so statics are fine).
    static volatile String state = "stopped"; // stopped|starting|ready|crashed|failed
    static volatile String lastError = "";
    static volatile int port = 0;
    static volatile int restarts = 0;

    private HandlerThread thread;
    private Handler handler;
    private volatile Process proc;
    private volatile boolean stopping = false;
    private PowerManager.WakeLock wake;
    private BtPrintBridge bridge;

    public static void start(Context ctx) {
        Intent i = new Intent(ctx, TillService.class);
        if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i); else ctx.startService(i);
    }

    public static void stop(Context ctx) {
        Intent i = new Intent(ctx, TillService.class).setAction(ACTION_STOP);
        ctx.startService(i);
    }

    static File dataDir(Context ctx) { return new File(ctx.getFilesDir(), "till"); }
    static File logFile(Context ctx) { return new File(new File(dataDir(ctx), "logs"), "till.log"); }

    @Override
    public void onCreate() {
        super.onCreate();
        thread = new HandlerThread("till-supervisor");
        thread.start();
        handler = new Handler(thread.getLooper());
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopping = true;
            handler.post(this::shutdown);
            return START_NOT_STICKY;
        }
        startInForeground();
        stopping = false;
        if (proc == null && !"starting".equals(state)) {
            state = "starting";
            handler.post(this::launch);
        }
        return START_STICKY;
    }

    private void startInForeground() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "Till running", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("Keeps the till open so sales and sync keep working");
            nm.createNotificationChannel(ch);
        }
        Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int piFlags = Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0;
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, piFlags);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CHANNEL) : new Notification.Builder(this);
        Notification n = b.setContentTitle("LedgerPOS till is running")
                .setContentText("Sales are saved on this phone and synced to your team")
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentIntent(pi)
                .setOngoing(true)
                .build();
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        } else {
            startForeground(NOTIF_ID, n);
        }
    }

    private void launch() {
        if (stopping) return;
        state = "starting";
        lastError = "";
        try {
            File bin = new File(getApplicationInfo().nativeLibraryDir, "libledgerpos.so");
            if (!bin.exists()) throw new IllegalStateException("till binary missing for this phone's CPU (" + Build.SUPPORTED_ABIS[0] + ")");
            File dir = dataDir(this);
            new File(dir, "logs").mkdirs();
            rotateLog(logFile(this));
            port = TillPrefs.port(this);

            ProcessBuilder pb = new ProcessBuilder(bin.getAbsolutePath(), "android");
            Map<String, String> env = pb.environment();
            env.put("LEDGERPOS_DATA_DIR", dir.getAbsolutePath());
            env.put("LEDGERPOS_LISTEN", "127.0.0.1:" + port);
            env.put("LEDGERPOS_LAN", TillPrefs.lan(this) ? "1" : "0");
            env.put("LEDGERPOS_DNS", dnsServers());
            env.put("TZ", TimeZone.getDefault().getID());
            env.put("GOMEMLIMIT", "160MiB"); // keep the Go heap tidy on 1-2 GB phones
            env.put("GOGC", "75");
            pb.redirectErrorStream(true);
            pb.directory(dir);
            Process p = pb.start();
            proc = p;
            pumpLog(p);
            acquireWake();
            if (TillPrefs.btPrinter(this) != null) {
                bridge = new BtPrintBridge(this, TillPrefs.btPrinter(this), BtPrintBridge.PORT);
                bridge.start();
            }
            // Health probe until ready (or the process dies).
            long deadline = System.currentTimeMillis() + 90_000; // first boot migrates the DB
            while (System.currentTimeMillis() < deadline && !stopping) {
                if (!alive(p)) break;
                if (healthy(port)) { state = "ready"; restarts = 0; break; }
                Thread.sleep(400);
            }
            if (!"ready".equals(state) && !stopping) {
                lastError = alive(p) ? "The till did not answer within 90 seconds" : "The till stopped while starting (exit " + exitOf(p) + ")";
                if (alive(p)) p.destroy();
            }
            int code = p.waitFor(); // blocks the supervisor thread until exit
            proc = null;
            if (stopping) return;
            if (lastError.isEmpty()) lastError = "The till stopped (exit " + code + ")";
            scheduleRestart();
        } catch (Throwable t) {
            proc = null;
            lastError = String.valueOf(t.getMessage());
            Log.e(TAG, "launch", t);
            if (!stopping) scheduleRestart();
        }
    }

    private void scheduleRestart() {
        restarts++;
        if (restarts > 8) { state = "failed"; return; } // shown with "Send logs"
        state = "crashed";
        long delay = Math.min(60_000L, 1000L << Math.min(restarts, 6));
        Log.w(TAG, "restart #" + restarts + " in " + delay + "ms: " + lastError);
        handler.postDelayed(this::launch, delay);
    }

    /** Called by the UI "Try again" after a hard failure. */
    static void resetBackoff() { restarts = 0; }

    private void shutdown() {
        Process p = proc;
        if (p != null) {
            // SIGTERM: Go stops workers and closes SQLite cleanly.
            p.destroy();
            try {
                for (int i = 0; i < 50 && alive(p); i++) Thread.sleep(100);
            } catch (InterruptedException ignored) { }
            if (alive(p) && Build.VERSION.SDK_INT >= 26) p.destroyForcibly();
        }
        proc = null;
        if (bridge != null) { bridge.close(); bridge = null; }
        releaseWake();
        state = "stopped";
        stopForeground(true);
        stopSelf();
    }

    @Override
    public void onDestroy() {
        stopping = true;
        Process p = proc;
        if (p != null) p.destroy();
        if (bridge != null) bridge.close();
        releaseWake();
        if (thread != null) thread.quitSafely();
        state = "stopped";
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    // A partial wake lock keeps sync + background workers ticking while the
    // screen is off; released whenever the till is not running.
    private void acquireWake() {
        if (wake != null) return;
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        wake = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "LedgerPOS:till");
        wake.setReferenceCounted(false);
        wake.acquire();
    }

    private void releaseWake() {
        if (wake != null && wake.isHeld()) wake.release();
        wake = null;
    }

    static boolean healthy(int port) {
        try {
            HttpURLConnection c = (HttpURLConnection) new URL("http://127.0.0.1:" + port + "/api/v1/health").openConnection();
            c.setConnectTimeout(700);
            c.setReadTimeout(1500);
            int code = c.getResponseCode();
            String ct = c.getContentType();
            c.disconnect();
            return code == 200 && ct != null && ct.contains("json");
        } catch (Exception e) {
            return false;
        }
    }

    private static boolean alive(Process p) {
        try { p.exitValue(); return false; } catch (IllegalThreadStateException e) { return true; }
    }

    private static String exitOf(Process p) {
        try { return String.valueOf(p.exitValue()); } catch (Exception e) { return "?"; }
    }

    private String dnsServers() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            if (Build.VERSION.SDK_INT < 23) return "";
            Network n = cm.getActiveNetwork();
            LinkProperties lp = n == null ? null : cm.getLinkProperties(n);
            if (lp == null) return "";
            List<String> out = new ArrayList<>();
            for (InetAddress a : lp.getDnsServers()) out.add(a.getHostAddress().replaceAll("%.*$", ""));
            return String.join(",", out);
        } catch (Exception e) {
            return "";
        }
    }

    private static void rotateLog(File f) {
        if (f.exists() && f.length() > 2_000_000) {
            File old = new File(f.getPath() + ".1");
            old.delete();
            f.renameTo(old);
        }
    }

    private void pumpLog(Process p) {
        final File f = logFile(this);
        Thread t = new Thread(() -> {
            try (BufferedReader r = new BufferedReader(new InputStreamReader(p.getInputStream(), StandardCharsets.UTF_8));
                 OutputStream out = new FileOutputStream(f, true)) {
                String line;
                while ((line = r.readLine()) != null) {
                    out.write((line + "\n").getBytes(StandardCharsets.UTF_8));
                    out.flush();
                    if (line.contains("listen:") || line.contains("panic") || line.contains("database:")) lastError = line;
                }
            } catch (Exception ignored) { }
        }, "till-log");
        t.setDaemon(true);
        t.start();
    }
}
