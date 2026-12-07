package app.ledgerpos.android;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Optional start on boot (on by default for standalone tills). */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context ctx, Intent intent) {
        String a = intent.getAction();
        if (!Intent.ACTION_BOOT_COMPLETED.equals(a) && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(a)) return;
        if (TillPrefs.MODE_STANDALONE.equals(TillPrefs.mode(ctx)) && TillPrefs.startOnBoot(ctx)) {
            try { TillService.start(ctx); } catch (Exception ignored) { }
        }
    }
}
