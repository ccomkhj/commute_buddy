import { DEFAULTS, haversine, decide, advice, fmtDur, fmtCountdown, lineLabel } from './logic.js';

// Transitous: free, community-run routing with realtime data (covers HVV). No key needed.
const API = 'https://api.transitous.org/api';
const HAMBURG = '53.5511,9.9937';
const REFRESH_MS = 30000;
const LOOKBACK_MIN = 10; // also ask for rides a normal walker just missed: running may still catch them
const PACES = { relaxed: 1.1, normal: 1.3, fast: 1.5 };

const $app = document.getElementById('app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const hhmm = (ms) => new Date(ms).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });

// ---------- persistent state (this device only) ----------
const store = Object.assign(
  { places: [], pace: 'normal', willRun: true, bike: false, alerts: false, lastTarget: null },
  JSON.parse(localStorage.getItem('commute-buddy') || '{}'),
);
const save = () => localStorage.setItem('commute-buddy', JSON.stringify(store));
const cfg = () => ({ ...DEFAULTS, walk: PACES[store.pace] || DEFAULTS.walk, willRun: store.willRun, bike: store.bike });
const home = () => store.places[0];

// ---------- session state ----------
let view = 'main';
let pos = null; // {lat, lon, acc, t}
let geoState = 'pending'; // pending | ok | denied
let targetId = null;
let plan = null; // {data, origin, originIsGps, targetId, at}
let fetching = false;
let fetchError = null;
let lastFetchAt = 0;
const seenStatus = new Map();

// ---------- API ----------
async function geocode(text) {
  const u = `${API}/v1/geocode?text=${encodeURIComponent(text)}&place=${HAMBURG}&placeBias=5&language=de`;
  const r = await fetch(u);
  if (!r.ok) throw new Error(`Search failed (${r.status})`);
  return (await r.json()).slice(0, 6).map((x) => {
    const area = (x.areas || []).find((a) => a.default)?.name;
    return {
      name: x.name,
      lat: x.lat,
      lon: x.lon,
      hint: [x.type === 'STOP' ? 'Stop' : null, [x.zip, area].filter(Boolean).join(' ')].filter(Boolean).join(' · '),
    };
  });
}

async function fetchPlan(origin, target) {
  const time = new Date(Date.now() - LOOKBACK_MIN * 60000).toISOString();
  const q = new URLSearchParams({
    fromPlace: `${origin.lat},${origin.lon}`,
    toPlace: `${target.lat},${target.lon}`,
    time,
    numItineraries: '12',
    directModes: store.bike ? 'WALK,BIKE' : 'WALK',
  });
  const r = await fetch(`${API}/v5/plan?${q}`);
  if (!r.ok) throw new Error(`Route lookup failed (${r.status})`);
  return r.json();
}

// ---------- where am I, where am I going ----------
const gpsUsable = () => pos && pos.acc <= 250 && Date.now() - pos.t < 5 * 60000;
const placeNear = (p, radius = 200) => (p ? store.places.find((x) => haversine(p, x) <= radius) : null);

function defaultTarget() {
  const fromUrl = new URLSearchParams(location.search).get('to');
  if (fromUrl) {
    const hit = store.places.find((p) => p.name.toLowerCase() === fromUrl.toLowerCase());
    if (hit) return hit.id;
  }
  const at = gpsUsable() ? placeNear(pos) : null;
  if (at && at !== home()) return home().id; // I'm at work → take me home
  const last = store.places.find((p) => p.id === store.lastTarget && p !== home());
  if (at === home() || !gpsUsable()) {
    // Without GPS: mornings head out, afternoons head home.
    if (!gpsUsable() && new Date().getHours() >= 14) return home().id;
    return (last || store.places[1]).id;
  }
  return (store.places.find((p) => p.id === store.lastTarget) || store.places[1]).id;
}

function currentTrip() {
  if (!targetId || !store.places.some((p) => p.id === targetId)) targetId = defaultTarget();
  const target = store.places.find((p) => p.id === targetId);
  if (gpsUsable()) return { origin: { lat: pos.lat, lon: pos.lon }, originIsGps: true, originName: placeNear(pos)?.name || 'Current location', target };
  const fallback = target === home() ? store.places.find((p) => p.id === store.lastTarget && p !== home()) || store.places[1] : home();
  return { origin: fallback, originIsGps: false, originName: fallback.name, target };
}

async function refresh(force = false) {
  if (view !== 'main' || store.places.length < 2 || fetching) return;
  if (!force && Date.now() - lastFetchAt < 8000) return;
  const trip = currentTrip();
  fetching = true;
  lastFetchAt = Date.now();
  renderShell();
  try {
    const data = await fetchPlan(trip.origin, trip.target);
    plan = { data, origin: trip.origin, originIsGps: trip.originIsGps, targetId: trip.target.id, at: Date.now() };
    fetchError = null;
  } catch (e) {
    fetchError = navigator.onLine ? e.message : 'You are offline';
  }
  fetching = false;
  renderShell();
  tick();
}

function startGeo() {
  if (!('geolocation' in navigator)) return (geoState = 'denied');
  navigator.geolocation.watchPosition(
    (p) => {
      const first = !gpsUsable();
      pos = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy, t: Date.now() };
      geoState = 'ok';
      if (first && gpsUsable()) {
        targetId = null; // re-pick direction now that I know where I am
        refresh(true);
      }
    },
    (err) => {
      if (err.code !== err.PERMISSION_DENIED) return; // timeouts are normal indoors; keep trying
      geoState = 'denied';
      pos = null;
      renderShell();
    },
    { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 },
  );
}

