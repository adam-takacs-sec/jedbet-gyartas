// Kötődoboz automatikus fűtésvezérlése.
//
// Egy dobozunk van, ezért egyszerre egy kötés vezérelheti (meta: box_control).
// A fázisok az öntés végétől (a kötés kezdetétől) eltelt időből adódnak:
//
//   várakozás  0 … delay_h           cél: min_c (csak fagyvédelem, nem fűtjük a friss betont)
//   felfűtés   delay_h …             cél: a felfűtés indulásakor mért leghidegebb pont
//                                    + ramp_c_per_h · (a felfűtés indulása óta eltelt idő),
//                                    legalább min_c, legfeljebb hold_c. A felfűtés akkor indul,
//                                    amikor a várakozás letelt ÉS az automatika már fut.
//   tartás     amíg a döntő próbatest el nem éri a küszöböt   cél: hold_c
//   hűtés      cool_h ideig          szabályozott hűtés: a cél a hűtés indulásakor mért
//                                    levegő-átlagról egyenletesen csökken cool_end_c-ig;
//                                    a ventilátor hűt, ha az átlag a cél fölött van, és a
//                                    fűtő visszafog, ha az átlag 1,5 °C-kal a cél alá esne
//                                    (így a beton nem hűl túl gyorsan).
//   kész       minden ki, lehet kiforgatni. Csak akkor, ha a hűtési idő letelt ÉS a doboz
//              levegő-átlaga ténylegesen cool_end_c + 0,5 °C alá ért; addig a hűtés folytatódik.
//
// Időre kért hűtés (box_control.cool_at): ha be van állítva, a hűtés nem a küszöb elérésekor
// indul, hanem cool_at − cool_h-kor, hogy cool_at-ra a doboz levegője cool_end_c legyen.
//
// Termosztát a doboz levegő-szenzoraira (a kültéri Nubila-állomás nem számít), a LEGHIDEGEBB
// pontra szabályoz: bekapcsol, ha a leghidegebb ≤ cél − hyst_c; kikapcsol, ha ≥ cél + 0,5 °C.
// A legmelegebb pont korlátoz: ha eléri a max_air_c-t, a fűtő szünetel (ventilátor nélkül, hogy
// a hő szétterüljön), és csak max_air_c − 1 °C alatt indul újra. Vészhelyzet: ha a legmelegebb
// eléri a max_air_c + EMERGENCY_C-t, a ventilátor is bekapcsol (kiszellőztet).
// Ha nincs friss levegőmérés, a fűtő KI. A Pi oldalon a Shelly 2 perces önlekapcsolója is véd.

export const BOX_DEFAULTS = {
  delay_h: 3,          // öntés után ennyi ideig nem fűtünk (csak fagyvédelem)
  min_c: 10,           // fagyvédelem: a várakozás alatt is legalább ennyi legyen
  ramp_c_per_h: 12,    // felfűtés sebessége
  hold_c: 32,          // tartási hőmérséklet
  max_air_c: 40,       // ha a legmelegebb pont eléri, a fűtő szünetel
  hyst_c: 1,           // bekapcsolási hiszterézis
  cool_h: 1,           // hűtés hossza a küszöb elérése után
  cool_end_c: 12,      // a hűtés végén ennyi legyen a doboz levegője
  min_cycle_min: 4,    // a fűtő legalább ennyi percig marad be/ki (ne kapcsolgasson); a biztonsági leállás ezt felülírja
};
export const STALE_MIN = 3;
export const EMERGENCY_C = 5;  // max_air_c fölött ennyivel: ventilátor BE // ennél régebbi levegőmérés = nincs adat → fűtő KI

const LIMITS = {
  delay_h: [0, 24], min_c: [0, 25], ramp_c_per_h: [1, 30], hold_c: [15, 45],
  max_air_c: [25, 60], hyst_c: [0.2, 5], cool_h: [0, 6], cool_end_c: [0, 30], min_cycle_min: [0, 30],
};

export function cleanSettings(b = {}, cur = BOX_DEFAULTS) {
  const out = { ...BOX_DEFAULTS, ...cur };
  for (const [k, [lo, hi]] of Object.entries(LIMITS)) {
    if (b[k] === undefined || b[k] === '' || b[k] === null) continue;
    const v = Number(String(b[k]).replace(',', '.'));
    if (!Number.isFinite(v) || v < lo || v > hi) throw new RangeError(`${k}: ${lo} és ${hi} között`);
    out[k] = v;
  }
  if (out.hold_c >= out.max_air_c) throw new RangeError('A tartási hőmérséklet legyen a maximum alatt');
  if (out.min_c > out.hold_c) throw new RangeError('A fagyvédelmi minimum legyen a tartási hőmérséklet alatt');
  return out;
}

/** A fázis és a célhőmérséklet adott időpontban. */
export function phaseAt({ s, startedAt, now, coolStartedAt, rampStartedAt = null, rampBase = null, coolBase = null }) {
  if (coolStartedAt) {
    const coolH = (now - Date.parse(coolStartedAt)) / 3600000;
    if (coolH >= s.cool_h) return { phase: 'kesz', target: null };
    const end = s.cool_end_c ?? BOX_DEFAULTS.cool_end_c;
    if (coolBase === null || coolBase === undefined || coolBase <= end || s.cool_h <= 0) return { phase: 'hutes', target: end };
    const t = coolBase - (coolBase - end) * Math.max(0, coolH) / s.cool_h;
    return { phase: 'hutes', target: Math.round(t * 10) / 10 };
  }
  const h = (now - Date.parse(startedAt)) / 3600000;
  if (h < s.delay_h) return { phase: 'varakozas', target: s.min_c };
  const rh = rampStartedAt ? Math.max(0, (now - Date.parse(rampStartedAt)) / 3600000) : 0;
  const ramp = Math.max(s.min_c, (rampBase ?? s.min_c) + s.ramp_c_per_h * rh);
  if (ramp < s.hold_c) return { phase: 'felfutes', target: Math.round(ramp * 10) / 10 };
  return { phase: 'tartas', target: s.hold_c };
}

