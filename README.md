# IL OBD Eleven 3

**Package:** `dev.interstitiumlabs.obd11` · **Pipeline:** Capacitor 7 (Gradle 8.11.1 / AGP 8.7.2, JDK 21)

The third of Interstitium Labs' three sibling OBD apps, built on one shared ELM327 engine lineage (`elm.js` / `pids.js` / `ElmBridgePlugin.java`) alongside [IL OBD-II Scanner](https://github.com/EnmanuelMejia/interstitium-labs-obd) and [IL OBD-III Monitor](https://github.com/EnmanuelMejia/interstitium-labs-obd3). It connects to ELM327 Bluetooth adapters for live vehicle data, readiness monitors, and DTC (diagnostic trouble code) lookup.

This repository is the source of record for the app: the web application (`www/`), the native Android ELM327 bridge plugin (`native/`), and the build staging configuration (`stage/` — Capacitor config, AndroidManifest, package manifest). The full Android Gradle project is assembled from this source on the Interstitium Labs build host.

Bluetooth permission model (fixed 2026-11-04, verified on device): the Capacitor `bluetoothScan` alias is split so BLUETOOTH_SCAN stands alone and fine-location is a separate alias — on Android 12+ the app needs only Nearby devices permission to scan.

## License

MIT — see [LICENSE](LICENSE).