// ---------- alerts ----------
async function notify(title, body) {
  if (!store.alerts || !('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) await reg.showNotification(title, { body, tag: 'commute', renotify: true, icon: 'icons/icon-192.png' });
    else new Notification(title, { body, tag: 'commute' });
  } catch {}
  navigator.vibrate?.([200, 100, 200]);
}

function checkAlert(best, now, enRoute) {
  if (!best) return;
  const key = best.signature + best.depMs;
  const prev = seenStatus.get(key);
  seenStatus.set(key, best.status);
  // Only on a change I watched happen, so opening the app never buzzes.
  if (!prev || prev === best.status || best.status === 'wait') return;
  const a = advice(best, now, enRoute);
  notify(a.title, a.sub);
}

// ---------- rendering: main ----------
function badge(leg) {
  const bg = leg.routeColor ? `#${leg.routeColor}` : '#555';
  const fg = leg.routeTextColor ? `#${leg.routeTextColor}` : '#fff';
  return `<span class="badge" style="background:${esc(bg)};color:${esc(fg)}">${esc(lineLabel(leg))}</span>`;
}
const badges = (a) => a.legsTransit.map(badge).join('<span class="arrow">›</span>');
const delayHtml = (a) => (a.delayMin > 0 ? ` <span class="late">+${a.delayMin}</span>` : '');

function renderShell() {
  if (view !== 'main') return;
  const trip = currentTrip();
  const chips = store.places
    .map((p) => `<button class="chip" data-target="${esc(p.id)}" aria-pressed="${p.id === trip.target.id}">${esc(p.name)}</button>`)
    .join('');
  const banner =
    geoState === 'denied'
      ? `<div class="banner">Location is off, so I assume you start at <b>${esc(trip.originName)}</b>. Allow location for walk/run advice on the way.</div>`
      : '';
  const shell = `
    <div class="top">
      <div class="where">From <b>${esc(trip.originName)}</b> to</div>
      <button class="iconbtn" data-act="settings" aria-label="Settings">⚙︎</button>
    </div>
    <div class="chips" role="group" aria-label="Destination">${chips}</div>
    ${banner}
    <div id="live"></div>
    <div class="status">
      <span id="stamp"></span>
      <button data-act="refresh">${fetching ? 'Updating…' : 'Refresh'}</button>
    </div>`;
  if ($app.dataset.shell !== shell) {
    $app.dataset.shell = shell;
    $app.innerHTML = shell;
  }
}

function tick() {
  if (view !== 'main') return;
  renderShell();
  const $live = document.getElementById('live');
  if (!$live) return;
  const trip = currentTrip();
  const now = Date.now();
  // Re-route once I've moved noticeably (or GPS came/went) since the last lookup.
  if (plan && (plan.originIsGps !== trip.originIsGps || haversine(plan.origin, trip.origin) > 80)) refresh();
  let html;

  if (haversine(trip.origin, trip.target) < 150) {
    html = `<div class="hero none"><div class="title">You're here</div><div class="sub">Pick another destination above.</div></div>`;
  } else if (!plan || plan.targetId !== trip.target.id) {
    html = `<div class="hero none"><div class="title">${fetchError ? 'No connection' : 'Checking…'}</div><div class="sub">${esc(fetchError || 'Looking up live departures')}</div></div>`;
  } else {
    // Between refreshes, shrink the walk to each stop as GPS shows progress.
    const scale = (leg) => {
      if (!plan.originIsGps || !gpsUsable() || !leg.from) return 1;
      const then = haversine(plan.origin, leg.from);
      return then < 40 ? 1 : Math.min(1.5, haversine(pos, leg.from) / then);
    };
    const d = decide(plan.data, now, cfg(), scale);
    const enRoute = trip.originIsGps && !placeNear(pos);
    checkAlert(d.headline === 'transit' ? d.best : null, now, enRoute);
    html = heroHtml(d, now, enRoute) + optionsHtml(d, now, enRoute);
  }
  if ($live.dataset.html !== html) {
    $live.dataset.html = html;
    $live.innerHTML = html;
  }
  const $stamp = document.getElementById('stamp');
  if ($stamp) {
    const age = plan ? Math.round((now - plan.at) / 1000) : null;
    $stamp.textContent = fetchError && plan ? `${fetchError} · data ${fmtDur(age)} old` : age == null ? '' : age < 5 ? 'Live · just updated' : `Live · updated ${age}s ago`;
  }
}

function heroHtml(d, now, enRoute) {
  if (d.headline === 'walk' || d.headline === 'bike') {
    const x = d.direct[d.headline === 'walk' ? 'WALK' : 'BIKE'];
    const verb = d.headline === 'walk' ? 'Just walk' : 'Take the bike';
    const why = d.best ? `Best ride (${esc(d.best.lines.join(' › '))}) would arrive ${hhmm(d.best.arrMs)}.` : 'No useful ride right now.';
    return `<div class="hero calm"><div class="title">${verb}</div>
      <div class="sub">${fmtDur(x.secs)} door to door · arrive ${hhmm(x.arrMs)}</div>
      <div class="meta"><span>${why}</span></div></div>`;
  }
  if (!d.best) {
    return `<div class="hero none"><div class="title">Nothing soon</div><div class="sub">No catchable departures found right now.</div></div>`;
  }
  const a = d.best;
  const adv = advice(a, now, enRoute);
  const title = adv.countdown != null && adv.countdown < 600 ? `Leave in <span class="count">${fmtCountdown(adv.countdown)}</span>` : esc(adv.title);
  const next = d.groups[0].later.slice(0, 2).map((x) => hhmm(x.depMs));
  return `<div class="hero ${adv.tone}">
    <div class="title">${title}</div>
    <div class="sub">${esc(adv.sub)}</div>
    <div class="route">${badges(a)}</div>
    <div class="meta">
      <span>Departs ${hhmm(a.depMs)}${a.delayMin > 0 ? ` (+${a.delayMin} late)` : ''}${a.track ? ` · Platform ${esc(a.track)}` : ''}</span>
      <span>Arrive ${hhmm(a.arrMs)}</span>
      <span>${a.realTime ? 'Live data' : 'Timetable only'}</span>
      ${next.length ? `<span>Then ${next.join(', ')}</span>` : ''}
    </div></div>`;
}

function optionsHtml(d, now, enRoute) {
  const rows = [];
  const bestArr = d.headline === 'transit' ? d.best.arrMs : null;
  const others = d.headline === 'transit' ? d.groups.slice(1) : d.groups;
  for (const g of others.slice(0, 4)) {
    const a = g.best;
    if (bestArr != null && a.arrMs - bestArr > 30 * 60000) continue; // not a real alternative
    const adv = advice(a, now, enRoute);
    const diff = bestArr != null ? Math.round((a.arrMs - bestArr) / 60000) : null;
    const cmp = diff == null ? '' : diff > 0 ? ` · ${diff} min later` : diff < 0 ? ` · ${-diff} min earlier` : ' · same arrival';
    rows.push(`<div class="opt">
      <div class="lines">${badges(a)}</div><div class="arr">${hhmm(a.arrMs)}</div>
      <div class="detail"><span class="tag ${adv.tone}">${esc(adv.title)}</span>
        ${hhmm(a.depMs)}${delayHtml(a)} from ${esc(a.stopName)} · ${fmtDur(a.walkSecs)} walk${cmp}</div></div>`);
  }
  for (const [mode, label] of [['WALK', 'Walk all the way'], ['BIKE', 'Bike']]) {
    const x = d.direct[mode];
    if (!x || d.headline === mode.toLowerCase() || (mode === 'BIKE' && !store.bike)) continue;
    rows.push(`<div class="opt"><div class="lines">${label}</div><div class="arr">${hhmm(x.arrMs)}</div>
      <div class="detail">${fmtDur(x.secs)} · ${(x.dist / 1000).toFixed(1)} km</div></div>`);
  }
  let out = rows.length ? `<h2>Other options</h2><div class="card">${rows.join('')}</div>` : '';
  if (d.cancelled.length) {
    const c = d.cancelled[0];
    out += `<p class="small muted" style="margin:10px 4px">Cancelled: ${esc(c.lines[0])} at ${hhmm(c.depMs)} from ${esc(c.stopName)}</p>`;
  }
  return out;
}

// ---------- rendering: place picker (setup + settings) ----------
function pickerHtml(title, intro, askName, canCancel) {
  return `
    <h1>${esc(title)}</h1><p class="muted">${esc(intro)}</p>
    ${askName ? `<div class="field"><label for="pname">Name</label><input id="pname" type="text" value="${esc(askName)}" autocomplete="off"></div>` : ''}
    <div class="field"><label for="q">Address or stop</label>
      <input id="q" type="search" placeholder="e.g. Jungfernstieg or Hoheluftchaussee 95" autocomplete="off" autocorrect="off">
      <div id="results" class="results card" hidden></div>
    </div>
    <button class="btn secondary" data-act="use-here">Use my current location</button>
    ${canCancel ? '<button class="btn secondary" data-act="back">Cancel</button>' : ''}
    <p id="pmsg" class="small muted"></p>`;
}

let pickerDone = null;
let searchTimer = null;
let searchSeq = 0;
function showPicker(title, intro, askName, canCancel, done) {
  view = 'picker';
  pickerDone = (place) => {
    const name = askName ? document.getElementById('pname').value.trim() || askName : 'Home';
    done({ id: crypto.randomUUID(), name, lat: place.lat, lon: place.lon, label: place.name });
  };
  delete $app.dataset.shell;
  $app.innerHTML = pickerHtml(title, intro, askName, canCancel);
  document.getElementById('q').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    const text = e.target.value.trim();
    const $r = document.getElementById('results');
    if (text.length < 3) return ($r.hidden = true);
    searchTimer = setTimeout(async () => {
      const seq = ++searchSeq;
      try {
        const hits = await geocode(text);
        if (seq !== searchSeq || view !== 'picker') return;
        $r.hidden = false;
        $r.innerHTML = hits.length
          ? hits.map((h, i) => `<button data-hit="${i}"><div class="n">${esc(h.name)}</div><div class="small muted">${esc(h.hint)}</div></button>`).join('')
          : '<div class="row muted">No match</div>';
        $r.hits = hits;
      } catch (err) {
        document.getElementById('pmsg').textContent = err.message;
      }
    }, 350);
  });
}

