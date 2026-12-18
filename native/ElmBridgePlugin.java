package dev.interstitiumlabs.obd11;

import android.Manifest;
import android.app.Activity;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattDescriptor;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.bluetooth.BluetoothSocket;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanRecord;
import android.bluetooth.le.ScanResult;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.os.Handler;
import android.os.Looper;

import androidx.activity.result.ActivityResult;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.UUID;

/**
 * ElmBridge — raw byte transport to ELM327 adapters.
 * Bluetooth Classic SPP (RFCOMM, UUID 00001101) covers most ELM327 dongles;
 * BLE covers the newer ones (FFE0/FFF0 transparent-UART style services, with
 * a generic writable+notify characteristic fallback). All ELM327 protocol
 * logic lives in the web layer; this plugin only moves bytes and reports
 * devices and connection state.
 */
@CapacitorPlugin(
    name = "ElmBridge",
    permissions = {
        @Permission(alias = "bluetoothConnect", strings = {Manifest.permission.BLUETOOTH_CONNECT}),
        @Permission(alias = "bluetoothScan", strings = {Manifest.permission.BLUETOOTH_SCAN}),
        @Permission(alias = "fineLocation", strings = {Manifest.permission.ACCESS_FINE_LOCATION}),
        @Permission(alias = "notifications", strings = {Manifest.permission.POST_NOTIFICATIONS}),
        @Permission(alias = "microphone", strings = {Manifest.permission.RECORD_AUDIO}),
        @Permission(alias = "activityRecognition", strings = {Manifest.permission.ACTIVITY_RECOGNITION})
    }
)
public class ElmBridgePlugin extends Plugin {

    private static final UUID SPP_UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");
    private static final UUID CCCD_UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb");

    private BluetoothAdapter adapter;
    private BluetoothSocket sppSocket;
    private OutputStream sppOut;
    private Thread sppReader;
    private volatile boolean sppRunning = false;

    private BluetoothGatt gatt;
    private BluetoothGattCharacteristic bleTx;
    private PluginCall pendingBleConnect;

    private boolean scanning = false;
    private static final String ACTION_DEVICE_FOUND = "android.bluetooth.device.action.FOUND";
    private static final String ACTION_DISCOVERY_FINISHED = "android.bluetooth.adapter.action.DISCOVERY_FINISHED";
    private BroadcastReceiver classicReceiver;
    private ScanCallback bleCallback;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Object writeLock = new Object();

    @Override
    public void load() {
        BluetoothManager bm = (BluetoothManager) getContext().getSystemService(Context.BLUETOOTH_SERVICE);
        if (bm != null) adapter = bm.getAdapter();
    }

