package app.ledgerpos.android;

import android.Manifest;
import android.annotation.SuppressLint;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import android.util.Base64;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;

import java.io.File;
import java.io.FileOutputStream;

/** JS bridge for the phone till: mode, lifecycle, logs, battery, Bluetooth, share. */
@CapacitorPlugin(name = "LedgerTill", permissions = {
        @Permission(alias = "bluetooth", strings = {Manifest.permission.BLUETOOTH_CONNECT}),
        @Permission(alias = "notifications", strings = {Manifest.permission.POST_NOTIFICATIONS})
})
public class TillPlugin extends Plugin {

    private Context ctx() { return getContext(); }

    @PluginMethod
    public void getState(PluginCall call) {
        JSObject o = new JSObject();
        String mode = TillPrefs.mode(ctx());
        o.put("mode", mode);
        o.put("state", TillService.state);
        o.put("error", TillService.lastError);
        o.put("restarts", TillService.restarts);
        int port = TillPrefs.MODE_STANDALONE.equals(mode) ? TillPrefs.port(ctx()) : 0;
        o.put("url", port > 0 ? "http://127.0.0.1:" + port : "");
        o.put("lan", TillPrefs.lan(ctx()));
        o.put("startOnBoot", TillPrefs.startOnBoot(ctx()));
        o.put("btPrinter", TillPrefs.btPrinter(ctx()));
        o.put("bridgeTarget", "tcp://127.0.0.1:" + BtPrintBridge.PORT);
        o.put("abi", Build.SUPPORTED_ABIS[0]);
        o.put("manufacturer", Build.MANUFACTURER);
        o.put("batteryOptimized", batteryOptimized());
        call.resolve(o);
    }

    /** First launch: "standalone" (this phone is the till) or "terminal" (LAN client). */
    @PluginMethod
    public void setMode(PluginCall call) {
        String m = call.getString("mode", "");
        if (!TillPrefs.MODE_STANDALONE.equals(m) && !TillPrefs.MODE_TERMINAL.equals(m)) {
            call.reject("mode must be standalone or terminal");
            return;
        }
        TillPrefs.setMode(ctx(), m);
        if (TillPrefs.MODE_STANDALONE.equals(m)) TillService.start(ctx()); else TillService.stop(ctx());
        getState(call);
    }

    @PluginMethod
    public void start(PluginCall call) {
        TillService.resetBackoff();
        TillService.start(ctx());
        call.resolve();
    }

    @PluginMethod
    public void restart(PluginCall call) {
        TillService.stop(ctx());
        new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(() -> {
            TillService.resetBackoff();
            TillService.start(ctx());
        }, 6000);
        call.resolve();
    }

    @PluginMethod
    public void setOptions(PluginCall call) {
        if (call.hasOption("lan")) TillPrefs.setLan(ctx(), Boolean.TRUE.equals(call.getBoolean("lan")));
        if (call.hasOption("startOnBoot")) TillPrefs.setStartOnBoot(ctx(), Boolean.TRUE.equals(call.getBoolean("startOnBoot")));
        if (call.hasOption("btPrinter")) TillPrefs.setBtPrinter(ctx(), call.getString("btPrinter"));
        getState(call);
    }

    /** Share the till log via the system share sheet (WhatsApp/email to support). */
    @PluginMethod
    public void shareLogs(PluginCall call) {
        File log = TillService.logFile(ctx());
        if (!log.exists()) { call.reject("No log yet"); return; }
        Uri uri = FileProvider.getUriForFile(ctx(), ctx().getPackageName() + ".fileprovider", log);
        Intent send = new Intent(Intent.ACTION_SEND).setType("text/plain")
                .putExtra(Intent.EXTRA_STREAM, uri)
                .putExtra(Intent.EXTRA_SUBJECT, "LedgerPOS till log (" + Build.MANUFACTURER + " " + Build.MODEL + ", Android " + Build.VERSION.RELEASE + ")")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        getActivity().startActivity(Intent.createChooser(send, "Send till logs"));
        call.resolve();
    }

    private boolean batteryOptimized() {
        if (Build.VERSION.SDK_INT < 23) return false;
        PowerManager pm = (PowerManager) ctx().getSystemService(Context.POWER_SERVICE);
        return !pm.isIgnoringBatteryOptimizations(ctx().getPackageName());
    }

