package app.ledgerpos.android;

import android.content.Context;
import android.content.SharedPreferences;

import java.net.InetAddress;
import java.net.ServerSocket;

/** Persistent native settings (mode, port, LAN serving, boot start, BT printer). */
final class TillPrefs {
    static final String MODE_UNSET = "unset", MODE_STANDALONE = "standalone", MODE_TERMINAL = "terminal";
    private TillPrefs() {}

    private static SharedPreferences p(Context c) { return c.getSharedPreferences("till", Context.MODE_PRIVATE); }

    static String mode(Context c) { return p(c).getString("mode", MODE_UNSET); }
    static void setMode(Context c, String m) { p(c).edit().putString("mode", m).apply(); }
    static boolean lan(Context c) { return p(c).getBoolean("lan", false); }
    static void setLan(Context c, boolean v) { p(c).edit().putBoolean("lan", v).apply(); }
    static boolean startOnBoot(Context c) { return p(c).getBoolean("boot", true); }
    static void setStartOnBoot(Context c, boolean v) { p(c).edit().putBoolean("boot", v).apply(); }
    static String btPrinter(Context c) { return p(c).getString("bt", null); }
    static void setBtPrinter(Context c, String mac) { p(c).edit().putString("bt", mac).apply(); }

    /**
     * The port is part of the WebView-visible API origin, so it is chosen
     * once and kept: 8765 unless something else on the phone holds it.
     */
    static synchronized int port(Context c) {
        int saved = p(c).getInt("port", 0);
        if (saved > 0) return saved;
        int chosen = 8765;
        for (int cand = 8765; cand < 8815; cand++) {
            try (ServerSocket s = new ServerSocket(cand, 1, InetAddress.getByName("127.0.0.1"))) {
                chosen = cand;
                break;
            } catch (Exception ignored) { }
        }
        p(c).edit().putInt("port", chosen).apply();
        return chosen;
    }
}
