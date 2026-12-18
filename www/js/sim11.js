'use strict';
/*
 * SIMULATED ELM327 + vehicle for the IL OBD Eleven 3 demo.
 * Same transport interface and same vehicle story as the sibling simulator:
 * the vehicle connects healthy (MIL off, no codes) with several readiness
 * monitors not yet run; monitors complete one by one as the "drive"
 * progresses; at ~40 s a cylinder-1 misfire sets P0301, the MIL lights and
 * a freeze frame is stored. Clearing codes (Mode 04) resets readiness to
 * incomplete, exactly like a real car, and the fault can re-set later.
 *
 * Eleven 3 extensions over the sibling story:
 *  - Headers mode (ATH1/ATH0) is tracked. With headers ON, Mode 03/07
 *    answers are prefixed per responding control unit: 7E8 (engine, the
 *    fault story) plus a 7E9 line (transmission, answering healthy).
 *    With headers OFF, answers are byte-identical to the sibling sim.
 *  - Mode 0A (permanent DTCs): P0301 appears once the fault has set and,
 *    like a real permanent code, survives a Mode 04 clear.
 *  - Mode 09 vehicle info: PID 04 calibration ID, PID 06 CVN, PID 0A
 *    ECU name, in addition to the VIN on PID 02.
 *  - Mode 01 PID 0x42 control-module voltage (as in the sibling sim).
 * Always labelled SIMULATION in the UI; never presented as vehicle data.
 */
class Sim11Transport {
  constructor() {
    this.kind = 'sim';
    this.name = 'SIMULATED ELM327 v1.5';
    this.address = 'SIM-00-00-11';
    this._data = null; this._close = null;
    this._buf = '';
    this._t0 = Date.now();
    this._faultAt = 40;          // seconds after connect when the misfire sets
    this._faultSet = false;
    this._faultEverSet = false;  // permanent-code latch (Mode 0A)
    this._clearedAt = null;
    this._refaultAt = null;
    this._headers = false;       // ATH1 / ATH0 state
  }
  setDataHandler(fn) { this._data = fn; }
  setCloseHandler(fn) { this._close = fn; }
  async open() {}
  async close() { if (this._close) this._close(); }

  async write(str) {
    this._buf += str;
    if (!this._buf.includes('\r')) return;
    const cmd = this._buf.replace(/[\r\n]/g, '').trim().toUpperCase();
    this._buf = '';
    setTimeout(() => this._respond(cmd), 40 + Math.random() * 150);
  }

  _emit(text) {
    if (!this._data) return;
    let i = 0;
    const step = () => {
      if (i >= text.length) return;
      const chunk = text.slice(i, i + 7);
      i += chunk.length;
      this._data(chunk);
      if (i < text.length) setTimeout(step, 6);
    };
    step();
  }

  _hex(n, w) { return Math.round(n).toString(16).toUpperCase().padStart(w, '0'); }
  _elapsed() { return (Date.now() - this._t0) / 1000; }

  _updateFault() {
    const t = this._elapsed();
    if (!this._faultSet && t >= this._faultAt) this._faultSet = true;
    if (this._faultSet && this._refaultAt !== null && t < this._refaultAt) this._faultSet = false;
    if (this._refaultAt !== null && t >= this._refaultAt) this._faultSet = true;
    if (this._faultSet) this._faultEverSet = true;
  }