function setupFlow() {
  if (!store.places.length) {
    showPicker('Where do you live?', 'Saved only on this device. Used as your starting point.', null, false, (p) => {
      store.places.push(p);
      save();
      setupFlow();
    });
  } else if (store.places.length < 2) {
    showPicker('Where do you commute to?', 'Your work, university, gym… You can add more later.', 'Work', false, (p) => {
      store.places.push(p);
      save();
      showMain();
    });
  } else showMain();
}

// ---------- rendering: settings ----------
function showSettings() {
  view = 'settings';
  delete $app.dataset.shell;
  const seg = (key, opts) =>
    `<div class="seg">${opts.map(([v, l]) => `<button data-set="${key}" data-val="${v}" aria-pressed="${String(store[key]) === v}">${l}</button>`).join('')}</div>`;
  const places = store.places
    .map((p, i) => `<div class="row"><div><div class="name">${esc(p.name)}</div><div class="small muted">${esc(p.label)}</div></div>
      ${i === 0 ? '<button class="del" data-act="move-home" style="color:var(--accent)">Change</button>' : store.places.length > 2 ? `<button class="del" data-del="${esc(p.id)}">Remove</button>` : ''}</div>`)
    .join('');
  const alertState = !('Notification' in window) ? 'Not supported in this browser' : store.alerts && Notification.permission === 'granted' ? 'On' : 'Off';
  const link = `${location.origin}${location.pathname}`;
  $app.innerHTML = `
    <div class="top"><h1>Settings</h1><button class="iconbtn" data-act="back" aria-label="Close">✕</button></div>
    <h2>Places</h2><div class="card">${places}</div>
    <button class="btn secondary" data-act="add-place">Add a destination</button>
    <h2>How you move</h2>
    <div class="card">
      <div class="row"><div class="name">Walking pace</div>${seg('pace', [['relaxed', 'Relaxed'], ['normal', 'Normal'], ['fast', 'Fast']])}</div>
      <div class="row"><div><div class="name">Suggest running</div><div class="small muted">Off: only show what a fast walk catches</div></div>${seg('willRun', [['true', 'Yes'], ['false', 'No']])}</div>
      <div class="row"><div class="name">I have a bike</div>${seg('bike', [['true', 'Yes'], ['false', 'No']])}</div>
    </div>
    <h2>Leave-now alerts</h2>
    <div class="card"><div class="row"><div><div class="name">Notify when it's time to go</div>
      <div class="small muted">Works while the app is open or in the background tab. ${alertState}</div></div>
      <button class="chip" data-act="alerts">${alertState === 'On' ? 'Turn off' : 'Turn on'}</button></div></div>
    <h2>Make it proactive on iPhone</h2>
    <div class="card" style="padding:12px 16px"><ol class="steps small">
      <li>Shortcuts app → Automation → <b>+</b> → <b>Time of Day</b> (e.g. 07:30, weekdays) or <b>Leave</b> → Home.</li>
      <li>Choose <b>Run Immediately</b>, add action <b>Open URLs</b>.</li>
      <li>Paste <code>${esc(link)}</code> — add <code>?to=Work</code> to force a destination.</li>
    </ol><p class="small muted">Your phone then opens the answer before you ask.</p></div>
    <p class="small muted" style="margin-top:22px;text-align:center">Routing and live data by <a href="https://transitous.org" style="color:inherit">Transitous</a> (open data, incl. HVV). Your places stay on this device; coordinates are sent to Transitous only to look up routes.</p>`;
}

