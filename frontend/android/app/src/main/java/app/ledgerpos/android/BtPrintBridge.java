package app.ledgerpos.android;

import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothSocket;
import android.content.Context;
import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.util.UUID;

/**
 * Bluetooth ESC/POS bridge: listens on 127.0.0.1:9101 and forwards each
 * connection's bytes to the paired Bluetooth (SPP) receipt printer. The Go
 * print worker already speaks "tcp://HOST:PORT" raw ESC/POS, so the owner
 * just sets the printer target to tcp://127.0.0.1:9101 — receipts, test
 * prints and drawer kicks need no Go changes and stay in the durable
 * print queue (retries if the printer is off).
 */
final class BtPrintBridge {
    static final int PORT = 9101;
    static final UUID SPP = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");
    private final Context ctx;
    private final String mac;
    private final int port;
    private volatile ServerSocket server;

    BtPrintBridge(Context ctx, String mac, int port) { this.ctx = ctx; this.mac = mac; this.port = port; }

    void start() {
        Thread t = new Thread(this::loop, "bt-print-bridge");
        t.setDaemon(true);
        t.start();
    }

    void close() {
        try { if (server != null) server.close(); } catch (Exception ignored) { }
    }

    private void loop() {
        try (ServerSocket ss = new ServerSocket(port, 4, InetAddress.getByName("127.0.0.1"))) {
            server = ss;
            while (!ss.isClosed()) {
                try (Socket s = ss.accept()) {
                    s.setSoTimeout(5000);
                    ByteArrayOutputStream buf = new ByteArrayOutputStream();
                    InputStream in = s.getInputStream();
                    byte[] b = new byte[4096];
                    int n;
                    try { while ((n = in.read(b)) > 0) buf.write(b, 0, n); } catch (java.net.SocketTimeoutException ignored) { }
                    send(ctx, mac, buf.toByteArray());
                } catch (Exception e) {
                    if (!ss.isClosed()) Log.w(TillService.TAG, "bt print: " + e.getMessage());
                }
            }
        } catch (Exception e) {
            Log.w(TillService.TAG, "bt bridge stopped: " + e.getMessage());
        }
    }

    /** Sends raw ESC/POS bytes to a paired printer (also used by TillPlugin.printBluetooth). */
    @SuppressWarnings("MissingPermission")
    static synchronized void send(Context ctx, String mac, byte[] data) throws Exception {
        if (data.length == 0) return;
        BluetoothAdapter ad = BluetoothAdapter.getDefaultAdapter();
        if (ad == null || !ad.isEnabled()) throw new IllegalStateException("Bluetooth is off");
        BluetoothDevice dev = ad.getRemoteDevice(mac);
        ad.cancelDiscovery();
        BluetoothSocket sock = dev.createRfcommSocketToServiceRecord(SPP);
        try {
            sock.connect();
            OutputStream out = sock.getOutputStream();
            out.write(data);
            out.flush();
            Thread.sleep(Math.min(3000, 200 + data.length / 20)); // let cheap printers drain before close
        } finally {
            try { sock.close(); } catch (Exception ignored) { }
        }
    }
}
