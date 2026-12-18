'use strict';
/*
 * Inspection-readiness (I/M) decoding for SAE J1979 PID $01 (monitors since
 * DTCs were cleared) and PID $41 (monitors this drive cycle).
 *
 * Byte layout after the 41/41 echo and PID byte:
 *   A: bit 7 = MIL on; bits 0-6 = stored confirmed DTC count.
 *   B: bits 0-2 = continuous monitors supported (misfire, fuel system,
 *      comprehensive component); bit 3 = ignition naming (0 spark,
 *      1 compression); bits 4-6 = the same three monitors NOT yet complete.
 *   C: bits 0-7 = non-continuous monitors supported.
 *   D: bits 0-7 = the same non-continuous monitors NOT yet complete.
 * Spark-ignition monitor order for C/D: catalyst, heated catalyst,
 * evaporative system, secondary air, A/C refrigerant, oxygen sensor,
 * oxygen sensor heater, EGR. Compression (diesel) order: NMHC catalyst,
 * NOx/SCR aftertreatment, —, boost pressure, —, exhaust gas sensor,
 * PM filter, EGR/VVT.
 */
window.obdDecodeReadiness = function (bytes) {
  if (!bytes || bytes.length < 4) return null;
  const A = bytes[0], B = bytes[1], C = bytes[2], D = bytes[3];
  const diesel = (B & 0x08) !== 0;
  const monitors = [];
  const contNames = ['Misfire', 'Fuel system', 'Comprehensive component'];
  for (let i = 0; i < 3; i++) {
    monitors.push({
      name: contNames[i], continuous: true,
      supported: (B & (1 << i)) !== 0,
      complete: (B & (1 << (i + 4))) === 0,
    });
  }
  const names = diesel
    ? ['NMHC catalyst', 'NOx / SCR aftertreatment', null, 'Boost pressure', null, 'Exhaust gas sensor', 'PM filter', 'EGR / VVT']
    : ['Catalyst', 'Heated catalyst', 'Evaporative system', 'Secondary air system', 'A/C refrigerant', 'Oxygen sensor', 'Oxygen sensor heater', 'EGR system'];
  for (let i = 0; i < 8; i++) {
    if (!names[i]) continue;
    monitors.push({
      name: names[i], continuous: false,
      supported: (C & (1 << i)) !== 0,
      complete: (D & (1 << i)) === 0,
    });
  }
  return { mil: (A & 0x80) !== 0, dtcCount: A & 0x7F, diesel, monitors };
};

/*
 * Pre-inspection verdict + emissions self-check score. Mirrors the logic a
 * state I/M program applies over the same data, in plain words:
 *  - MIL commanded on, or any stored confirmed code  -> would FAIL today.
 *  - More than the allowed unset monitors            -> NOT READY (most US
 *    gasoline programs allow 1 unset for 2001+ cars, 2 for 1996-2000).
 *  - Otherwise                                        -> READY on this data.
 * The score (0-100) is informational: readiness completeness weighted with
 * MIL/code state. The official verdict always comes from the station.
 */
window.obdVerdict = function (sinceClear, storedCodes) {
  const supported = sinceClear.monitors.filter(m => m.supported);
  const incomplete = supported.filter(m => !m.complete);
  const completeRatio = supported.length ? (supported.length - incomplete.length) / supported.length : 0;
  let status, headline;
  if (sinceClear.mil || (storedCodes && storedCodes.length > 0)) {
    status = 'fail';
    headline = 'Would FAIL today — MIL ' + (sinceClear.mil ? 'is on' : 'off') + ', ' +
      (storedCodes ? storedCodes.length : sinceClear.dtcCount) + ' stored code(s). Fix the fault first; clearing alone will reset readiness and still turn you away.';
  } else if (incomplete.length > 1) {
    status = 'notready';
    headline = 'NOT READY — ' + incomplete.length + ' monitors have not run yet (' +
      incomplete.map(m => m.name).join(', ') + '). Most programs allow at most 1 unset monitor on a 2001+ gasoline car. Drive the cycle in the Guide tab.';
  } else {
    status = 'ready';
    headline = 'READY on this data — MIL off, no stored codes, ' +
      (incomplete.length === 1 ? 'one monitor unset (' + incomplete[0].name + '), within the usual allowance.' : 'all supported monitors complete.');
  }
  let score = Math.round(completeRatio * 70);
  score += sinceClear.mil ? 0 : 15;
  score += (!storedCodes || storedCodes.length === 0) ? 15 : 0;
  if (sinceClear.mil) score = Math.min(score, 40);
  return { status, headline, score, incomplete, supportedCount: supported.length };
};