  /* Monitor completion schedule (seconds of driving). Order matches the
   * readiness bit order: catalyst, heated cat, evap, secondary air, A/C
   * (unsupported), O2 sensor, O2 heater, EGR. */
  _monitorState() {
    this._updateFault();
    const t = this._elapsed();
    const sinceClearBase = this._clearedAt !== null ? (t - this._clearedAt) : null;
    const sched = [95, 130, 160, 30, -1, 60, 20, 110];
    const supported = [1, 1, 1, 1, 0, 1, 1, 1];
    // "Since cleared" state: some monitors were already complete at connect
    // (from earlier trips) unless a clear happened during this session.
    const preCompleted = [0, 0, 0, 1, 0, 1, 1, 0];
    const completeSince = supported.map((sup, i) => {
      if (!sup) return 0;
      if (sinceClearBase !== null) return (sinceClearBase * 1 >= sched[i] && sched[i] > 0) ? 1 : 0;
      return (preCompleted[i] || (sched[i] > 0 && t >= sched[i])) ? 1 : 0;
    });
    const completeCycle = supported.map((sup, i) => (sup && sched[i] > 0 && t >= sched[i] * 0.8) ? 1 : 0);
    const pack = (complete) => {
      let C = 0, D = 0;
      for (let i = 0; i < 8; i++) {
        if (supported[i]) {
          C |= (1 << i);
          if (!complete[i]) D |= (1 << i);
        }
      }
      return [C, D];
    };
    const A = (this._faultSet ? 0x80 : 0x00) | (this._faultSet ? 1 : 0);
    const B = 0x07; // continuous supported, all complete, spark naming
    const [Cs, Ds] = pack(completeSince);
    const [Cc, Dc] = pack(completeCycle);
    return { since: [A, B, Cs, Ds], cycle: [A, B, Cc, Dc] };
  }

  _vehicle() {
    const t = this._elapsed();
    const throttle = Math.max(0, Math.min(78, 16 + 13 * Math.sin(t / 7.3) + 5 * Math.sin(t / 2.1)));
    const speed = Math.max(0, 34 + 31 * Math.sin(t / 17) - 6);
    const rpm = Math.round(Math.max(760, Math.min(4300, 790 + speed * 33 + throttle * 7 + 22 * Math.sin(t / 1.7))));
    const warm = Math.min(1, t / 170);
    const coolant = Math.round(21 + (90 - 21) * warm + Math.sin(t / 23));
    const load = Math.round(Math.max(12, Math.min(94, 18 + throttle * 0.7 + speed * 0.18)));
    const voltage = 14.1 + 0.25 * Math.sin(t / 5.5);
    return { t, throttle, speed, rpm, coolant, load, voltage };
  }

  _pidBytes(pid) {
    const v = this._vehicle();
    switch (pid) {
      case 0x04: return [Math.round(v.load * 255 / 100)];
      case 0x05: return [v.coolant + 40];
      case 0x0C: { const r = v.rpm * 4; return [Math.floor(r / 256), r % 256]; }
      case 0x0D: return [Math.round(v.speed)];
      case 0x11: return [Math.round(v.throttle * 255 / 100)];
      case 0x2F: return [Math.round(64 * 255 / 100)];
      case 0x42: { const mv = Math.round(v.voltage * 1000); return [Math.floor(mv / 256), mv % 256]; }
      default: return null;
    }
  }

  /* Build a Mode 03/07 answer, honouring the headers state. Payload is the
   * response bytes after the mode echo (DTC byte pairs, zero-padded). */
  _dtcAnswer(modeEcho, payload) {
    const H = (n, w) => this._hex(n, w);
    const body = [modeEcho].concat(payload);
    const bodyStr = body.map(x => H(x, 2)).join(' ');
    if (!this._headers) return '\r' + bodyStr;
    // With headers on, each responding unit answers on its own line:
    // <CAN id> <byte count> <payload>. 7E8 = engine (the fault story);
    // 7E9 = transmission, answering with zero codes.
    const eng = '7E8 ' + H(body.length, 2) + ' ' + bodyStr;
    const tcmPayload = [modeEcho, 0, 0, 0, 0, 0, 0].map(x => H(x, 2)).join(' ');
    const tcm = '7E9 ' + H(7, 2) + ' ' + tcmPayload;
    return '\r' + eng + '\r' + tcm;
  }