    @SuppressLint("BatteryLife")
    @PluginMethod
    public void requestIgnoreBatteryOptimizations(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 23 && batteryOptimized()) {
            try {
                getActivity().startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                        Uri.parse("package:" + ctx().getPackageName())));
            } catch (Exception e) {
                getActivity().startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void openAppSettings(PluginCall call) {
        getActivity().startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.parse("package:" + ctx().getPackageName())));
        call.resolve();
    }

    private boolean needBtPermission() {
        return Build.VERSION.SDK_INT >= 31 && getPermissionState("bluetooth") != com.getcapacitor.PermissionState.GRANTED;
    }

    @SuppressLint("MissingPermission")
    @PluginMethod
    public void listPairedPrinters(PluginCall call) {
        if (needBtPermission()) { requestPermissionForAlias("bluetooth", call, "btPermThenList"); return; }
        BluetoothAdapter ad = BluetoothAdapter.getDefaultAdapter();
        JSArray arr = new JSArray();
        if (ad != null) {
            for (BluetoothDevice d : ad.getBondedDevices()) {
                JSObject o = new JSObject();
                o.put("name", d.getName());
                o.put("address", d.getAddress());
                arr.put(o);
            }
        }
        JSObject r = new JSObject();
        r.put("devices", arr);
        r.put("enabled", ad != null && ad.isEnabled());
        call.resolve(r);
    }

    @com.getcapacitor.annotation.PermissionCallback
    private void btPermThenList(PluginCall call) {
        if (needBtPermission()) { call.reject("Bluetooth permission denied"); return; }
        listPairedPrinters(call);
    }

    /** Direct ESC/POS send (base64) — the print queue normally goes via the bridge. */
    @PluginMethod
    public void printBluetooth(PluginCall call) {
        if (needBtPermission()) { call.reject("Bluetooth permission needed"); return; }
        String mac = call.getString("address", TillPrefs.btPrinter(ctx()));
        String data = call.getString("data", "");
        if (mac == null) { call.reject("No printer chosen"); return; }
        byte[] bytes = Base64.decode(data, Base64.DEFAULT);
        new Thread(() -> {
            try { BtPrintBridge.send(ctx(), mac, bytes); call.resolve(); }
            catch (Exception e) { call.reject(String.valueOf(e.getMessage())); }
        }).start();
    }

    /**
     * Share text and/or a file (base64) via Android intents. With phone set
     * and WhatsApp installed, goes straight to that chat.
     */
    @PluginMethod
    public void share(PluginCall call) {
        try {
            String text = call.getString("text", "");
            String b64 = call.getString("data", null);
            String mime = call.getString("mime", "image/png");
            String name = call.getString("filename", "receipt.png").replaceAll("[^A-Za-z0-9._-]", "_");
            String phone = call.getString("phone", "");
            Intent send = new Intent(Intent.ACTION_SEND);
            if (text != null && !text.isEmpty()) send.putExtra(Intent.EXTRA_TEXT, text);
            if (b64 != null) {
                File dir = new File(ctx().getCacheDir(), "share");
                dir.mkdirs();
                File f = new File(dir, name);
                try (FileOutputStream out = new FileOutputStream(f)) { out.write(Base64.decode(b64, Base64.DEFAULT)); }
                Uri uri = FileProvider.getUriForFile(ctx(), ctx().getPackageName() + ".fileprovider", f);
                send.setType(mime).putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            } else {
                send.setType("text/plain");
            }
            String digits = phone == null ? "" : phone.replaceAll("[^0-9]", "");
            if (!digits.isEmpty()) {
                for (String pkg : new String[]{"com.whatsapp", "com.whatsapp.w4b"}) {
                    try {
                        Intent wa = new Intent(send).setPackage(pkg).putExtra("jid", digits + "@s.whatsapp.net");
                        getActivity().startActivity(wa);
                        JSObject r = new JSObject(); r.put("app", pkg); call.resolve(r);
                        return;
                    } catch (android.content.ActivityNotFoundException ignored) { }
                }
            }
            getActivity().startActivity(Intent.createChooser(send, "Share receipt"));
            JSObject r = new JSObject(); r.put("app", "chooser"); call.resolve(r);
        } catch (Exception e) {
            call.reject(String.valueOf(e.getMessage()));
        }
    }
}