function showMain() {
  view = 'main';
  delete $app.dataset.shell;
  renderShell();
  tick();
  refresh(true);
}

// ---------- events ----------
$app.addEventListener('click', async (e) => {
  const t = e.target.closest('button');
  if (!t) return;
  const act = t.dataset.act;
  if (t.dataset.target) {
    targetId = t.dataset.target;
    if (store.places.find((p) => p.id === targetId) !== home()) store.lastTarget = targetId;
    save();
    renderShell();
    tick();
    refresh(true);
  } else if (t.dataset.hit != null) {
    pickerDone(document.getElementById('results').hits[+t.dataset.hit]);
  } else if (act === 'use-here') {
    const $m = document.getElementById('pmsg');
    if (gpsUsable()) return pickerDone({ lat: pos.lat, lon: pos.lon, name: 'Saved from current location' });
    $m.textContent = 'Locating…';
    navigator.geolocation?.getCurrentPosition(
      (p) => pickerDone({ lat: p.coords.latitude, lon: p.coords.longitude, name: 'Saved from current location' }),
      () => ($m.textContent = 'Could not get your location — search for the address instead.'),
      { enableHighAccuracy: true, timeout: 15000 },
    );
  } else if (act === 'settings') showSettings();
  else if (act === 'back') (store.places.length < 2 ? setupFlow : showMain)();
  else if (act === 'refresh') refresh(true);
  else if (act === 'add-place')
    showPicker('Add a destination', 'Search for an address or a stop.', 'Gym', true, (p) => {
      store.places.push(p);
      save();
      showSettings();
    });
  else if (act === 'move-home')
    showPicker('Where do you live?', 'Saved only on this device.', null, true, (p) => {
      store.places[0] = p;
      save();
      showSettings();
    });
  else if (t.dataset.del) {
    store.places = store.places.filter((p) => p.id !== t.dataset.del);
    save();
    showSettings();
  } else if (t.dataset.set) {
    const v = t.dataset.val;
    store[t.dataset.set] = v === 'true' ? true : v === 'false' ? false : v;
    save();
    plan = null;
    showSettings();
  } else if (act === 'alerts') {
    if (store.alerts && Notification.permission === 'granted') store.alerts = false;
    else if ('Notification' in window) store.alerts = (await Notification.requestPermission()) === 'granted';
    save();
    showSettings();
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    targetId = null; // a new look is a new question: re-pick direction
    renderShell();
    refresh(true);
    keepAwake();
  }
});
setInterval(tick, 1000);
setInterval(() => {
  // Keep refreshing in a background tab only if alerts need it.
  if (document.visibilityState === 'visible' || store.alerts) refresh();
}, REFRESH_MS);

async function keepAwake() {
  try {
    await navigator.wakeLock?.request('screen');
  } catch {}
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
startGeo();
keepAwake();
setupFlow();
