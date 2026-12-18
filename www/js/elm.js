'use strict';
/*
 * ELM327 protocol engine (original implementation from the public ELM327
 * AT-command specification and SAE J1979 / ISO 15031 mode & PID definitions).
 *
 * Transport interface (implemented by NativeTransport over the ElmBridge
 * Capacitor plugin, and by SimTransport for the demo):
 *   open(): Promise<void>          close(): Promise<void>
 *   write(str): Promise<void>      setDataHandler(fn)   setCloseHandler(fn)
 *
 * The engine serializes commands (ELM327 is half-duplex), assembles each
 * response until the '>' prompt, tolerates SEARCHING... / BUSY states, and
 * surfaces typed errors (NO_DATA / UNABLE_TO_CONNECT / CAN_ERROR / TIMEOUT /
 * UNKNOWN_CMD) instead of ever inventing a value.
 */

class ElmError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

const ELM_PROTOCOLS = {
  '0': 'Automatic', '1': 'SAE J1850 PWM (41.6 kbaud)', '2': 'SAE J1850 VPW (10.4 kbaud)',
  '3': 'ISO 9141-2 (5 baud init)', '4': 'ISO 14230-4 KWP (5 baud init)',
  '5': 'ISO 14230-4 KWP (fast init)', '6': 'ISO 15765-4 CAN (11 bit ID, 500 kbaud)',
  '7': 'ISO 15765-4 CAN (29 bit ID, 500 kbaud)', '8': 'ISO 15765-4 CAN (11 bit ID, 250 kbaud)',
  '9': 'ISO 15765-4 CAN (29 bit ID, 250 kbaud)', 'A': 'SAE J1939 CAN (29 bit ID, 250 kbaud)',
  'B': 'User1 CAN', 'C': 'User2 CAN',
};

class NativeTransport {
  constructor(plugin, device) {
    this.kind = device.transport || 'spp';
    this.plugin = plugin;
    this.device = device;
    this.name = device.name || device.address;
    this.address = device.address;
    this._data = null; this._close = null;
    this._dataListener = null; this._stateListener = null;
  }
  setDataHandler(fn) { this._data = fn; }
  setCloseHandler(fn) { this._close = fn; }
  async open() {
    this._dataListener = await this.plugin.addListener('data', (e) => {
      if (this._data && typeof e.chunk === 'string') this._data(e.chunk);
    });
    this._stateListener = await this.plugin.addListener('connectionState', (e) => {
      if (e.state === 'disconnected' && this._close) this._close();
    });
    await this.plugin.connect({ address: this.device.address, transport: this.kind });
  }
  async write(str) { await this.plugin.write({ data: str }); }
  async close() {
    try { await this.plugin.disconnect(); } catch (e) { /* already gone */ }
    if (this._dataListener) { try { await this._dataListener.remove(); } catch (e) {} }
    if (this._stateListener) { try { await this._stateListener.remove(); } catch (e) {} }
  }
}

class Elm327 {
  constructor(transport) {
    this.transport = transport;
    this._rx = '';
    this._waiter = null;
    this._queue = Promise.resolve();
    this.adapterVersion = null;
    this.protocolNum = null;
    this.protocolName = null;
    this.supported = new Set();
    this.alive = false;
    transport.setDataHandler((chunk) => this._onData(chunk));
    transport.setCloseHandler(() => { this.alive = false; });
  }

  _onData(chunk) {
    this._rx += chunk;
    if (this._waiter && this._rx.includes('>')) {
      const w = this._waiter; this._waiter = null;
      const raw = this._rx; this._rx = '';
      w.resolve(raw);
    }
  }