  _respond(cmd) {
    const H = (n, w) => this._hex(n, w);
    const out = (s) => this._emit(s + '\r>');
    this._updateFault();
    if (cmd === '') { this._emit('>'); return; }
    if (cmd.startsWith('AT')) {
      const at = cmd.slice(2);
      if (at === 'Z') { setTimeout(() => this._emit('\rELM327 v1.5\r\r>'), 420); return; }
      if (at === 'I' || at === '@1') { out('\rELM327 v1.5 (SIMULATED)'); return; }
      if (at === 'RV') { out('\r' + this._vehicle().voltage.toFixed(1) + 'V'); return; }
      if (at === 'DPN') { out('\rA6'); return; }
      if (at === 'DP') { out('\rAUTO, CAN (11 bit ID, 500 kbaud)'); return; }
      if (at === 'H1') { this._headers = true; out('\rOK'); return; }
      if (at === 'H0') { this._headers = false; out('\rOK'); return; }
      if (/^(E0|E1|L0|L1|S0|S1|SP0|SP6|AT1|AT2|ST|D|RD|WS|PC|CV|PP|IGN|V)/.test(at) || at.length <= 3) { out('\rOK'); return; }
      out('\r?'); return;
    }
    if (!/^[0-9A-F]+$/.test(cmd) || cmd.length % 2 !== 0) { out('\r?'); return; }
    const mode = cmd.slice(0, 2);
    if (mode === '01' || mode === '02') {
      const pid = parseInt(cmd.slice(2, 4), 16);
      if (mode === '01') {
        if (pid === 0x00) { out('\r41 00 9F BF 80 03'); return; }
        if (pid === 0x20) { out('\r41 20 80 02 20 01'); return; }
        if (pid === 0x40) { out('\r41 40 C4 00 00 14'); return; }
        if (pid === 0x01) { const b = this._monitorState().since; out('\r41 01 ' + b.map(x => H(x, 2)).join(' ')); return; }
        if (pid === 0x41) { const b = this._monitorState().cycle; out('\r41 41 ' + b.map(x => H(x, 2)).join(' ')); return; }
        const b = this._pidBytes(pid);
        if (!b) { out('\rNO DATA'); return; }
        out('\r41 ' + H(pid, 2) + ' ' + b.map(x => H(x, 2)).join(' '));
        return;
      }
      if (pid === 0x02) { out(this._faultSet ? '\r42 02 00 03 01' : '\rNO DATA'); return; }
      const b = this._pidBytes(pid);
      if (!b || !this._faultSet) { out('\rNO DATA'); return; }
      out('\r42 ' + H(pid, 2) + ' ' + b.map(x => H(x, 2)).join(' '));
      return;
    }
    if (mode === '03') { out(this._dtcAnswer(0x43, this._faultSet ? [0x03, 0x01, 0, 0, 0, 0] : [0, 0, 0, 0, 0, 0])); return; }
    if (mode === '07') { out(this._dtcAnswer(0x47, [0, 0, 0, 0, 0, 0])); return; }
    if (mode === '0A') {
      // Permanent DTCs: set with the fault, and NOT removed by Mode 04.
      out(this._faultEverSet ? '\r4A 03 01 00 00 00 00' : '\r4A 00 00 00 00 00 00');
      return;
    }
    if (mode === '04') {
      if (this._faultSet) {
        this._faultSet = false;
        this._clearedAt = this._elapsed();
        this._refaultAt = this._clearedAt + 150;
      }
      out('\r44'); return;
    }
    if (mode === '09') {
      const pid = parseInt(cmd.slice(2, 4), 16);
      if (pid === 0x02) {
        const vin = 'SYMVEH00000000011'; // no I/O/Q — real VIN character rules strip those
        const bytes = Array.from(vin).map(c => H(c.charCodeAt(0), 2));
        const lines = [];
        for (let i = 0; i < bytes.length; i += 6) lines.push('49 02 ' + H(lines.length + 1, 2) + ' ' + bytes.slice(i, i + 6).join(' '));
        out('\r' + lines.join('\r'));
        return;
      }
      if (pid === 0x04) {
        const calId = 'SIMCAL0000000001';
        const bytes = Array.from(calId).map(c => H(c.charCodeAt(0), 2));
        out('\r49 04 01 ' + bytes.join(' '));
        return;
      }
      if (pid === 0x06) { out('\r49 06 01 4A 2F 9C 10'); return; }
      if (pid === 0x0A) {
        const ecuName = 'SIM-ECM';
        const bytes = Array.from(ecuName).map(c => H(c.charCodeAt(0), 2));
        out('\r49 0A 01 ' + bytes.join(' '));
        return;
      }
      out('\rNO DATA'); return;
    }
    out('\rNO DATA');
  }
}
window.Sim11Transport = Sim11Transport;
