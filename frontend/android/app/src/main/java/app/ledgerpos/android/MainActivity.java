package app.ledgerpos.android;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(TillPlugin.class);
        super.onCreate(savedInstanceState);
        // Standalone tills: (re)start the till service as early as possible;
        // the SPA's AndroidGate waits for its health check.
        if (TillPrefs.MODE_STANDALONE.equals(TillPrefs.mode(this))) {
            try { TillService.start(this); } catch (Exception ignored) { }
        }
    }
}