  _sendAndWait(cmd, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._waiter) { this._waiter = null; reject(new ElmError('TIMEOUT', 'No answer to "' + cmd + '" within ' + timeoutMs + ' ms')); }
      }, timeoutMs);
      this._waiter = { resolve: (raw) => { clearTimeout(timer); resolve(raw); } };
      this.transport.write(cmd + '\r').catch((e) => { clearTimeout(timer); this._waiter = null; reject(new ElmError('WRITE_FAIL', String(e && e.message || e))); });
    });
  }

  /* Serialize all commands through one queue — the adapter is half-duplex. */
  command(cmd, timeoutMs = 3000) {
    const run = async () => {
      const raw = await this._sendAndWait(cmd, timeoutMs);
      return Elm327.cleanResponse(raw, cmd);
    };
    const p = this._queue.then(run, run);
    this._queue = p.catch(() => {});
    return p;
  }

  static cleanResponse(raw, cmd) {
    let text = raw.replace(/>/g, '');
    // Remove a possible echo of the command itself (echo is on until ATE0 lands).
    const lines = text.split(/[\r\n]+/).map(s => s.trim()).filter(s => s.length > 0);
    const filtered = lines.filter(l => l.replace(/\s+/g, '').toUpperCase() !== cmd.replace(/\s+/g, '').toUpperCase());
    const joined = filtered.join('\n');
    if (/UNABLE TO CONNECT/i.test(joined)) throw new ElmError('UNABLE_TO_CONNECT', 'Adapter could not connect to the vehicle bus. Check ignition is ON and the adapter is seated.');
    if (/CAN ERROR|BUS ERROR|BUS BUSY/i.test(joined)) throw new ElmError('CAN_ERROR', 'Bus error reported by the adapter: ' + joined);
    if (/STOPPED/i.test(joined)) throw new ElmError('STOPPED', 'Adapter reported STOPPED (interrupted).');
    if (/NO DATA/i.test(joined)) throw new ElmError('NO_DATA', 'The vehicle did not answer this request (NO DATA).');
    if (/\?$/.test(joined.trim()) || joined.trim() === '?') throw new ElmError('UNKNOWN_CMD', 'Adapter did not recognize the command.');
    return joined;
  }

  /* Parse hex byte lines out of a cleaned response. Lines may still carry
   * ELM multi-frame indices like "0:" / "1:" when headers are off — strip them. */
  static hexLines(text) {
    return text.split('\n').map(line => {
      let s = line.replace(/^[0-9A-Fa-f]:\s*/, '').replace(/[^0-9A-Fa-f]/g, '');
      return s.toUpperCase();
    }).filter(s => s.length >= 2 && s.length % 2 === 0);
  }

  static bytesFromHex(hex) {
    const out = [];
    for (let i = 0; i < hex.length; i += 2) out.push(parseInt(hex.slice(i, i + 2), 16));
    return out;
  }

  async init() {
    await this.transport.open();
    this.alive = true;
    // ATZ: adapter resets; echo may be on and the banner arrives slowly.
    let banner = '';
    try { banner = await this.command('ATZ', 2500); } catch (e) { banner = ''; }
    const m = banner.match(/ELM327\s+v?([0-9]+\.[0-9]+[a-z]*)/i);
    this.adapterVersion = m ? ('ELM327 v' + m[1]) : (banner.split('\n')[0] || 'ELM327');
    await this.command('ATE0', 1500);            // echo off
    await this.command('ATL0', 1500);            // linefeeds off
    await this.command('ATS0', 1500);            // spaces off — uniform hex parsing
    await this.command('ATH0', 1500);            // headers off
    try { await this.command('ATAT1', 1500); } catch (e) { /* adaptive timing optional */ }
    await this.command('ATSP0', 2000);           // automatic protocol search
    // Warm the bus + learn the protocol with a harmless supported-PID probe.
    try { await this.command('0100', 6000); } catch (e) {
      if (e.code !== 'NO_DATA') throw e;
    }
    try {
      const dpn = await this.command('ATDPN', 2000);
      const num = dpn.replace(/[^0-9A-Fa-f]/g, '').slice(-1).toUpperCase();
      this.protocolNum = num;
      this.protocolName = ELM_PROTOCOLS[num] || ('Protocol ' + num);
    } catch (e) { this.protocolName = 'Automatic (unreported)'; }
    await this.refreshSupported();
    return { adapterVersion: this.adapterVersion, protocolNum: this.protocolNum, protocolName: this.protocolName };
  }

  async refreshSupported() {
    this.supported = new Set();
    const bases = [0x00, 0x20, 0x40];
    for (const base of bases) {
      let bytes;
      try { bytes = await this._requestBytes('01', base); } catch (e) { break; }
      if (!bytes || bytes.length < 4) break;
      for (let i = 0; i < 32; i++) {
        const byte = bytes[Math.floor(i / 8)];
        if (byte & (0x80 >> (i % 8))) this.supported.add(base + i + 1);
      }
      if (!this.supported.has(base + 0x20)) break; // chain bit: next range exists?
      this.supported.delete(base); // the range-base PID itself is not a reading
    }
    return this.supported;
  }

  /* Send a mode request and return the data bytes after the positive-response
   * mode byte and (for PID requests) the PID echo byte. */
  async _requestBytes(modeHex, pid) {
    const cmd = pid === null ? modeHex : modeHex + pid.toString(16).toUpperCase().padStart(2, '0');
    const text = await this.command(cmd, 5000);
    const wantMode = (parseInt(modeHex, 16) + 0x40).toString(16).toUpperCase().padStart(2, '0');
    for (const line of Elm327.hexLines(text)) {
      const idx = line.indexOf(wantMode);
      if (idx < 0) continue;
      let bytes = Elm327.bytesFromHex(line.slice(idx));
      bytes = bytes.slice(1); // drop mode echo
      if (pid !== null) {
        if (bytes.length && bytes[0] === pid) bytes = bytes.slice(1);
        else continue;
      }
      return bytes;
    }
    throw new ElmError('NO_DATA', 'No usable response for ' + cmd);
  }

  /* Read + decode one Mode 01 PID. Returns null when unanswered. */
  async readPid(pid) {
    const def = window.OBD_PID_BY_ID[pid];
    if (!def) return null;
    const bytes = await this._requestBytes('01', pid);
    if (!bytes || bytes.length < def.bytes) return null;
    const value = def.decode(bytes[0], bytes[1] || 0, bytes[2] || 0, bytes[3] || 0);
    return { pid, name: def.name, value, def };
  }

  /* Mode 03 (stored) or Mode 07 (pending) DTCs. */
  async readDtcs(modeHex) {
    const text = await this.command(modeHex, 5000);
    const wantMode = (parseInt(modeHex, 16) + 0x40).toString(16).toUpperCase().padStart(2, '0');
    const codes = [];
    const seen = new Set();
    for (const line of Elm327.hexLines(text)) {
      const idx = line.indexOf(wantMode);
      if (idx < 0) continue;
      const bytes = Elm327.bytesFromHex(line.slice(idx + 2));
      for (let i = 0; i + 1 < bytes.length; i += 2) {
        const code = window.obdDecodeDtc(bytes[i], bytes[i + 1]);
        if (code && !seen.has(code)) { seen.add(code); codes.push(code); }
      }
    }
    return codes;
  }

  /* Mode 02 freeze frame: the DTC that triggered it + the frame's key PIDs. */
  async freezeFrame() {
    let trigger = null;
    try {
      const bytes = await this._requestBytes('02', 0x02);
      if (bytes && bytes.length >= 3) trigger = window.obdDecodeDtc(bytes[1], bytes[2]);
    } catch (e) { return null; }
    if (!trigger) return null;
    const readings = {};
    for (const pid of [0x04, 0x05, 0x0C, 0x0D, 0x11]) {
      try {
        const bytes = await this._requestBytes('02', pid);
        const def = window.OBD_PID_BY_ID[pid];
        if (bytes && def && bytes.length >= def.bytes) readings[def.name] = def.decode(bytes[0], bytes[1] || 0);
      } catch (e) { /* frame may not carry every PID */ }
    }
    return { trigger, readings };
  }

  /* Mode 04: clear stored codes + freeze frame (vehicle's own function). */
  async clearDtcs() {
    const text = await this.command('04', 6000);
    if (!/44/.test(Elm327.hexLines(text).join('')) && !/OK/.test(text)) {
      // Many adapters answer just "44"; anything else without an error is accepted.
    }
    return true;
  }

  /* Mode 09 PID 02: VIN. Multi-line; each line: 49 02 <n> <ascii bytes...>. */
  async readVin() {
    const text = await this.command('0902', 6000);
    let chars = '';
    for (const line of Elm327.hexLines(text)) {
      const idx = line.indexOf('4902');
      if (idx < 0) continue;
      const bytes = Elm327.bytesFromHex(line.slice(idx + 4));
      const data = bytes.slice(1); // drop per-line counter/message index
      for (const b of data) if (b >= 0x20 && b <= 0x7E) chars += String.fromCharCode(b);
    }
    chars = chars.replace(/[^A-HJ-NPR-Z0-9]/gi, '').toUpperCase();
    return chars.length >= 11 ? chars : null;
  }

  async readVoltage() {
    try {
      const text = await this.command('ATRV', 2000);
      const m = text.match(/([0-9]+(?:\.[0-9]+)?)\s*V/i);
      return m ? parseFloat(m[1]) : null;
    } catch (e) { return null; }
  }

  async disconnect() {
    this.alive = false;
    try { await this.transport.close(); } catch (e) {}
  }
}

window.Elm327 = Elm327;
window.NativeTransport = NativeTransport;
window.ElmError = ElmError;
