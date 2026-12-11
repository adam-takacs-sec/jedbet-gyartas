// Érettségi számítás egy szenzor mérési idősorából.
//
// Nurse–Saul:  M = Σ (T_átl − T0) · Δt        [°C·h], T0 = −10 °C
// Egyenértékű kor (Freiesleben Hansen–Pedersen, Arrhenius):
//   t_e = Σ exp[−E/R · (1/T − 1/T_ref)] · Δt    [h, 20 °C-ra vetítve]
//   E = 33,5 kJ/mol, ha T ≥ 20 °C; 33,5 + 1,47·(20 − T) kJ/mol, ha T < 20 °C
//
// Két egymást követő mérés között a trapéz-szabályt használjuk (a két
// hőmérséklet átlagával). Ha a rés hosszabb, mint MAX_GAP_MIN, azt a
// szakaszt NEM töltjük ki: hiányként jelöljük, és az érettség ott nem nő
// (óvatos irányú hiba).

export const T0 = -10;
export const T_REF_C = 20;
export const MAX_GAP_MIN = 20;
const R = 8.314;

export function activationEnergy(tC) {
  return tC >= 20 ? 33500 : 33500 + 1470 * (20 - tC);
}

export function equivalentRate(tC) {
  const T = tC + 273.15;
  const Tr = T_REF_C + 273.15;
  return Math.exp((-activationEnergy(tC) / R) * (1 / T - 1 / Tr));
}

/**
 * @param {{ts:string,temp:number}[]} readings időrendben
 * @returns {{ nurseSaul:number, eqAgeH:number, elapsedH:number,
 *   coveredH:number, gaps:{from:string,to:string,minutes:number}[],
 *   minTemp:number|null, lastTemp:number|null, lastTs:string|null,
 *   series:{ts:string,temp:number,M:number,te:number}[] }}
 */
export function computeMaturity(readings, { startTs, endTs } = {}) {
  const st = maturityInit(startTs);
  maturityAdd(st, readings, { endTs });
  return maturityResult(st);
}

// ---------------------------------------------------------------------------
// Lépésenkénti (növekményes) számítás: az állapot eltárolható, és később csak az
// új mérésekkel kell folytatni. Ugyanazt adja, mint a computeMaturity a teljes idősorra.
// ---------------------------------------------------------------------------

/** Üres állapot egy kötés egy szenzorához. */
export function maturityInit(startTs = null) {
  return { v: 1, startTs: startTs || null, M: 0, te: 0, covered: 0, gaps: [], minTemp: null,
    first: null, last: null, series: [] };
}

/**
 * Új mérések hozzáadása az állapothoz (időrendben; a már feldolgozottnál nem újabbakat kihagyja).
 * seriesStepMin > 0 esetén a grafikon-idősorba legfeljebb ennyi percenként kerül pont
 * (a tárolt állapot így kicsi marad); az érettséget minden mérés számítja.
 * @returns {number} a feldolgozott új mérések száma
 */
export function maturityAdd(st, readings, { endTs = null, seriesStepMin = 0 } = {}) {
  let n = 0;
  for (const p of readings) {
    if (!Number.isFinite(p.temp)) continue;
    if (st.startTs && p.ts < st.startTs) continue;
    if (endTs && p.ts > endTs) continue;
    if (st.last && p.ts <= st.last.ts) continue;
    st.minTemp = st.minTemp === null ? p.temp : Math.min(st.minTemp, p.temp);
    if (st.last) {
      const prev = st.last;
      const dtH = (Date.parse(p.ts) - Date.parse(prev.ts)) / 3600000;
      if (dtH * 60 > MAX_GAP_MIN) {
        st.gaps.push({ from: prev.ts, to: p.ts, minutes: Math.round(dtH * 60) });
      } else {
        const tAvg = (p.temp + prev.temp) / 2;
        st.M += Math.max(tAvg - T0, 0) * dtH;
        st.te += equivalentRate(tAvg) * dtH;
        st.covered += dtH;
      }
    } else {
      st.first = p.ts;
    }
    st.last = { ts: p.ts, temp: p.temp };
    const pt = { ts: p.ts, temp: p.temp, M: round(st.M, 1), te: round(st.te, 2) };
    const prevPt = st.series[st.series.length - 1];
    if (!seriesStepMin || !prevPt || Date.parse(p.ts) - Date.parse(prevPt.ts) >= seriesStepMin * 60000) {
      st.series.push(pt);
    }
    n++;
  }
  // Nagyon hosszú kötésnél a tárolt grafikon-idősort ritkítjuk (minden második pont).
  if (seriesStepMin && st.series.length > 3000) st.series = st.series.filter((_, i) => i % 2 === 0);
  return n;
}

/** Az állapotból ugyanaz az eredmény, mint a computeMaturity-é. */
export function maturityResult(st) {
  const first = st.startTs || st.first;
  const last = st.last;
  const elapsedH = first && last ? (Date.parse(last.ts) - Date.parse(first)) / 3600000 : 0;
  const gaps = [...st.gaps];
  // Hiány a futam kezdete és az első mérés között is lehet.
  if (st.startTs && st.first && (Date.parse(st.first) - Date.parse(st.startTs)) / 60000 > MAX_GAP_MIN) {
    gaps.unshift({ from: st.startTs, to: st.first,
      minutes: Math.round((Date.parse(st.first) - Date.parse(st.startTs)) / 60000) });
  }
  const series = [...st.series];
  const lp = series[series.length - 1];
  if (last && (!lp || lp.ts !== last.ts)) series.push({ ts: last.ts, temp: last.temp, M: round(st.M, 1), te: round(st.te, 2) });
  return {
    nurseSaul: round(st.M, 1),
    eqAgeH: round(st.te, 2),
    elapsedH: round(elapsedH, 2),
    coveredH: round(st.covered, 2),
    gaps,
    minTemp: st.minTemp,
    lastTemp: last ? last.temp : null,
    lastTs: last ? last.ts : null,
    series,
  };
}

/** Becsült hátralévő idő a célig, ha a legutóbbi hőmérséklet marad. */
export function hoursToTarget(eqAgeH, targetH, lastTemp) {
  if (eqAgeH >= targetH) return 0;
  if (lastTemp === null) return null;
  const rate = equivalentRate(lastTemp);
  if (rate <= 0) return null;
  return round((targetH - eqAgeH) / rate, 1);
}

function round(x, d) {
  const f = 10 ** d;
  return Math.round(x * f) / f;
}
