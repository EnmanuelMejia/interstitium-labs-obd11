'use strict';
/* IL OBD Eleven 3 — controller.
 * Full-system style diagnostics on the standard OBD-II link (SAE J1979)
 * over the shared ELM327 engine: system scan with per-unit attribution via
 * response headers, control-unit catalog with honest reachability, live
 * data, service functions, a raw-command workshop console, and reporting.
 * Everything unlocked, every make, simulation always labelled. Units that
 * only speak manufacturer protocols are listed as unreachable — their data
 * is never fabricated. */
(function () {
  const Cap = window.Capacitor || null;
  const ElmBridge = Cap && Cap.registerPlugin ? Cap.registerPlugin('ElmBridge') : null;
  const SharePlugin = Cap && Cap.registerPlugin ? Cap.registerPlugin('Share') : null;

  const $ = (id) => document.getElementById(id);
  const state = {
    elm: null, connected: false, isSim: false,
    devices: new Map(),
    units: localStorage.getItem('obd11-units') || 'metric',
    liveRunning: false, livePaused: false, liveValues: new Map(),
    lastSince: null, lastCycle: null,
    vin: null, calId: null, cvn: null, ecuName: null, voltage: null,
    scan: null, scanning: false,
  };

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  let toastTimer = null;
  function toast(msg, ms) {
    const t = $('toast'); t.textContent = msg; t.classList.remove('hidden');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), ms || 3000);
  }

  document.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
      tab.classList.add('active');
      $('view-' + tab.dataset.view).classList.add('active');
      // Polling only runs while the Live view is on screen (app3 pattern:
      // the loop is stopped on disconnect and whenever its view is hidden).
      if (tab.dataset.view === 'live') startLive(); else stopLive();
    });
  });

  /* ---------------- connection (same pattern as the sibling apps) ---------------- */
  function setConnUI() {
    const pill = $('conn-pill');
    if (state.connected && state.isSim) { pill.textContent = 'SIMULATION'; pill.className = 'pill pill-sim'; }
    else if (state.connected) { pill.textContent = 'Connected'; pill.className = 'pill pill-on'; }
    else { pill.textContent = 'Disconnected'; pill.className = 'pill pill-off'; }
    $('sim-banner').classList.toggle('hidden', !(state.connected && state.isSim));
    $('btn-disconnect').classList.toggle('hidden', !state.connected);
    $('btn-full-scan').disabled = !state.connected;
    $('btn-live-toggle').disabled = !state.connected;
    $('btn-batt-refresh').disabled = !state.connected;
    $('btn-clear-codes').disabled = !state.connected;
    $('btn-ready-refresh').disabled = !state.connected;
    $('btn-vehicle-info').disabled = !state.connected;
    $('btn-ws-send').disabled = !state.connected;
    if (!state.connected) $('live-state').textContent = 'Connect an adapter (or start the demo) to stream live data.';
  }
  function protoStatus(msg, isErr) {
    const el = $('proto-status'); el.textContent = msg || ''; el.classList.toggle('err', !!isErr);
  }
  function renderDevices() {
    const list = $('device-list');
    const devs = Array.from(state.devices.values());
    if (!devs.length) {
      list.innerHTML = '<div class="empty">No devices yet. Pair your ELM327 adapter in Android Bluetooth settings first, then scan.</div>';
      return;
    }
    list.innerHTML = '';
    devs.forEach(d => {
      const isElm = /obd|elm|v-?link|vgate|torque|scan|viecar|konnwei|bafx|lelink/i.test(d.name || '');
      const btn = document.createElement('button');
      btn.className = 'device';
      btn.innerHTML = '<span><span class="d-name">' + esc(d.name || 'Unknown device') + '</span><br>' +
        '<span class="d-meta">' + esc(d.address) + ' · ' + esc((d.transport || 'spp').toUpperCase()) +
        (d.paired ? ' · paired' : ' · found') + '</span></span>' +
        '<span class="d-tag' + (isElm ? ' elm' : '') + '">' + (isElm ? 'ELM327?' : 'Bluetooth') + '</span>';
      btn.addEventListener('click', () => connectToDevice(d));
      list.appendChild(btn);
    });
  }
  async function refreshBtState() {
    if (!ElmBridge) { $('bt-state').textContent = 'Native Bluetooth bridge unavailable in this context — demo mode still works.'; return; }
    try {
      const r = await ElmBridge.isEnabled();
      $('bt-state').textContent = r.enabled ? 'Bluetooth is ON' : 'Bluetooth is OFF — turn it on, then Refresh';
    } catch (e) { $('bt-state').textContent = 'Bluetooth state unknown'; }
  }
  function confirmModal(title, body, okLabel) {
    return new Promise((resolve) => {
      $('modal-title').textContent = title;
      $('modal-body').textContent = body;
      $('modal-ok').textContent = okLabel || 'Confirm';
      $('modal').classList.remove('hidden');
      const done = (v) => { $('modal').classList.add('hidden'); $('modal-ok').onclick = null; $('modal-cancel').onclick = null; resolve(v); };
      $('modal-ok').onclick = () => done(true);
      $('modal-cancel').onclick = () => done(false);
    });
  }

  /* ---------- permissions: OS-truth checker + Permissions screen ----------
   * Grant state is read from the OS via the plugin's getPermissionStatus()
   * (native checkSelfPermission on the split aliases) — never from a bundled
   * alias that cannot be satisfied. Scanning requires ONLY Nearby devices on
   * Android 12+; Location is additionally required on Android 11 and below.
   * If Android reports the needed permission granted, the scan starts — the
   * app never toasts "permission needed" against a granted state. */
  const PERM_DEFS = [
    { key: 'bluetoothConnect', alias: 'bluetoothConnect', label: 'Nearby devices \u00b7 connect', hint: 'Connect to your ELM327 / OBD adapter.' },
    { key: 'bluetoothScan', alias: 'bluetoothScan', label: 'Nearby devices \u00b7 scan', hint: 'Discover Bluetooth adapters near you.' },
    { key: 'location', alias: 'fineLocation', label: 'Location', hint: 'Android ties location to Bluetooth scans on Android 11 and below; declared uncapped for parity on modern Android.' },
    { key: 'notifications', alias: 'notifications', label: 'Notifications', hint: 'Lets the app post notifications.' },
    { key: 'microphone', alias: 'microphone', label: 'Microphone', hint: 'Optional \u2014 declared for parity with the reference app.' },
    { key: 'activityRecognition', alias: 'activityRecognition', label: 'Physical activity', hint: 'Optional \u2014 declared for parity with the reference app.' }
  ];

  async function permStatus() {
    try { return await ElmBridge.getPermissionStatus(); } catch (e) { return null; }
  }

  async function btPermsGranted() {
    const s = await permStatus();
    if (s) {
      if (!s.bluetoothConnect || !s.bluetoothScan) return false;
      if (s.sdkInt < 31 && !s.location) return false;
      return true;
    }
    // Fallback if the native status call is unavailable: Capacitor alias states.
    try {
      const p = await ElmBridge.checkPermissions();
      return p.bluetoothConnect === 'granted' && p.bluetoothScan === 'granted';
    } catch (e) { return false; }
  }

  async function ensurePermissions() {
    if (!ElmBridge) return false;
    try {
      if (await btPermsGranted()) return true;
      const s = await permStatus();
      const aliases = ['bluetoothConnect', 'bluetoothScan'];
      if (s && s.sdkInt < 31) aliases.push('fineLocation');
      try { await ElmBridge.requestPermissions({ permissions: aliases }); } catch (e) {}
      if (await btPermsGranted()) return true;
      // Denied (or permanently denied): give the owner a working route out
      // instead of a dead-end toast \u2014 Android app settings, where the
      // "Nearby devices" permission can be switched on directly.
      const go = await confirmModal('Bluetooth permission is off',
        'Android has this app\'s Bluetooth ("Nearby devices") permission turned off, so it cannot see your adapter. Open Settings and allow it under Permissions \u2192 Nearby devices, then come back and scan again.',
        'Open Settings');
      if (go) { try { await ElmBridge.openAppSettings(); } catch (e) {} }
      return false;
    } catch (e) { return false; }
  }

  async function renderPermissions() {
    const list = $('perm-list');
    if (!list) return;
    if (!ElmBridge) { list.innerHTML = '<div class="empty">Native bridge unavailable in this context.</div>'; return; }
    const s = await permStatus();
    if (!s) { list.innerHTML = '<div class="empty">Could not read permission state from Android.</div>'; return; }
    list.innerHTML = '';
    PERM_DEFS.forEach(d => {
      const granted = !!s[d.key];
      const row = document.createElement('div');
      row.className = 'device';
      const left = document.createElement('span');
      left.innerHTML = '<span class="d-name">' + esc(d.label) + '</span><br><span class="d-meta">' + esc(d.hint) + '</span>';
      row.appendChild(left);
      if (granted) {
        const tag = document.createElement('span');
        tag.className = 'd-tag elm';
        tag.textContent = 'Allowed';
        row.appendChild(tag);
      } else {
        const btn = document.createElement('button');
        btn.className = 'btn btn-primary btn-sm';
        btn.textContent = 'Enable';
        btn.addEventListener('click', () => enablePermission(d));
        row.appendChild(btn);
      }
      list.appendChild(row);
    });
  }

  async function enablePermission(def) {
    try { await ElmBridge.requestPermissions({ permissions: [def.alias] }); } catch (e) {}
    const s = await permStatus();
    if (s && !s[def.key]) {
      const go = await confirmModal('Permission still off',
        '"' + def.label + '" is still off. Android may require switching it on in Settings \u2192 Apps \u2192 this app \u2192 Permissions.',
        'Open Settings');
      if (go) { try { await ElmBridge.openAppSettings(); } catch (e) {} }
    }
    renderPermissions();
  }

  const permTabBtn = document.querySelector('.tab[data-view="perms"]');
  if (permTabBtn) permTabBtn.addEventListener('click', () => { renderPermissions(); });
  const permRefreshBtn = $('btn-perm-refresh');
  if (permRefreshBtn) permRefreshBtn.addEventListener('click', () => { renderPermissions(); });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      const v = $('view-perms');
      if (v && v.classList.contains('active')) renderPermissions();
    }
  });
  async function loadPaired() {
    if (!ElmBridge) return;
    if (!(await ensurePermissions())) { toast('Bluetooth permission is needed to list adapters'); return; }
    try {
      const r = await ElmBridge.getPairedDevices();
      (r.devices || []).forEach(d => state.devices.set(d.address, Object.assign({}, d, { paired: true })));
      renderDevices();
    } catch (e) { toast('Could not list paired devices: ' + (e.message || e)); }
  }
  let scanListener = null;
  async function scanAdapters() {
    if (!ElmBridge) { toast('Bluetooth bridge unavailable here — try the demo'); return; }
    if (!(await ensurePermissions())) { toast('Bluetooth permission is needed to scan'); return; }
    await loadPaired();
    try {
      if (scanListener) { try { await scanListener.remove(); } catch (e) {} }
      scanListener = await ElmBridge.addListener('deviceFound', (d) => {
        const prev = state.devices.get(d.address) || {};
        state.devices.set(d.address, Object.assign({}, prev, d));
        renderDevices();
      });
      await ElmBridge.startScan();
      toast('Scanning for 12 s… tap your adapter when it appears');
      setTimeout(async () => { try { await ElmBridge.stopScan(); } catch (e) {} }, 12000);
    } catch (e) { toast('Scan failed: ' + (e.message || e)); }
  }

  async function connectWith(transport, label) {
    protoStatus('Connecting to ' + label + ' …');
    const elm = new window.Elm327(transport);
    const info = await elm.init();
    state.elm = elm; state.connected = true;
    protoStatus('Connected · ' + info.adapterVersion + ' · ' + (info.protocolName || '') + (state.isSim ? ' · SIMULATION' : ''));
    setConnUI();
    try { state.vin = await elm.readVin(); } catch (e) { state.vin = null; }
    if (state.vin) $('vi-vin').textContent = state.vin;
    refreshReadiness().catch(() => {});
    refreshBattery().catch(() => {});
    readVehicleInfo().catch(() => {});
    startLive();
    buildReport();
  }

  async function connectToDevice(d) {
    if (state.connected) await disconnect();
    try {
      state.isSim = false;
      await connectWith(new window.NativeTransport(ElmBridge, d), d.name || d.address);
      localStorage.setItem('obd11-last-adapter', JSON.stringify({ name: d.name, address: d.address, transport: d.transport || 'spp' }));
      toast('Connected');
    } catch (e) {
      protoStatus('Connection failed: ' + (e.message || e) + (e.code ? ' [' + e.code + ']' : ''), true);
      state.elm = null; state.connected = false; setConnUI();
    }
    updateReconnectCard();
  }

  async function startDemo() {
    if (state.connected) await disconnect();
    try {
      state.isSim = true;
      await connectWith(new window.Sim11Transport(), 'SIMULATED adapter');
      protoStatus('SIMULATION running — the demo vehicle sets a misfire code at ~40 s. Run a full system scan to watch two control units answer.');
      toast('SIMULATION demo — connected');
    } catch (e) {
      protoStatus('Demo failed: ' + (e.message || e), true);
      state.connected = false; state.isSim = false; setConnUI();
    }
  }

  async function disconnect() {
    stopLive();
    if (state.elm) { try { await state.elm.disconnect(); } catch (e) {} }
    state.elm = null; state.connected = false; state.isSim = false;
    protoStatus('Disconnected');
    setConnUI();
    updateReconnectCard();
  }

  function updateReconnectCard() {
    let last = null;
    try { last = JSON.parse(localStorage.getItem('obd11-last-adapter') || 'null'); } catch (e) {}
    if (last && !state.connected) {
      $('last-adapter').classList.remove('hidden');
      $('last-adapter-text').textContent = 'Last adapter: ' + (last.name || last.address);
      $('btn-reconnect').onclick = () => connectToDevice(last);
    } else $('last-adapter').classList.add('hidden');
  }

  /* ---------------- helpers ---------------- */
  function ecuLabel(id) {
    if (id === '7E8') return 'Engine (ECM)';
    if (id === '7E9') return 'Transmission (TCM)';
    return 'Control unit ' + id;
  }
  function codeCards(codes, kind) {
    if (!codes.length) return '';
    return codes.map(c =>
      '<div class="code-card' + (kind === 'pending' ? ' pending' : '') + '"><span class="c-code">' + esc(c) + '</span>' +
      '<span class="c-kind">' + esc(kind) + '</span><div class="c-desc">' + esc(window.obdDtcDescription(c)) + '</div></div>'
    ).join('');
  }
  let confirmCb = null;
  function showConfirm(title, body, cb) {
    $('modal-title').textContent = title;
    $('modal-body').textContent = body;
    confirmCb = cb;
    $('modal').classList.remove('hidden');
  }

  /* ---------------- full system scan ---------------- */
  function scanLog(title, detail) {
    const log = $('scan-log');
    if (log.querySelector('.empty')) log.innerHTML = '';
    const entry = document.createElement('div');
    entry.className = 'log-entry';
    entry.innerHTML = '<div class="l-ts">' + esc(new Date().toLocaleTimeString()) + (state.isSim ? ' · SIMULATION' : '') + '</div>' +
      '<div class="l-title">' + esc(title) + '</div>' +
      (detail ? '<div class="l-detail">' + esc(detail) + '</div>' : '');
    log.prepend(entry);
  }

  /* Parse a Mode 0A answer (want-mode 4A) the same way readDtcs parses
   * 03/07: hex lines, find the mode echo, decode byte pairs. */
  function parseCodesFromText(text, wantMode) {
    const codes = []; const seen = new Set();
    for (const line of window.Elm327.hexLines(text)) {
      const idx = line.indexOf(wantMode);
      if (idx < 0) continue;
      const bytes = window.Elm327.bytesFromHex(line.slice(idx + 2));
      for (let i = 0; i + 1 < bytes.length; i += 2) {
        const code = window.obdDecodeDtc(bytes[i], bytes[i + 1]);
        if (code && !seen.has(code)) { seen.add(code); codes.push(code); }
      }
    }
    return codes;
  }

  /* Deep-scan parser: headers are ON, so each line begins with the
   * responder CAN id (possibly followed by a byte count, then the mode
   * echo). Group decoded DTCs by responder id. A line with no recognisable
   * header is attributed to the engine (7E8), the default responder. */
  function parseDeep(text, wantMode) {
    const byEcu = new Map();
    for (const rawLine of String(text).split('\n')) {
      const hex = rawLine.replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
      if (hex.length < 4) continue;
      const idx = hex.indexOf(wantMode);
      if (idx < 0) continue;
      let ecu = '7E8';
      if (idx >= 3 && idx <= 6) ecu = hex.slice(0, 3);
      if (!byEcu.has(ecu)) byEcu.set(ecu, []);
      const arr = byEcu.get(ecu);
      const bytes = window.Elm327.bytesFromHex(hex.slice(idx + 2));
      for (let i = 0; i + 1 < bytes.length; i += 2) {
        const code = window.obdDecodeDtc(bytes[i], bytes[i + 1]);
        if (code && !arr.includes(code)) arr.push(code);
      }
    }
    return byEcu;
  }

  function mergeDeep(target, byEcu, kind) {
    byEcu.forEach((codes, ecu) => {
      if (!target.has(ecu)) target.set(ecu, { id: ecu, stored: [], pending: [], permanent: [] });
      const u = target.get(ecu);
      codes.forEach(c => { if (!u[kind].includes(c)) u[kind].push(c); });
    });
  }

  async function fullScan() {
    if (!state.elm || state.scanning) return;
    state.scanning = true;
    $('btn-full-scan').disabled = true;
    const scan = {
      at: new Date().toISOString(), sim: state.isSim,
      stored: [], pending: [], permanent: [], freeze: null,
      vin: null, voltage: null, units: new Map(),
    };
    state.scan = scan;
    scanLog('Full system scan started', state.isSim ? 'SIMULATION link' : 'Live vehicle link');

    // Phase (a) — standard scan over the engine API.
    try { scan.stored = await state.elm.readDtcs('03'); scanLog('Stored faults (Mode 03)', scan.stored.length ? scan.stored.join(', ') : 'None reported'); }
    catch (e) { scanLog('Stored faults (Mode 03) — step skipped', 'Vehicle did not answer: ' + (e.code || e.message || e)); }
    try { scan.pending = await state.elm.readDtcs('07'); scanLog('Pending faults (Mode 07)', scan.pending.length ? scan.pending.join(', ') : 'None reported'); }
    catch (e) { scanLog('Pending faults (Mode 07) — step skipped', 'Vehicle did not answer: ' + (e.code || e.message || e)); }
    try {
      const text = await state.elm.command('0A');
      scan.permanent = parseCodesFromText(text, '4A');
      scanLog('Permanent faults (Mode 0A)', scan.permanent.length ? scan.permanent.join(', ') : 'None reported');
    } catch (e) {
      if (e && e.code === 'NO_DATA') scanLog('Permanent faults (Mode 0A)', 'None reported');
      else scanLog('Permanent faults (Mode 0A) — step skipped', 'Vehicle did not answer: ' + ((e && (e.code || e.message)) || e));
    }
    try { scan.freeze = await state.elm.freezeFrame(); scanLog('Freeze frame (Mode 02)', scan.freeze ? 'Captured — trigger ' + scan.freeze.trigger : 'No freeze frame stored'); }
    catch (e) { scanLog('Freeze frame (Mode 02) — step skipped', (e.code || e.message || String(e))); }
    try {
      const b1 = await state.elm._requestBytes('01', 0x01);
      state.lastSince = window.obdDecodeReadiness(b1);
      try { const b2 = await state.elm._requestBytes('01', 0x41); state.lastCycle = window.obdDecodeReadiness(b2); } catch (e) {}
      renderReadiness();
      scanLog('Readiness (PID $01)', state.lastSince ? ('MIL ' + (state.lastSince.mil ? 'ON' : 'off') + ' · ' + state.lastSince.dtcCount + ' confirmed code(s)') : 'Not decoded');
    } catch (e) { scanLog('Readiness — step skipped', (e.code || e.message || String(e))); }
    try { scan.vin = await state.elm.readVin(); state.vin = scan.vin || state.vin; if (state.vin) $('vi-vin').textContent = state.vin; scanLog('VIN (Mode 09)', scan.vin || 'Not reported'); }
    catch (e) { scanLog('VIN — step skipped', (e.code || e.message || String(e))); }
    try { scan.voltage = await state.elm.readVoltage(); state.voltage = scan.voltage; scanLog('Battery voltage (ATRV)', scan.voltage != null ? scan.voltage.toFixed(1) + ' V' : 'Not reported'); }
    catch (e) { scanLog('Battery voltage — step skipped', (e.code || e.message || String(e))); }

    // Phase (b) — deep scan with headers on, per responding control unit.
    scanLog('Deep scan', 'Turning response headers on (ATH1) to attribute faults per control unit…');
    try {
      await state.elm.command('ATH1', 2000);
      try {
        const t3 = await state.elm.command('03', 5000);
        mergeDeep(scan.units, parseDeep(t3, '43'), 'stored');
      } catch (e) { scanLog('Deep scan stored (03) — step skipped', (e.code || e.message || String(e))); }
      try {
        const t7 = await state.elm.command('07', 5000);
        mergeDeep(scan.units, parseDeep(t7, '47'), 'pending');
      } catch (e) { scanLog('Deep scan pending (07) — step skipped', (e.code || e.message || String(e))); }
    } catch (e) {
      scanLog('Deep scan unavailable', 'Adapter did not accept ATH1: ' + (e.code || e.message || String(e)) + '. Standard-scan results above still stand.');
    } finally {
      try { await state.elm.command('ATH0', 2000); } catch (e) { /* restore attempt is best-effort */ }
    }
    // Permanent codes carry no per-unit header on this link; they are an
    // engine-side function, so they ride with the ECM entry.
    if (scan.permanent.length) {
      if (!scan.units.has('7E8')) scan.units.set('7E8', { id: '7E8', stored: [], pending: [], permanent: [] });
      scan.permanent.forEach(c => { if (!scan.units.get('7E8').permanent.includes(c)) scan.units.get('7E8').permanent.push(c); });
    }
    // Fallback: headers gave nothing — present the standard results as one
    // responding-units entry rather than an empty list.
    if (!scan.units.size && (scan.stored.length || scan.pending.length)) {
      scan.units.set('7E8', { id: '7E8', stored: scan.stored.slice(), pending: scan.pending.slice(), permanent: scan.permanent.slice() });
    }
    const unitCount = scan.units.size;
    const faultCount = scan.stored.length + scan.pending.length + scan.permanent.length;
    scanLog('Full system scan complete', unitCount + ' control unit(s) answered · ' + faultCount + ' fault entr(ies) across stored/pending/permanent');
    $('scan-summary').textContent =
      'Last scan ' + new Date(scan.at).toLocaleTimeString() + (scan.sim ? ' · SIMULATION' : '') + ': ' +
      unitCount + ' control unit(s) answered. Stored: ' + scan.stored.length + ' · Pending: ' + scan.pending.length +
      ' · Permanent: ' + scan.permanent.length + (scan.freeze ? ' · Freeze frame captured (' + scan.freeze.trigger + ')' : ' · No freeze frame') +
      (scan.vin ? ' · VIN ' + scan.vin : '') + (scan.voltage != null ? ' · ' + scan.voltage.toFixed(1) + ' V' : '');
    $('btn-scan-clear-all').classList.toggle('hidden', !(scan.stored.length || scan.pending.length));
    renderUnitList();
    renderUnitsCatalog();
    buildReport();
    state.scanning = false;
    $('btn-full-scan').disabled = !state.connected;
  }

  function renderUnitList() {
    const el = $('unit-list');
    const scan = state.scan;
    if (!scan || !scan.units.size) {
      el.innerHTML = '<div class="empty">No control units answered the last scan. On a real vehicle, check the ignition is ON and the adapter is seated.</div>';
      return;
    }
    el.innerHTML = '';
    scan.units.forEach(u => {
      const total = u.stored.length + u.pending.length + u.permanent.length;
      const card = document.createElement('div');
      card.className = 'unit-card' + (total ? ' fault' : '');
      let html = '<div class="u-head"><span class="u-name">' + esc(ecuLabel(u.id)) + '</span>' +
        '<span class="u-status ' + (total ? 'fault' : 'ok') + '">' + (total ? total + ' fault(s)' : 'OK') + '</span></div>' +
        '<div class="u-id">Responder ' + esc(u.id) + (scan.sim ? ' · SIMULATION' : '') + '</div>';
      html += codeCards(u.stored, 'stored');
      html += codeCards(u.pending, 'pending');
      html += codeCards(u.permanent, 'permanent');
      if (!total) html += '<div class="u-note">This unit answered the scan and reported no faults.</div>';
      card.innerHTML = html;
      if (u.stored.length || u.pending.length) {
        const btn = document.createElement('button');
        btn.className = 'btn btn-danger btn-sm u-clear';
        btn.textContent = 'Clear codes (Mode 04 — clears ALL units at once)';
        btn.addEventListener('click', () => confirmClearCodes());
        card.appendChild(btn);
      }
      el.appendChild(card);
    });
  }

  /* ---------------- control-unit catalog ---------------- */
  const CATALOG = [
    { id: '7E8', name: 'Engine (ECM)', reachable: true, note: 'Answers generic OBD-II requests on this link — faults, live data, readiness and freeze frame.' },
    { id: '7E9', name: 'Transmission (TCM)', reachable: true, note: 'Answers generic OBD-II requests on this link where the vehicle routes them; the deep scan attributes its faults separately.' },
    { id: null, name: 'ABS / ESP (braking & stability)', reachable: false, note: 'Holds wheel-speed, brake and stability faults that generic requests cannot read.' },
    { id: null, name: 'Airbag / SRS', reachable: false, note: 'Holds restraint-system faults and crash data behind the manufacturer protocol.' },
    { id: null, name: 'Body control (BCM)', reachable: false, note: 'Lighting, locks, windows and comfort faults are manufacturer-protocol only.' },
    { id: null, name: 'Instrument cluster', reachable: false, note: 'Cluster coding and display faults are not exposed over generic OBD-II.' },
    { id: null, name: 'Electric power steering', reachable: false, note: 'Steering faults and angle-sensor procedures need the manufacturer protocol.' },
    { id: null, name: 'Parking assistance', reachable: false, note: 'Sensor and camera faults on these units are manufacturer-protocol only.' },
  ];
  function renderUnitsCatalog() {
    const el = $('units-catalog');
    const scan = state.scan;
    let html = '';
    // Extra units the deep scan discovered beyond the known pair.
    if (scan) {
      scan.units.forEach(u => {
        if (u.id === '7E8' || u.id === '7E9') return;
        const total = u.stored.length + u.pending.length + u.permanent.length;
        html += '<div class="unit-card' + (total ? ' fault' : '') + '"><div class="u-head"><span class="u-name">' + esc(ecuLabel(u.id)) + '</span>' +
          '<span class="u-status ' + (total ? 'fault' : 'ok') + '">' + (total ? total + ' fault(s)' : 'OK') + '</span></div>' +
          '<div class="u-id">Responder ' + esc(u.id) + ' · discovered by deep scan' + (scan.sim ? ' · SIMULATION' : '') + '</div>' +
          '<div class="u-note">This unit answered generic requests during the deep scan.</div></div>';
      });
    }
    CATALOG.forEach(c => {
      let badge = '', cls = 'unit-card';
      if (c.reachable) {
        const u = scan && c.id ? scan.units.get(c.id) : null;
        if (u) {
          const total = u.stored.length + u.pending.length + u.permanent.length;
          badge = '<span class="u-status ' + (total ? 'fault' : 'ok') + '">' + (total ? total + ' fault(s) — live' : 'OK — live') + '</span>';
          if (total) cls += ' fault';
        } else {
          badge = '<span class="u-status">Reachable on this link</span>';
        }
      } else {
        cls += ' unreachable';
        badge = '<span class="u-status">Manufacturer protocol only</span>';
      }
      html += '<div class="' + cls + '"><div class="u-head"><span class="u-name">' + esc(c.name) + '</span>' + badge + '</div>' +
        (c.id ? '<div class="u-id">Responder ' + esc(c.id) + '</div>' : '') +
        '<div class="u-note">' + esc(c.reachable ? c.note : ('Manufacturer protocol only — not reachable over a generic ELM327 link. ' + c.note)) + '</div></div>';
    });
    el.innerHTML = html;
  }

  /* ---------------- live data ---------------- */
  function fmtVal(r) {
    const conv = window.obdConvert(r.def, r.value, state.units);
    const unit = state.units === 'imperial' ? r.def.unit.imperial : r.def.unit.metric;
    return { text: conv.toFixed(r.def.fmt != null ? r.def.fmt : 1), unit };
  }
  function renderLive() {
    const grid = $('live-grid');
    const supported = window.OBD_PIDS.filter(p => state.elm && state.elm.supported.has(p.pid));
    if (!supported.length) { grid.innerHTML = '<div class="empty">No supported PIDs reported by this vehicle.</div>'; return; }
    grid.innerHTML = supported.map(p => {
      const r = state.liveValues.get(p.pid);
      if (!r) return '<div class="pid-row"><span>' + esc(p.name) + '</span><b>—</b></div>';
      const f = fmtVal(r);
      return '<div class="pid-row"><span>' + esc(p.name) + '</span><b>' + esc(f.text) + ' ' + esc(f.unit) + '</b></div>';
    }).join('');
    const rpm = state.liveValues.get(0x0C);
    if (rpm) { const f = fmtVal(rpm); $('hero-rpm-value').textContent = f.text; $('hero-rpm-unit').textContent = f.unit; }
    const spd = state.liveValues.get(0x0D);
    if (spd) { const f = fmtVal(spd); $('hero-speed-value').textContent = f.text; $('hero-speed-unit').textContent = f.unit; }
    $('units-label').textContent = state.units;
  }
  async function pollOnce() {
    const supported = window.OBD_PIDS.filter(p => state.elm.supported.has(p.pid));
    for (const p of supported) {
      if (!state.liveRunning || state.livePaused) return;
      try {
        const r = await state.elm.readPid(p.pid);
        if (r) state.liveValues.set(p.pid, r);
      } catch (e) { /* a PID that stops answering keeps its last value */ }
    }
    renderLive();
  }
  async function liveLoop() {
    while (state.liveRunning && state.connected) {
      if (!state.livePaused) {
        $('live-state').textContent = 'Streaming live data' + (state.isSim ? ' · SIMULATION' : '') + ' · ' + new Date().toLocaleTimeString();
        await pollOnce();
      }
      await new Promise(r => setTimeout(r, 600));
    }
  }
  function startLive() {
    if (state.liveRunning || !state.connected) return;
    state.liveRunning = true; state.livePaused = false;
    $('btn-live-toggle').textContent = 'Pause';
    liveLoop();
  }
  function stopLive() { state.liveRunning = false; state.livePaused = false; }

  /* ---------------- service: battery, clear, readiness, vehicle info ---------------- */
  async function refreshBattery() {
    if (!state.elm) return;
    let atrv = null, pidV = null;
    try { atrv = await state.elm.readVoltage(); } catch (e) {}
    try { const r = await state.elm.readPid(0x42); if (r) pidV = r.value; } catch (e) {}
    state.voltage = pidV != null ? pidV : atrv;
    if (pidV != null) $('batt-voltage').textContent = pidV.toFixed(2) + ' V';
    else if (atrv != null) $('batt-voltage').textContent = atrv.toFixed(1) + ' V';
    else $('batt-voltage').textContent = '—';
    $('batt-note').textContent =
      'Adapter voltage (ATRV): ' + (atrv != null ? atrv.toFixed(1) + ' V' : 'not reported') +
      ' · Control-module voltage (PID 0x42): ' + (pidV != null ? pidV.toFixed(2) + ' V' : 'not reported by this vehicle') +
      (state.isSim ? ' · SIMULATION' : '');
    buildReport();
  }

  function confirmClearCodes() {
    if (!state.elm) return;
    showConfirm('Clear all fault codes?',
      'Mode 04 clears stored and pending fault codes and the freeze frame on ALL responding control units at once — there is no per-unit clear on this link. It also resets every readiness monitor to Incomplete, so the vehicle will read as "not ready" at an inspection until a full drive cycle completes. Permanent codes (Mode 0A) are not removed by clearing; they clear themselves once the fault is repaired and verified. Continue?',
      async () => {
        try {
          await state.elm.clearDtcs();
          $('clear-result').textContent = 'Clear sent (Mode 04). Stored/pending codes are cleared system-wide; readiness is reset. Re-run the full system scan to confirm the new state.';
          toast('Fault codes cleared — system-wide');
          if (state.scan) {
            state.scan.stored = []; state.scan.pending = [];
            state.scan.units.forEach(u => { u.stored = []; u.pending = []; });
            $('btn-scan-clear-all').classList.add('hidden');
            renderUnitList(); renderUnitsCatalog();
          }
          refreshReadiness().catch(() => {});
          buildReport();
        } catch (e) {
          $('clear-result').textContent = 'Clear failed: ' + (e.message || e);
          toast('Clear failed: ' + (e.message || e));
        }
      });
  }

  function monitorRows(decoded) {
    if (!decoded) return '<div class="empty">No data yet.</div>';
    return decoded.monitors.map(m => {
      const stateTxt = !m.supported ? 'Not supported' : (m.complete ? 'Complete' : 'Incomplete');
      const cls = !m.supported ? 'dim' : (m.complete ? 'ok' : 'warn');
      return '<div class="pid-row"><span>' + esc(m.name) + (m.continuous ? ' · continuous' : '') +
        '</span><b class="' + cls + '">' + stateTxt + '</b></div>';
    }).join('');
  }
  function renderReadiness() {
    const since = state.lastSince, cycle = state.lastCycle;
    $('monitors-since').innerHTML = monitorRows(since);
    $('monitors-cycle').innerHTML = monitorRows(cycle);
    if (since) {
      const codes = state.scan ? state.scan.stored : [];
      const v = window.obdVerdict(since, codes);
      $('verdict-text').textContent = v.headline;
      $('verdict-box').dataset.status = v.status;
      $('score').textContent = v.score + ' / 100';
      $('score-note').textContent = v.incomplete.length
        ? 'Unset monitors: ' + v.incomplete.map(m => m.name).join(', ') + '. Informational only — the station computer decides.'
        : 'All supported monitors have run. Informational only — the station computer decides.';
    }
  }
  async function refreshReadiness() {
    if (!state.elm) return;
    try {
      const b1 = await state.elm._requestBytes('01', 0x01);
      state.lastSince = window.obdDecodeReadiness(b1);
      try {
        const b2 = await state.elm._requestBytes('01', 0x41);
        state.lastCycle = window.obdDecodeReadiness(b2);
      } catch (e) {}
      renderReadiness();
      buildReport();
    } catch (e) { toast('Readiness read failed: ' + (e.message || e)); }
  }

  /* Mode 09 helper: collect the data bytes after the "49 <pid>" prefix
   * across all response lines, dropping the per-line item-count byte. */
  async function mode09Bytes(pidHex) {
    const text = await state.elm.command('09' + pidHex, 6000);
    const prefix = '49' + pidHex.toUpperCase();
    let bytes = [];
    for (const line of window.Elm327.hexLines(text)) {
      const idx = line.indexOf(prefix);
      if (idx < 0) continue;
      const rest = window.Elm327.bytesFromHex(line.slice(idx + prefix.length));
      if (rest.length) bytes = bytes.concat(rest.slice(1));
    }
    if (!bytes.length) throw new window.ElmError('NO_DATA', 'No usable Mode 09 response');
    return bytes;
  }
  function asciiOf(bytes) {
    return bytes.filter(b => b >= 0x20 && b <= 0x7E).map(b => String.fromCharCode(b)).join('').trim();
  }
  async function readVehicleInfo() {
    if (!state.elm) return;
    try { state.vin = await state.elm.readVin(); $('vi-vin').textContent = state.vin || 'not reported by this vehicle'; }
    catch (e) { $('vi-vin').textContent = 'not reported by this vehicle'; }
    try { state.calId = asciiOf(await mode09Bytes('04')) || null; $('vi-cal').textContent = state.calId || 'not reported by this vehicle'; }
    catch (e) { state.calId = null; $('vi-cal').textContent = 'not reported by this vehicle'; }
    try {
      const b = await mode09Bytes('06');
      state.cvn = b.map(x => x.toString(16).toUpperCase().padStart(2, '0')).join(' ');
      $('vi-cvn').textContent = state.cvn;
    } catch (e) { state.cvn = null; $('vi-cvn').textContent = 'not reported by this vehicle'; }
    try { state.ecuName = asciiOf(await mode09Bytes('0A')) || null; $('vi-ecu').textContent = state.ecuName || 'not reported by this vehicle'; }
    catch (e) { state.ecuName = null; $('vi-ecu').textContent = 'not reported by this vehicle'; }
    buildReport();
  }

  /* ---------------- workshop console ---------------- */
  let wsStarted = false;
  function wsLog(line) {
    const el = $('ws-log');
    if (!wsStarted) { el.textContent = ''; wsStarted = true; }
    el.textContent += line + '\n';
    el.scrollTop = el.scrollHeight;
  }
  async function wsSend() {
    const input = $('ws-input');
    const cmd = input.value.replace(/\s+/g, '').trim().toUpperCase();
    if (!cmd) return;
    if (!state.elm) { toast('Connect an adapter (or start the demo) first'); return; }
    wsLog('> ' + cmd + (state.isSim ? '   [SIMULATION]' : ''));
    input.value = '';
    try {
      const resp = await state.elm.command(cmd, 6000);
      wsLog(resp || '(empty response)');
    } catch (e) {
      wsLog('ERROR: ' + (e.message || e) + (e.code ? ' [' + e.code + ']' : ''));
    }
  }

  /* ---------------- report ---------------- */
  function buildReport() {
    const lines = [];
    const scan = state.scan;
    lines.push('IL OBD ELEVEN 3 — DIAGNOSTIC REPORT');
    lines.push('Generated: ' + new Date().toLocaleString());
    lines.push('Source: ' + (state.connected ? (state.isSim ? 'SIMULATED adapter (not a real vehicle)' : 'ELM327 adapter, live vehicle link') : 'not connected'));
    lines.push('');
    lines.push('VEHICLE INFORMATION');
    lines.push('  VIN: ' + (state.vin || 'not read'));
    lines.push('  Calibration ID: ' + (state.calId || 'not reported'));
    lines.push('  CVN: ' + (state.cvn || 'not reported'));
    lines.push('  ECU name: ' + (state.ecuName || 'not reported'));
    lines.push('  Battery / module voltage: ' + (state.voltage != null ? state.voltage.toFixed(2) + ' V' : 'not read'));
    if (state.lastSince) {
      const v = window.obdVerdict(state.lastSince, scan ? scan.stored : []);
      lines.push('  MIL (check engine): ' + (state.lastSince.mil ? 'ON' : 'off'));
      lines.push('  Readiness verdict (informational): ' + v.headline);
      lines.push('  Emissions self-check score: ' + v.score + '/100');
    }
    lines.push('');
    if (scan) {
      lines.push('FULL SYSTEM SCAN — ' + scan.at + (scan.sim ? ' (SIMULATION)' : ''));
      lines.push('  Stored: ' + (scan.stored.join(', ') || 'none'));
      lines.push('  Pending: ' + (scan.pending.join(', ') || 'none'));
      lines.push('  Permanent: ' + (scan.permanent.join(', ') || 'none'));
      if (scan.freeze) {
        lines.push('  Freeze frame trigger: ' + scan.freeze.trigger);
        Object.keys(scan.freeze.readings || {}).forEach(k => lines.push('    ' + k + ': ' + scan.freeze.readings[k]));
      }
      lines.push('');
      lines.push('CONTROL UNITS');
      if (!scan.units.size) lines.push('  (no units answered)');
      scan.units.forEach(u => {
        const total = u.stored.length + u.pending.length + u.permanent.length;
        lines.push('  ' + ecuLabel(u.id) + ' [' + u.id + '] — ' + (total ? total + ' fault(s)' : 'OK'));
        u.stored.forEach(c => lines.push('    ' + c + ' (stored) — ' + window.obdDtcDescription(c)));
        u.pending.forEach(c => lines.push('    ' + c + ' (pending) — ' + window.obdDtcDescription(c)));
        u.permanent.forEach(c => lines.push('    ' + c + ' (permanent) — ' + window.obdDtcDescription(c)));
      });
    } else {
      lines.push('FULL SYSTEM SCAN — not run yet this session.');
    }
    lines.push('');
    lines.push('Units not reachable over a generic ELM327 link (manufacturer protocol only; no data fabricated): ABS/ESP, Airbag/SRS, Body, Instrument cluster, Steering, Parking assistance.');
    lines.push('');
    lines.push('— Generated by IL OBD Eleven 3 (Interstitium Labs). Full-system style diagnostics on the standard OBD-II link; descriptions from the built-in SAE generic subset.');
    $('report-body').textContent = lines.join('\n');
    return lines.join('\n');
  }
  async function shareReport() {
    const text = buildReport();
    if (SharePlugin) {
      try { await SharePlugin.share({ title: 'OBD Eleven 3 diagnostic report', subject: 'OBD Eleven 3 diagnostic report — ' + new Date().toLocaleDateString(), text }); return; }
      catch (e) { return; }
    }
    try {
      const blob = new Blob([text], { type: 'text/plain' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = 'obd11-report.txt'; a.click();
    } catch (e) { toast('Share unavailable here'); }
  }

  /* ---------------- wire up ---------------- */
  $('btn-bt-refresh').addEventListener('click', async () => { await refreshBtState(); await loadPaired(); });
  $('btn-scan').addEventListener('click', scanAdapters);
  $('btn-disconnect').addEventListener('click', disconnect);
  $('btn-demo').addEventListener('click', startDemo);
  $('btn-full-scan').addEventListener('click', fullScan);
  $('btn-scan-clear-all').addEventListener('click', confirmClearCodes);
  $('btn-live-toggle').addEventListener('click', () => {
    state.livePaused = !state.livePaused;
    $('btn-live-toggle').textContent = state.livePaused ? 'Resume' : 'Pause';
    if (state.livePaused) $('live-state').textContent = 'Live data paused';
  });
  $('btn-units-toggle').addEventListener('click', () => {
    state.units = state.units === 'imperial' ? 'metric' : 'imperial';
    localStorage.setItem('obd11-units', state.units);
    $('units-label').textContent = state.units;
    renderLive();
  });
  $('btn-batt-refresh').addEventListener('click', refreshBattery);
  $('btn-clear-codes').addEventListener('click', confirmClearCodes);
  $('btn-ready-refresh').addEventListener('click', refreshReadiness);
  $('btn-vehicle-info').addEventListener('click', readVehicleInfo);
  $('btn-ws-send').addEventListener('click', wsSend);
  $('btn-ws-clear').addEventListener('click', () => { $('ws-log').textContent = ''; wsStarted = false; wsLog('Console cleared.'); });
  $('ws-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') wsSend(); });
  document.querySelectorAll('.ws-preset').forEach(btn => {
    btn.addEventListener('click', () => { $('ws-input').value = btn.dataset.cmd; wsSend(); });
  });
  $('btn-report-share').addEventListener('click', shareReport);
  $('btn-report-refresh').addEventListener('click', () => { buildReport(); toast('Report rebuilt'); });
  $('modal-cancel').addEventListener('click', () => { $('modal').classList.add('hidden'); confirmCb = null; });
  $('modal-ok').addEventListener('click', () => {
    $('modal').classList.add('hidden');
    const cb = confirmCb; confirmCb = null;
    if (cb) cb();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { stopLive(); return; }
    const active = document.querySelector('.view.active');
    if (state.connected && active && active.id === 'view-live') startLive();
  });

  $('units-label').textContent = state.units;
  setConnUI(); renderUnitsCatalog(); updateReconnectCard();
  refreshBtState(); loadPaired();
})();