    private boolean hasConnectPerm() {
        if (Build.VERSION.SDK_INT < 31) return true;
        return ActivityCompat.checkSelfPermission(getContext(), Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED;
    }

    private String safeName(BluetoothDevice d) {
        try { String n = hasConnectPerm() ? d.getName() : null; return n == null ? "" : n; }
        catch (SecurityException e) { return ""; }
    }

    private String transportOf(BluetoothDevice d) {
        try {
            int t = d.getType();
            if (t == BluetoothDevice.DEVICE_TYPE_LE) return "ble";
            return "spp";
        } catch (Exception e) { return "spp"; }
    }

    @PluginMethod
    public void openAppSettings(PluginCall call) {
        try {
            Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
            i.setData(Uri.parse("package:" + getContext().getPackageName()));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(i);
            call.resolve();
        } catch (Exception e) {
            call.reject("Could not open app settings: " + e.getMessage());
        }
    }

    /**
     * OS-truth permission status, read with checkSelfPermission on the split
     * permission aliases. The web layer must never infer grant state from a
     * bundled alias: on Android 12+ scanning needs BLUETOOTH_CONNECT +
     * BLUETOOTH_SCAN only; Location joins the requirement on Android 11 and
     * below. Permissions that do not exist on the running Android version
     * (POST_NOTIFICATIONS before API 33, ACTIVITY_RECOGNITION before API 29)
     * report as granted, matching how Android treats them.
     */
    @PluginMethod
    public void getPermissionStatus(PluginCall call) {
        Context ctx = getContext();
        int sdk = Build.VERSION.SDK_INT;
        JSObject r = new JSObject();
        r.put("sdkInt", sdk);
        boolean btConnect;
        boolean btScan;
        if (sdk >= 31) {
            btConnect = ContextCompat.checkSelfPermission(ctx, Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED;
            btScan = ContextCompat.checkSelfPermission(ctx, Manifest.permission.BLUETOOTH_SCAN) == PackageManager.PERMISSION_GRANTED;
        } else {
            boolean legacy = ContextCompat.checkSelfPermission(ctx, Manifest.permission.BLUETOOTH) == PackageManager.PERMISSION_GRANTED;
            btConnect = legacy;
            btScan = legacy;
        }
        r.put("bluetoothConnect", btConnect);
        r.put("bluetoothScan", btScan);
        r.put("location", ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED);
        r.put("notifications", sdk < 33 || ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED);
        r.put("microphone", ContextCompat.checkSelfPermission(ctx, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED);
        r.put("activityRecognition", sdk < 29 || ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACTIVITY_RECOGNITION) == PackageManager.PERMISSION_GRANTED);
        call.resolve(r);
    }

    @PluginMethod
    public void isEnabled(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("enabled", adapter != null && adapter.isEnabled());
        call.resolve(ret);
    }

    @PluginMethod
    public void requestEnable(PluginCall call) {
        if (adapter == null) { call.reject("Bluetooth is not available on this device"); return; }
        if (adapter.isEnabled()) { JSObject r = new JSObject(); r.put("enabled", true); call.resolve(r); return; }
        Intent enableIntent = new Intent(BluetoothAdapter.ACTION_REQUEST_ENABLE);
        startActivityForResult(call, enableIntent, "enableCallback");
    }

    @ActivityCallback
    private void enableCallback(PluginCall call, ActivityResult result) {
        if (call == null) return;
        JSObject r = new JSObject();
        r.put("enabled", result.getResultCode() == Activity.RESULT_OK);
        call.resolve(r);
    }

    @PluginMethod
    public void getPairedDevices(PluginCall call) {
        if (adapter == null) { call.reject("Bluetooth is not available on this device"); return; }
        JSArray arr = new JSArray();
        try {
            for (BluetoothDevice d : adapter.getBondedDevices()) {
                JSObject o = new JSObject();
                o.put("name", safeName(d));
                o.put("address", d.getAddress());
                o.put("transport", transportOf(d));
                o.put("paired", true);
                arr.put(o);
            }
        } catch (SecurityException e) {
            call.reject("Bluetooth permission not granted"); return;
        }
        JSObject ret = new JSObject();
        ret.put("devices", arr);
        call.resolve(ret);
    }

    private void emitFound(BluetoothDevice d, String transport) {
        JSObject o = new JSObject();
        o.put("name", safeName(d));
        o.put("address", d.getAddress());
        o.put("transport", transport);
        boolean paired = false;
        try { paired = d.getBondState() == BluetoothDevice.BOND_BONDED; } catch (Exception ignored) {}
        o.put("paired", paired);
        notifyListeners("deviceFound", o);
    }

    @PluginMethod
    public void startScan(PluginCall call) {
        if (adapter == null) { call.reject("Bluetooth is not available"); return; }
        if (scanning) { call.resolve(); return; }
        scanning = true;
        // Classic discovery
        try {
            classicReceiver = new BroadcastReceiver() {
                @Override public void onReceive(Context ctx, Intent intent) {
                    if (ACTION_DEVICE_FOUND.equals(intent.getAction())) {
                        BluetoothDevice d = intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE);
                        if (d != null) emitFound(d, "spp");
                    } else if (ACTION_DISCOVERY_FINISHED.equals(intent.getAction())) {
                        // Classic leg finished; BLE may still be running until stopScan.
                    }
                }
            };
            IntentFilter f = new IntentFilter();
            f.addAction(ACTION_DEVICE_FOUND);
            f.addAction(ACTION_DISCOVERY_FINISHED);
            getContext().registerReceiver(classicReceiver, f);
            if (adapter.isDiscovering()) adapter.cancelDiscovery();
            adapter.startDiscovery();
        } catch (SecurityException e) { /* scan permission missing — BLE leg still attempted */ }
        // BLE scan
        try {
            BluetoothLeScanner scanner = adapter.getBluetoothLeScanner();
            if (scanner != null) {
                bleCallback = new ScanCallback() {
                    @Override public void onScanResult(int callbackType, ScanResult result) {
                        BluetoothDevice d = result.getDevice();
                        if (d != null) emitFound(d, "ble");
                    }
                    @Override public void onScanFailed(int errorCode) { /* surfaced via timeout in UI */ }
                };
                scanner.startScan(bleCallback);
            }
        } catch (SecurityException e) { /* ignore */ }
        call.resolve();
    }

    @PluginMethod
    public void stopScan(PluginCall call) {
        stopScanInternal();
        call.resolve();
    }

    private void stopScanInternal() {
        if (!scanning) return;
        scanning = false;
        try { if (adapter != null && adapter.isDiscovering()) adapter.cancelDiscovery(); } catch (Exception ignored) {}
        try { if (classicReceiver != null) { getContext().unregisterReceiver(classicReceiver); classicReceiver = null; } } catch (Exception ignored) {}
        try {
            BluetoothLeScanner scanner = adapter != null ? adapter.getBluetoothLeScanner() : null;
            if (scanner != null && bleCallback != null) scanner.stopScan(bleCallback);
        } catch (Exception ignored) {}
        bleCallback = null;
    }

    @PluginMethod
    public void connect(PluginCall call) {
        final String address = call.getString("address");
        final String transport = call.getString("transport", "spp");
        if (adapter == null) { call.reject("Bluetooth is not available"); return; }
        if (address == null) { call.reject("address is required"); return; }
        stopScanInternal();
        disconnectInternal();
        final BluetoothDevice device;
        try { device = adapter.getRemoteDevice(address); }
        catch (IllegalArgumentException e) { call.reject("Invalid Bluetooth address"); return; }
        if ("ble".equals(transport)) {
            pendingBleConnect = call;
            mainHandler.post(() -> {
                try {
                    gatt = device.connectGatt(getContext(), false, gattCallback, BluetoothDevice.TRANSPORT_LE);
                } catch (SecurityException e) {
                    pendingBleConnect = null;
                    call.reject("Bluetooth permission not granted");
                }
            });
        } else {
            // SPP connect can block for seconds — run it off the calling thread.
            new Thread(() -> {
                try {
                    BluetoothSocket sock;
                    try {
                        sock = device.createRfcommSocketToServiceRecord(SPP_UUID);
                        sock.connect();
                    } catch (IOException e1) {
                        // Common fallback for clone adapters: raw RFCOMM channel 1.
                        Method m = device.getClass().getMethod("createRfcommSocket", int.class);
                        sock = (BluetoothSocket) m.invoke(device, 1);
                        sock.connect();
                    }
                    sppSocket = sock;
                    sppOut = sock.getOutputStream();
                    startSppReader(sock.getInputStream());
                    JSObject r = new JSObject();
                    r.put("connected", true);
                    call.resolve(r);
                    JSObject ev = new JSObject(); ev.put("state", "connected");
                    notifyListeners("connectionState", ev);
                } catch (Exception e) {
                    call.reject("SPP connect failed: " + e.getMessage());
                }
            }, "elm-spp-connect").start();
        }
    }

    private void startSppReader(final InputStream in) {
        sppRunning = true;
        sppReader = new Thread(() -> {
            byte[] buf = new byte[512];
            try {
                while (sppRunning) {
                    int n = in.read(buf);
                    if (n < 0) break;
                    if (n > 0) emitData(new String(buf, 0, n, StandardCharsets.ISO_8859_1));
                }
            } catch (IOException e) { /* socket closed */ }
            if (sppRunning) {
                sppRunning = false;
                JSObject ev = new JSObject(); ev.put("state", "disconnected");
                notifyListeners("connectionState", ev);
            }
        }, "elm-spp-reader");
        sppReader.start();
    }

    private final BluetoothGattCallback gattCallback = new BluetoothGattCallback() {
        @Override public void onConnectionStateChange(BluetoothGatt g, int status, int newState) {
            if (newState == BluetoothProfile.STATE_CONNECTED) {
                try { g.discoverServices(); } catch (SecurityException ignored) {}
            } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                JSObject ev = new JSObject(); ev.put("state", "disconnected");
                notifyListeners("connectionState", ev);
                if (pendingBleConnect != null) { pendingBleConnect.reject("BLE disconnected"); pendingBleConnect = null; }
            }
        }
        @Override public void onServicesDiscovered(BluetoothGatt g, int status) {
            BluetoothGattCharacteristic chosen = pickElmCharacteristic(g);
            if (chosen == null) {
                if (pendingBleConnect != null) { pendingBleConnect.reject("No ELM327-style BLE characteristic found on this device"); pendingBleConnect = null; }
                try { g.disconnect(); } catch (Exception ignored) {}
                return;
            }
            bleTx = chosen;
            try {
                g.setCharacteristicNotification(chosen, true);
                BluetoothGattDescriptor cccd = chosen.getDescriptor(CCCD_UUID);
                if (cccd != null) {
                    if (Build.VERSION.SDK_INT >= 33) {
                        g.writeDescriptor(cccd, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE);
                    } else {
                        cccd.setValue(BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE);
                        g.writeDescriptor(cccd);
                    }
                }
            } catch (SecurityException ignored) {}
            if (pendingBleConnect != null) {
                JSObject r = new JSObject(); r.put("connected", true);
                pendingBleConnect.resolve(r); pendingBleConnect = null;
            }
            JSObject ev = new JSObject(); ev.put("state", "connected");
            notifyListeners("connectionState", ev);
        }
        @Override public void onCharacteristicChanged(BluetoothGatt g, BluetoothGattCharacteristic c, byte[] value) {
            emitData(new String(value, StandardCharsets.ISO_8859_1));
        }
        @SuppressWarnings("deprecation")
        @Override public void onCharacteristicChanged(BluetoothGatt g, BluetoothGattCharacteristic c) {
            byte[] v = c.getValue();
            if (v != null) emitData(new String(v, StandardCharsets.ISO_8859_1));
        }
    };

