// Pure decision logic: no DOM, no network. Tested by test/logic.test.mjs.

export const DEFAULTS = {
  walk: 1.3, // m/s, comfortable walking pace (~4.7 km/h)
  run: 2.8, // m/s, a jog you can keep up with a bag (~10 km/h)
  willRun: true,
  bike: false,
};

const RAIL = new Set(['SUBWAY', 'SUBURBAN', 'RAIL', 'REGIONAL_RAIL', 'REGIONAL_FAST_RAIL', 'LONG_DISTANCE', 'HIGHSPEED_RAIL', 'METRO']);
const SELF_POWERED = new Set(['WALK', 'BIKE', 'CAR', 'RENTAL']);

export function haversine(a, b) {
  const R = 6371000;
  const toRad = (x) => (x * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

export function modeWord(mode) {
  if (mode === 'BUS' || mode === 'COACH') return 'Bus';
  if (mode === 'FERRY') return 'Ferry';
  if (mode === 'TRAM') return 'Tram';
  return ''; // U1 / S3 / RE7 already say what they are
}

export function lineLabel(leg) {
  const name = leg.displayName || leg.routeShortName || leg.mode;
  const word = modeWord(leg.mode);
  return word ? `${word} ${name}` : name;
}

/**
 * Judge one itinerary: can I still catch its first vehicle, and at what pace?
 * distScale (number, or fn of the first transit leg) shrinks the walk to the
 * first stop as live GPS shows progress between API refreshes.
 */
export function assess(itin, nowMs, cfg = DEFAULTS, distScale = 1) {
  const legs = itin.legs || [];
  const firstIdx = legs.findIndex((l) => !SELF_POWERED.has(l.mode));
  if (firstIdx < 0) return null;
  const first = legs[firstIdx];
  const transit = legs.filter((l) => !SELF_POWERED.has(l.mode));
  const scale = typeof distScale === 'function' ? distScale(first) : distScale;
  const walkDist = legs.slice(0, firstIdx).reduce((s, l) => s + (l.distance || 0), 0) * scale;

  const depMs = Date.parse(first.startTime);
  const delayMin = Math.round((depMs - Date.parse(first.scheduledStartTime || first.startTime)) / 60000);
  // Time to get from the street onto the vehicle.
  const buffer = walkDist === 0 ? 0 : RAIL.has(first.mode) ? 60 : 20;
  const secs = (depMs - nowMs) / 1000 - buffer;
  const brisk = cfg.walk * 1.3;
  const walkSecs = walkDist / cfg.walk;

  let status;
  let slack = 0; // seconds I can still wait before leaving at normal pace
  if (transit.some((l) => l.cancelled) || first.from?.cancelled) status = 'cancelled';
  else if (secs < walkDist / cfg.run || secs < -buffer) status = 'gone';
  else if (secs < walkDist / brisk) status = 'run';
  else if (secs < walkSecs) status = 'hurry';
  else {
    slack = secs - walkSecs;
    status = slack > 75 ? 'wait' : 'go';
  }

  const arrMs = Date.parse(itin.endTime);
  const transfers = transit.length - 1;
  const penaltyMin = (status === 'run' ? 5 : status === 'hurry' ? 1.5 : 0) + transfers * 2;

  return {
    itin,
    status,
    slack,
    walkDist,
    walkSecs,
    depMs,
    arrMs,
    delayMin,
    realTime: !!first.realTime,
    transfers,
    first,
    stopName: first.from?.name || '',
    stop: first.from ? { lat: first.from.lat, lon: first.from.lon } : null,
    track: first.from?.track || '',
    lines: transit.map(lineLabel),
    legsTransit: transit,
    signature: transit.map((l) => l.displayName || l.routeShortName).join('>') + '@' + (first.from?.name || ''),
    score: arrMs + penaltyMin * 60000,
    usable: status !== 'gone' && status !== 'cancelled' && (status !== 'run' || cfg.willRun),
  };
}

/**
 * Turn an API plan response into: the one thing to do now, plus the
 * best instance of every other distinct route for comparison.
 */
export function decide(plan, nowMs, cfg = DEFAULTS, distScale = 1) {
  const all = (plan.itineraries || []).map((it) => assess(it, nowMs, cfg, distScale)).filter(Boolean);
  const usable = all.filter((a) => a.usable).sort((a, b) => a.score - b.score);

  const groups = [];
  for (const a of usable) {
    let g = groups.find((x) => x.signature === a.signature);
    if (!g) groups.push((g = { signature: a.signature, best: a, later: [] }));
    else g.later.push(a);
  }
  for (const g of groups) g.later.sort((a, b) => a.depMs - b.depMs);

  const direct = {};
  for (const d of plan.direct || []) {
    const mode = d.legs?.[0]?.mode;
    if (mode === 'WALK' || mode === 'BIKE') {
      const dist = d.legs.reduce((s, l) => s + (l.distance || 0), 0);
      // Walk at my own pace; trust the router for cycling.
      const secs = mode === 'WALK' && dist ? dist / cfg.walk : d.duration;
      direct[mode] = { mode, secs, dist, arrMs: nowMs + secs * 1000 };
    }
  }

  const best = groups[0]?.best || null;
  let headline = best ? 'transit' : null;
  // Walking the whole way wins if it is about as fast as the best ride.
  if (direct.WALK && (!best || direct.WALK.arrMs <= best.arrMs + 2 * 60000)) headline = 'walk';
  else if (cfg.bike && direct.BIKE && (!best || direct.BIKE.arrMs <= best.arrMs - 3 * 60000)) headline = 'bike';
  if (!headline && cfg.bike && direct.BIKE) headline = 'bike';

  const missed = all.filter((a) => a.status === 'gone' && a.depMs > nowMs - 60000).length;
  return { headline, best, groups, direct, missed, cancelled: all.filter((a) => a.status === 'cancelled') };
}

export function fmtDur(secs) {
  const m = Math.max(0, Math.round(secs / 60));
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

export function fmtCountdown(secs) {
  const s = Math.max(0, Math.floor(secs));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Words for the big card. enRoute = I'm already out on the street. */
export function advice(a, nowMs, enRoute) {
  const line = a.lines[0];
  const stop = a.stopName;
  const leavesIn = (a.depMs - nowMs) / 1000;
  const walk = a.walkDist > 30 ? `${fmtDur(a.walkSecs)} walk to ${stop}` : `at ${stop}`;
  switch (a.status) {
    case 'wait':
      return enRoute
        ? { tone: 'calm', title: 'No rush — stroll', sub: `${fmtDur(a.slack)} to spare for ${line} · ${walk}` }
        : { tone: 'calm', title: `Leave in ${fmtDur(a.slack)}`, countdown: a.slack, sub: `Then a normal ${walk} for ${line}` };
    case 'go':
      return { tone: 'go', title: enRoute ? 'Keep walking — on time' : 'Leave now', sub: `Normal pace · ${walk} for ${line}` };
    case 'hurry':
      return { tone: 'hurry', title: 'Walk fast', sub: `${line} leaves ${stop} in ${fmtDur(leavesIn)} — brisk pace makes it` };
    case 'run':
      return { tone: 'run', title: 'Run!', sub: `${line} leaves ${stop} in ${fmtCountdown(leavesIn)} — only a jog catches it` };
    default:
      return { tone: 'calm', title: '—', sub: '' };
  }
}
