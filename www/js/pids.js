'use strict';
/*
 * SAE J1979 Mode 01 PID decoders (distilled).
 * Each entry: pid, name, bytes expected, decode(A,B,C,D) -> value in METRIC units,
 * unit definitions for metric/imperial display. Conversions happen at display time:
 * tempC->F, kmh->mph, kPa->psi, L/h->gal/h. Values are ONLY produced from real
 * response bytes; a PID the ECU does not answer is never shown with a value.
 */
window.OBD_PIDS = [
  { pid: 0x04, name: 'Engine load', bytes: 1, hero: false, fmt: 1,
    decode: (a) => a * 100 / 255, unit: { metric: '%', imperial: '%' } },
  { pid: 0x05, name: 'Coolant temp', bytes: 1, hero: false, fmt: 0, temp: true,
    decode: (a) => a - 40, unit: { metric: '°C', imperial: '°F' } },
  { pid: 0x06, name: 'Short-term fuel trim B1', bytes: 1, fmt: 1,
    decode: (a) => (a - 128) * 100 / 128, unit: { metric: '%', imperial: '%' } },
  { pid: 0x07, name: 'Long-term fuel trim B1', bytes: 1, fmt: 1,
    decode: (a) => (a - 128) * 100 / 128, unit: { metric: '%', imperial: '%' } },
  { pid: 0x08, name: 'Short-term fuel trim B2', bytes: 1, fmt: 1,
    decode: (a) => (a - 128) * 100 / 128, unit: { metric: '%', imperial: '%' } },
  { pid: 0x09, name: 'Long-term fuel trim B2', bytes: 1, fmt: 1,
    decode: (a) => (a - 128) * 100 / 128, unit: { metric: '%', imperial: '%' } },
  { pid: 0x0A, name: 'Fuel pressure (gauge)', bytes: 1, fmt: 0, pressure: true,
    decode: (a) => a * 3, unit: { metric: 'kPa', imperial: 'psi' } },
  { pid: 0x0B, name: 'Intake manifold pressure', bytes: 1, fmt: 0, pressure: true,
    decode: (a) => a, unit: { metric: 'kPa', imperial: 'psi' } },
  { pid: 0x0C, name: 'Engine RPM', bytes: 2, hero: true, fmt: 0,
    decode: (a, b) => (a * 256 + b) / 4, unit: { metric: 'rpm', imperial: 'rpm' } },
  { pid: 0x0D, name: 'Vehicle speed', bytes: 1, hero: true, fmt: 0, speed: true,
    decode: (a) => a, unit: { metric: 'km/h', imperial: 'mph' } },
  { pid: 0x0E, name: 'Timing advance', bytes: 1, fmt: 1,
    decode: (a) => a / 2 - 64, unit: { metric: '°', imperial: '°' } },
  { pid: 0x0F, name: 'Intake air temp', bytes: 1, fmt: 0, temp: true,
    decode: (a) => a - 40, unit: { metric: '°C', imperial: '°F' } },
  { pid: 0x10, name: 'MAF air flow', bytes: 2, fmt: 2,
    decode: (a, b) => (a * 256 + b) / 100, unit: { metric: 'g/s', imperial: 'g/s' } },
  { pid: 0x11, name: 'Throttle position', bytes: 1, hero: false, fmt: 1,
    decode: (a) => a * 100 / 255, unit: { metric: '%', imperial: '%' } },
  { pid: 0x1F, name: 'Run time since start', bytes: 2, fmt: 0,
    decode: (a, b) => a * 256 + b, unit: { metric: 's', imperial: 's' } },
  { pid: 0x21, name: 'Distance with MIL on', bytes: 2, fmt: 0, distance: true,
    decode: (a, b) => a * 256 + b, unit: { metric: 'km', imperial: 'mi' } },
  { pid: 0x2F, name: 'Fuel level', bytes: 1, hero: false, fmt: 1,
    decode: (a) => a * 100 / 255, unit: { metric: '%', imperial: '%' } },
  { pid: 0x33, name: 'Barometric pressure', bytes: 1, fmt: 0, pressure: true,
    decode: (a) => a, unit: { metric: 'kPa', imperial: 'psi' } },
  { pid: 0x42, name: 'Control module voltage', bytes: 2, fmt: 2,
    decode: (a, b) => (a * 256 + b) / 1000, unit: { metric: 'V', imperial: 'V' } },
  { pid: 0x46, name: 'Ambient air temp', bytes: 1, fmt: 0, temp: true,
    decode: (a) => a - 40, unit: { metric: '°C', imperial: '°F' } },
  { pid: 0x5C, name: 'Engine oil temp', bytes: 1, fmt: 0, temp: true,
    decode: (a) => a - 40, unit: { metric: '°C', imperial: '°F' } },
  { pid: 0x5E, name: 'Fuel rate', bytes: 2, fmt: 1, flow: true,
    decode: (a, b) => (a * 256 + b) / 20, unit: { metric: 'L/h', imperial: 'gal/h' } },
];

window.OBD_PID_BY_ID = {};
window.OBD_PIDS.forEach(p => { window.OBD_PID_BY_ID[p.pid] = p; });

/* Convert a metric value for display under the chosen unit system. */
window.obdConvert = function (pidDef, v, units) {
  if (units !== 'imperial') return v;
  if (pidDef.temp) return v * 9 / 5 + 32;
  if (pidDef.speed || pidDef.distance) return v * 0.621371;
  if (pidDef.pressure) return v * 0.145038;
  if (pidDef.flow) return v * 0.264172;
  return v;
};

/* Decode a DTC from its two raw bytes (SAE J1979): the top two bits of the
 * first byte select the system letter (00 P, 01 C, 10 B, 11 U), the next two
 * bits are the second digit, and the remaining nibble + byte are hex digits. */
window.obdDecodeDtc = function (b1, b2) {
  if (b1 === 0 && b2 === 0) return null;
  const letters = ['P', 'C', 'B', 'U'];
  const letter = letters[(b1 >> 6) & 0x03];
  const d2 = (b1 >> 4) & 0x03;
  const d3 = (b1 & 0x0F).toString(16).toUpperCase();
  const d45 = b2.toString(16).toUpperCase().padStart(2, '0');
  return letter + d2 + d3 + d45;
};