/**
 * Egy vezérlési lépés. Tiszta függvény, a hívó adja a mért adatot.
 * @param {object} a
 * @param {object} a.s            beállítások
 * @param {string} a.startedAt    a kötés kezdete (ISO)
 * @param {number} a.now          ms
 * @param {string|null} a.coolStartedAt
 * @param {{temp:number, ts:string}[]} a.air   a doboz levegő-szenzorainak utolsó mérése
 * @param {boolean} a.heaterWasOn
 * @returns {{phase, target, air, air_min, air_max, heater:boolean, fan:boolean, reason:string}}
 */
export function decide({ s, startedAt, now, coolStartedAt, rampStartedAt = null, rampBase = null, coolBase = null,
  air, heaterWasOn, fanWasOn = false, heaterChangedAt = null }) {
  const { phase, target } = phaseAt({ s, startedAt, now, coolStartedAt, rampStartedAt, rampBase, coolBase });
  const fresh = air.filter((x) => Number.isFinite(x.temp) && now - Date.parse(x.ts) <= STALE_MIN * 60000);
  const r1 = (x) => Math.round(x * 10) / 10;
  const coldest = fresh.length ? r1(Math.min(...fresh.map((x) => x.temp))) : null;
  const hottest = fresh.length ? r1(Math.max(...fresh.map((x) => x.temp))) : null;
  const avg = fresh.length ? r1(fresh.reduce((a, x) => a + x.temp, 0) / fresh.length) : null;
  const base = { phase, target, air: coldest, air_min: coldest, air_max: hottest };

  if (phase === 'hutes') {
    if (avg === null) return { ...base, heater: false, fan: true, reason: 'Hűtés (nincs friss mérés, ventilátor be)' };
    if (avg <= target - 1.5) {
      return { ...base, heater: true, fan: false, reason: `Túl gyorsan hűl (átlag ${avg} °C, cél ${target} °C), fűtő visszafog` };
    }
    let fan = fanWasOn;
    if (avg >= target + 0.5) fan = true;
    else if (avg <= target - 0.5) fan = false;
    return { ...base, heater: false, fan, reason: fan ? `Hűt: átlag ${avg} °C, cél ${target} °C` : `Hűtés a cél szerint halad (átlag ${avg} °C)` };
  }
  if (phase === 'kesz') {
    // Nem elég, hogy a hűtési idő letelt: a doboz levegője is legyen lent.
    const end = s.cool_end_c ?? BOX_DEFAULTS.cool_end_c;
    if (avg !== null && avg > end + 0.5) {
      return { ...base, phase: 'hutes', target: end, heater: false, fan: true,
        reason: `A hűtési idő letelt, de a doboz még ${avg} °C, hűt ${end} °C-ig` };
    }
    return { ...base, heater: false, fan: false, reason: 'Kész, kiforgatható' };
  }
  if (coldest === null) {
    return { ...base, heater: false, fan: false, reason: `Nincs friss levegőmérés (${STALE_MIN} percen belül), a fűtő biztonságból KI` };
  }
  if (hottest >= s.max_air_c + EMERGENCY_C) {
    return { ...base, heater: false, fan: true, reason: `Túlmelegedés: ${hottest} °C, szellőztet` };
  }
  // A szünet után csak 2 °C-kal a maximum alatt indul újra (1 °C-nál a ventilátoros fűtő percenként kapcsolgatott).
  if (hottest >= s.max_air_c || (!heaterWasOn && hottest > s.max_air_c - 2)) {
    return { ...base, heater: false, fan: false, reason: `A legmelegebb pont ${hottest} °C, a fűtő szünetel, amíg a hő szétterül` };
  }
  let heater = heaterWasOn;
  if (coldest <= target - s.hyst_c) heater = true;
  else if (coldest >= target + 0.5) heater = false;
  // Minimális be/ki idő: a normál termosztát-döntés csak min_cycle_min perc után válthat.
  const minMs = (s.min_cycle_min ?? BOX_DEFAULTS.min_cycle_min) * 60000;
  const since = heaterChangedAt ? now - Date.parse(heaterChangedAt) : Infinity;
  if (heater !== heaterWasOn && since < minMs) {
    const left = Math.ceil((minMs - since) / 60000);
    return { ...base, heater: heaterWasOn, fan: false,
      reason: `${heaterWasOn ? 'Fűt' : 'Nem fűt'} még kb. ${left} percig (minimális ${heaterWasOn ? 'be' : 'ki'} idő)` };
  }
  return { ...base, heater, fan: false, reason: heater ? 'Fűt (a leghidegebb pont a cél alatt)' : 'A leghidegebb pont a célon, nem fűt' };
}

/** Időre kért hűtésnél a hűtés kezdete (ms): cool_at − cool_h. */
export function coolStartMs(coolAt, s) {
  return Date.parse(coolAt) - (s.cool_h ?? BOX_DEFAULTS.cool_h) * 3600000;
}

export const PHASE_NAMES = {
  varakozas: 'Várakozás', felfutes: 'Felfűtés', tartas: 'Tartás', hutes: 'Hűtés', kesz: 'Kész',
};