    private BluetoothGattCharacteristic pickElmCharacteristic(BluetoothGatt g) {
        // Prefer the well-known ELM327 BLE UART characteristics, then fall
        // back to any characteristic that can both notify and accept writes.
        String[][] preferred = {
            {"0000ffe0-0000-1000-8000-00805f9b34fb", "0000ffe1-0000-1000-8000-00805f9b34fb"},
            {"0000fff0-0000-1000-8000-00805f9b34fb", "0000fff1-0000-1000-8000-00805f9b34fb"},
            {"49535343-fe7d-4ae5-8fa9-9fafd205e455", "49535343-1e4d-4bd9-ba61-23c647249616"},
        };
        List<BluetoothGattService> services = g.getServices();
        for (String[] pair : preferred) {
            BluetoothGattService s = g.getService(UUID.fromString(pair[0]));
            if (s != null) {
                BluetoothGattCharacteristic c = s.getCharacteristic(UUID.fromString(pair[1]));
                if (c != null) return c;
            }
        }
        for (BluetoothGattService s : services) {
            for (BluetoothGattCharacteristic c : s.getCharacteristics()) {
                int p = c.getProperties();
                boolean notify = (p & BluetoothGattCharacteristic.PROPERTY_NOTIFY) != 0;
                boolean write = (p & (BluetoothGattCharacteristic.PROPERTY_WRITE | BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE)) != 0;
                if (notify && write) return c;
            }
        }
        return null;
    }

    private void emitData(String chunk) {
        JSObject o = new JSObject();
        o.put("chunk", chunk);
        notifyListeners("data", o);
    }

    @PluginMethod
    public void write(PluginCall call) {
        String data = call.getString("data");
        if (data == null) { call.reject("data is required"); return; }
        byte[] bytes = data.getBytes(StandardCharsets.US_ASCII);
        synchronized (writeLock) {
            try {
                if (sppOut != null && sppSocket != null && sppSocket.isConnected()) {
                    sppOut.write(bytes);
                    sppOut.flush();
                    call.resolve();
                    return;
                }
                if (gatt != null && bleTx != null) {
                    int props = bleTx.getProperties();
                    int type = (props & BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE) != 0
                        ? BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE
                        : BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT;
                    int offset = 0;
                    while (offset < bytes.length) {
                        int len = Math.min(20, bytes.length - offset);
                        byte[] part = new byte[len];
                        System.arraycopy(bytes, offset, part, 0, len);
                        if (Build.VERSION.SDK_INT >= 33) {
                            int rc = gatt.writeCharacteristic(bleTx, part, type);
                            if (rc != BluetoothStatusCodesSuccess()) { call.reject("BLE write failed"); return; }
                        } else {
                            bleTx.setWriteType(type);
                            bleTx.setValue(part);
                            if (!gatt.writeCharacteristic(bleTx)) { call.reject("BLE write failed"); return; }
                        }
                        offset += len;
                        if (offset < bytes.length) { try { Thread.sleep(15); } catch (InterruptedException ignored) {} }
                    }
                    call.resolve();
                    return;
                }
                call.reject("Not connected");
            } catch (IOException e) {
                call.reject("Write failed: " + e.getMessage());
            } catch (SecurityException e) {
                call.reject("Bluetooth permission not granted");
            }
        }
    }

    private int BluetoothStatusCodesSuccess() { return 0; /* BluetoothStatusCodes.SUCCESS */ }

    private void disconnectInternal() {
        sppRunning = false;
        try { if (sppReader != null) sppReader.interrupt(); } catch (Exception ignored) {}
        try { if (sppOut != null) sppOut.close(); } catch (Exception ignored) {}
        try { if (sppSocket != null) sppSocket.close(); } catch (Exception ignored) {}
        sppOut = null; sppSocket = null; sppReader = null;
        try { if (gatt != null) { gatt.disconnect(); gatt.close(); } } catch (Exception ignored) {}
        gatt = null; bleTx = null;
    }

    @PluginMethod
    public void disconnect(PluginCall call) {
        disconnectInternal();
        JSObject ev = new JSObject(); ev.put("state", "disconnected");
        notifyListeners("connectionState", ev);
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        stopScanInternal();
        disconnectInternal();
        super.handleOnDestroy();
    }
}
