'use strict';
/* Site Record: site photo and video log with time, GPS, address, weather,
   voice notes, filing suggestions and Excel export. All data stays on the device
   (IndexedDB). Network is only used for address lookup (OpenStreetMap Nominatim),
   weather (Open-Meteo) and, if the user adds a key, OpenAI transcription. */
const VERSION = '1.3.0';
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const p2 = n => String(n).padStart(2, '0');
const ymdLocal = d => d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
const fmtDate = d => p2(d.getDate()) + '/' + p2(d.getMonth() + 1) + '/' + d.getFullYear();
const fmtTime = d => p2(d.getHours()) + ':' + p2(d.getMinutes());
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const tzName = d => { try { return new Intl.DateTimeFormat('en-AU', { timeZoneName: 'short' }).formatToParts(d).find(p => p.type === 'timeZoneName').value; } catch { return ''; } };
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const VID_PH = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" fill="#1d3452"/><path d="M9 7l8 5-8 5z" fill="#ffaa00"/></svg>');

/* ---------------- storage ---------------- */
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('siterecord', 1);
      r.onupgradeneeded = () => { const d = r.result; d.createObjectStore('items', { keyPath: 'id' }); d.createObjectStore('blobs', { keyPath: 'id' }); d.createObjectStore('kv', { keyPath: 'k' }); };
      r.onsuccess = () => { this.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  tx(store, mode, fn) {
    return new Promise((res, rej) => {
      const t = this.db.transaction(store, mode); const s = t.objectStore(store); let out; const r = fn(s);
      if (r) r.onsuccess = () => { out = r.result; };
      t.oncomplete = () => res(out); t.onerror = t.onabort = () => rej(t.error || new Error('Storage error'));
    });
  },
  get(s, k) { return this.tx(s, 'readonly', st => st.get(k)); },
  put(s, v) { return this.tx(s, 'readwrite', st => st.put(v)); },
  del(s, k) { return this.tx(s, 'readwrite', st => st.delete(k)); },
  all(s) { return this.tx(s, 'readonly', st => st.getAll()); }
};
const getBlob = async id => id ? (await DB.get('blobs', id))?.blob || null : null;

const S = { settings: {}, projects: [], lists: {}, items: [], pos: null, posErr: null, wx: null, cur: null, lastAuto: null };
const DEF_SETTINGS = { name: '', live: true, keepAudio: true, autoMic: false, key: '', model: 'gpt-4o-mini-transcribe', prompt: '', siteLoc: '', projectId: null, autoProject: true, recentLocs: [], recentResp: [], firstRun: true, aKey: '', aModel: 'claude-opus-5-5', autoAI: true,
  dueDays: { 'Make safe': 0, 'Rectify defect': 7, 'Complete works': '', 'Submit notice': '', 'Submit claim': '', 'Respond to RFI': '', 'Inspection': '', 'Other': '' } };

function parseList(lines) {
  return lines.map(l => {
    const i = l.indexOf(':');
    const name = (i > 0 ? l.slice(0, i) : l).trim();
    const kw = (i > 0 ? l.slice(i + 1) : '').split(',').map(s => s.trim().replace(/^"|"$/g, '').toLowerCase()).filter(Boolean);
    return { name, kw };
  }).filter(x => x.name);
}
const listToText = arr => arr.map(x => x.name + (x.kw.length ? ': ' + x.kw.join(', ') : '')).join('\n');
const defaultLists = () => ({ trades: parseList(SR_DEFAULTS.trades), categories: parseList(SR_DEFAULTS.categories), safety: parseList(SR_DEFAULTS.safety) });

// Bring new default keywords into lists saved by an older version, keeping the user's own edits.
function mergeDefaultLists() {
  const d = defaultLists(); const rmv = SR_DEFAULTS.kwRemoved || {};
  for (const key of ['categories', 'trades', 'safety']) {
    const cur = S.lists[key] || (S.lists[key] = []);
    for (const e of d[key]) {
      const m = cur.find(x => x.name === e.name);
      if (!m) continue;
      const drop = (rmv[key] || {})[e.name] || [];
      m.kw = [...new Set([...m.kw.filter(k => !drop.includes(k)), ...e.kw])];
    }
  }
}
const saveSettings = () => DB.put('kv', { k: 'settings', v: S.settings });
const saveProjects = () => DB.put('kv', { k: 'projects', v: S.projects });
const saveLists = () => DB.put('kv', { k: 'lists', v: S.lists });
async function saveItem(it) { it.updatedAt = new Date().toISOString(); await DB.put('items', it); }
const curProj = () => S.projects.find(p => p.id === S.settings.projectId) || S.projects[0];
const projById = id => S.projects.find(p => p.id === id);

async function load() {
  await DB.open();
  S.settings = Object.assign({}, DEF_SETTINGS, (await DB.get('kv', 'settings'))?.v || {});
  S.projects = (await DB.get('kv', 'projects'))?.v || [];
  S.lists = (await DB.get('kv', 'lists'))?.v || defaultLists();
  if ((S.settings.listsVer || 1) < SR_DEFAULTS.listsVersion) { mergeDefaultLists(); S.settings.listsVer = SR_DEFAULTS.listsVersion; await saveLists(); await saveSettings(); }
  if (!S.projects.length) {
    S.projects = [{ id: uid(), name: 'My project', code: 'P1', address: '', lat: null, lon: null, radius: 500, seq: 0, programme: SR_DEFAULTS.sampleProgramme.map(a => ({ ...a, start: '', finish: '', kw: [], sample: true })) }];
    S.settings.projectId = S.projects[0].id;
    await saveProjects(); await saveSettings();
  }
  S.items = (await DB.all('items')).sort((a, b) => b.takenAt.localeCompare(a.takenAt));
  S.items.forEach(migrateItem);
  S.settings.dueDays = Object.assign({}, DEF_SETTINGS.dueDays, S.settings.dueDays || {});
}

/* ---------------- UI helpers ---------------- */
let toastT;
function toast(msg, ms = 2600) { const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, ms); }
let dlgResolve = null;
function dialog(title, bodyHTML, buttons) {
  return new Promise(res => {
    $('dlgTitle').textContent = title; $('dlgBody').innerHTML = bodyHTML;
    const bb = $('dlgBtns'); bb.innerHTML = '';
    const close = v => { $('dlg').hidden = true; dlgResolve = null; res(v); };
    dlgResolve = close;
    buttons.forEach(b => {
      const e = document.createElement('button'); e.className = 'btn ' + (b.cls || ''); e.textContent = b.label;
      e.onclick = () => { if (b.validate && !b.validate()) return; close(b.value); };
      bb.appendChild(e);
    });
    $('dlg').hidden = false;
  });
}
$('dlgBody').addEventListener('click', e => { const t = e.target.closest('[data-val]'); if (t && dlgResolve) dlgResolve(t.dataset.val); });
const confirmDlg = (title, msg, ok = 'OK', cls = 'primary') => dialog(title, `<p>${esc(msg)}</p>`, [{ label: 'Cancel', value: false }, { label: ok, value: true, cls }]);
const opt = (v, label, sel) => `<option value="${esc(v)}"${sel ? ' selected' : ''}>${esc(label ?? v)}</option>`;
const fmtMB = b => (b / 1048576).toFixed(b > 1e8 ? 0 : 1) + ' MB';

/* ---------------- GPS ---------------- */
function startGPS() {
  if (!('geolocation' in navigator)) { S.posErr = { code: 0 }; renderGps(); return; }
  navigator.geolocation.watchPosition(p => {
    S.pos = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy, alt: p.coords.altitude, at: Date.now() };
    S.posErr = null; renderGps(); autoProject(); maybeWx();
  }, e => { S.posErr = e; renderGps(); }, { enableHighAccuracy: true, maximumAge: 10000, timeout: 30000 });
  setInterval(renderGps, 15000);
}
function getFix() {
  if (S.pos && Date.now() - S.pos.at < 60000) return Promise.resolve(S.pos);
  return new Promise(res => {
    if (!navigator.geolocation) return res(null);
    navigator.geolocation.getCurrentPosition(p => {
      S.pos = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy, alt: p.coords.altitude, at: Date.now() }; res(S.pos);
    }, () => res(S.pos && Date.now() - S.pos.at < 600000 ? S.pos : null), { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 });
  });
}
function renderGps() {
  const c = $('gpsChip');
  if (S.pos) {
    const age = (Date.now() - S.pos.at) / 1000;
    c.textContent = 'GPS ±' + Math.round(S.pos.acc) + 'm' + (age > 90 ? ' (old)' : '');
    c.className = 'chip ' + (S.pos.acc <= 50 && age < 90 ? 'ok' : 'warn');
  } else if (S.posErr) { c.textContent = S.posErr.code === 1 ? 'GPS blocked' : 'No GPS'; c.className = 'chip off'; }
  else { c.textContent = 'GPS …'; c.className = 'chip'; }
}
function distM(a, b, c, d) { const R = 6371000, r = x => x * Math.PI / 180; const x = Math.sin(r(c - a) / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(r(d - b) / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(x)); }
function autoProject() {
  if (!S.settings.autoProject || !S.pos || S.pos.acc > 300) return;
  let best = null, bd = Infinity;
  for (const p of S.projects) if (p.lat != null) { const d = distM(S.pos.lat, S.pos.lon, p.lat, p.lon); if (d <= (p.radius || 500) && d < bd) { bd = d; best = p; } }
  if (best && best.id !== S.settings.projectId && best.id !== S.lastAuto) {
    S.lastAuto = best.id; S.settings.projectId = best.id; saveSettings(); renderAll(); toast('On site at ' + best.name + ', switched project');
  } else if (best) S.lastAuto = best.id;
}

/* ---------------- network: weather, address ---------------- */
async function fetchJSON(url, ms = 12000) {
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), ms);
  try { const r = await fetch(url, { signal: ac.signal }); if (!r.ok) throw new Error('HTTP ' + r.status); return await r.json(); } finally { clearTimeout(t); }
}
const WMO = { 0: 'Clear', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast', 45: 'Fog', 48: 'Rime fog', 51: 'Light drizzle', 53: 'Drizzle', 55: 'Heavy drizzle', 56: 'Freezing drizzle', 57: 'Freezing drizzle', 61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain', 67: 'Freezing rain', 71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow grains', 80: 'Light showers', 81: 'Showers', 82: 'Violent showers', 85: 'Snow showers', 86: 'Heavy snow showers', 95: 'Thunderstorm', 96: 'Thunderstorm with hail', 99: 'Thunderstorm with heavy hail' };
const HV = 'temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m';
const compass = d => d == null ? '' : ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'][Math.round(d / 22.5) % 16];
const r1 = x => x == null || isNaN(x) ? null : Math.round(x * 10) / 10;
async function fetchWeather(lat, lon, when) {
  const d = new Date(when); const D = ymdLocal(d); const ageMin = (Date.now() - d) / 60000;
  const host = ageMin > 80 * 1440 ? 'https://archive-api.open-meteo.com/v1/archive' : 'https://api.open-meteo.com/v1/forecast';
  const base = `latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}&timezone=auto&wind_speed_unit=kmh`;
  const j = await fetchJSON(`${host}?${base}&hourly=${HV}&start_date=${D}&end_date=${D}`);
  const H = j.hourly; const sl = new Date(d.getTime() + (j.utc_offset_seconds || 0) * 1000);
  let i = H.time.indexOf(sl.toISOString().slice(0, 13) + ':00'); if (i < 0) i = Math.min(H.time.length - 1, sl.getUTCHours());
  let rain = 0; for (let k = 0; k <= i; k++) rain += H.precipitation[k] || 0;
  const temps = H.temperature_2m.filter(x => x != null);
  const w = { temp: r1(H.temperature_2m[i]), feels: r1(H.apparent_temperature[i]), rh: H.relative_humidity_2m[i], precip: r1(H.precipitation[i]), code: H.weather_code[i], wind: r1(H.wind_speed_10m[i]), windDir: compass(H.wind_direction_10m[i]), gust: r1(H.wind_gusts_10m[i]), rainToday: r1(rain), tmax: temps.length ? r1(Math.max(...temps)) : null, tmin: temps.length ? r1(Math.min(...temps)) : null, src: 'Open-Meteo hourly ' + H.time[i] };
  if (ageMin < 30) {
    try {
      const c = (await fetchJSON(`https://api.open-meteo.com/v1/forecast?${base}&current=${HV}`)).current;
      Object.assign(w, { temp: r1(c.temperature_2m), feels: r1(c.apparent_temperature), rh: c.relative_humidity_2m, precip: r1(c.precipitation), code: c.weather_code, wind: r1(c.wind_speed_10m), windDir: compass(c.wind_direction_10m), gust: r1(c.wind_gusts_10m), src: 'Open-Meteo current ' + c.time });
    } catch { /* hourly is fine */ }
  }
  w.desc = WMO[w.code] ?? '';
  return w;
}
const wxLine = w => w ? [w.temp != null ? w.temp + '°C' : '', w.desc, w.wind != null ? `wind ${w.wind} km/h ${w.windDir}` : '', w.rainToday != null ? `rain today ${w.rainToday} mm` : ''].filter(Boolean).join(', ') : '';
async function maybeWx() {
  if (!navigator.onLine || !S.pos) return;
  if (S.wx && Date.now() - S.wx.at < 15 * 60000) return;
  S.wx = { at: Date.now() };
  try { const w = await fetchWeather(S.pos.lat, S.pos.lon, Date.now()); S.wx = { at: Date.now(), w }; $('wxChip').textContent = Math.round(w.temp) + '° ' + w.desc; }
  catch { S.wx = { at: Date.now() - 13 * 60000 }; }
}
const STATES = { 'New South Wales': 'NSW', 'Victoria': 'VIC', 'Queensland': 'QLD', 'Western Australia': 'WA', 'South Australia': 'SA', 'Tasmania': 'TAS', 'Australian Capital Territory': 'ACT', 'Northern Territory': 'NT' };
let lastNom = 0;
async function revGeo(lat, lon) {
  const k = 'geo:' + lat.toFixed(4) + ',' + lon.toFixed(4);
  try { const c = localStorage.getItem(k); if (c) return JSON.parse(c); } catch { }
  let out;
  try {
    const wait = lastNom + 1100 - Date.now(); if (wait > 0) await sleep(wait); lastNom = Date.now();
    const j = await fetchJSON(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat.toFixed(6)}&lon=${lon.toFixed(6)}&zoom=18&addressdetails=1&accept-language=en`);
    const a = j.address || {};
    const street = [a.house_number, a.road || a.pedestrian || a.footway || a.construction].filter(Boolean).join(' ');
    const loc = a.suburb || a.town || a.village || a.city_district || a.city || '';
    const st = STATES[a.state] || a.state || '';
    out = { address: [street, [loc, st, a.postcode].filter(Boolean).join(' ')].filter(Boolean).join(', ') || j.display_name || '', suburb: loc };
  } catch {
    const j = await fetchJSON(`https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lon}&localityLanguage=en`);
    out = { address: [j.locality, (j.principalSubdivisionCode || '').split('-')[1], j.postcode].filter(Boolean).join(' '), suburb: j.locality || '' };
  }
  if (out.address) try { localStorage.setItem(k, JSON.stringify(out)); } catch { }
  return out;
}
async function enrichItem(it) {
  if (!navigator.onLine || it.lat == null) return;
  let ch = false;
  if (!it.address) { try { Object.assign(it, await revGeo(it.lat, it.lon)); ch = true; } catch { } }
  if (!it.weather) { try { it.weather = await fetchWeather(it.lat, it.lon, it.takenAt); ch = true; } catch { } }
  if (ch) { await saveItem(it); if (S.cur === it) renderStamp(); }
}
let enriching = false;
async function enrichAll(manual) {
  if (enriching) return; if (!navigator.onLine) { if (manual) toast('No internet connection right now'); return; }
  enriching = true; let n = 0;
  try {
    for (const it of S.items) if (it.lat != null && (!it.address || !it.weather)) { await enrichItem(it); n++; }
    await transcribeAll();
  } finally { enriching = false; }
  if (manual) toast(n ? `Checked ${n} records` : 'Nothing missing');
  renderLists();
}

/* ---------------- EXIF (library photos) ---------------- */
async function readExif(file) {
  const buf = await file.slice(0, 256 * 1024).arrayBuffer(); const v = new DataView(buf);
  if (v.byteLength < 4 || v.getUint16(0) !== 0xFFD8) return null;
  let o = 2;
  while (o < v.byteLength - 10) {
    const m = v.getUint16(o);
    if ((m & 0xFF00) !== 0xFF00) break;
    if (m === 0xFFE1 && v.getUint32(o + 4) === 0x45786966) return parseTiff(v, o + 10);
    o += 2 + v.getUint16(o + 2);
  }
  return null;
}
function parseTiff(v, t) {
  const le = v.getUint16(t) === 0x4949; const u16 = o => v.getUint16(o, le), u32 = o => v.getUint32(o, le);
  const ifd = off => { const n = u16(t + off); const tags = {}; for (let i = 0; i < n; i++) { const e = t + off + 2 + i * 12; tags[u16(e)] = { type: u16(e + 2), count: u32(e + 4), vo: e + 8 }; } return tags; };
  const val = tg => {
    if (!tg) return null; const { type, count, vo } = tg; const size = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 }[type] || 1;
    const p = size * count > 4 ? t + u32(vo) : vo;
    if (type === 2) { let s = ''; for (let i = 0; i < count - 1; i++) s += String.fromCharCode(v.getUint8(p + i)); return s; }
    if (type === 5) { const a = []; for (let i = 0; i < count; i++) a.push(u32(p + i * 8) / (u32(p + i * 8 + 4) || 1)); return a; }
    if (type === 3) return u16(p); if (type === 4) return u32(p); if (type === 1 || type === 7) return v.getUint8(p); return null;
  };
  const out = {};
  try {
    const i0 = ifd(u32(t + 4));
    const exOff = val(i0[0x8769]);
    const ex = exOff ? ifd(exOff) : {};
    const dt = val(ex[0x9003]) || val(i0[0x0132]); const off = val(ex[0x9011]);
    const m = dt && dt.match(/(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
    if (m) out.date = off && /^[+-]\d{2}:\d{2}$/.test(off) ? new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${off}`) : new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    const gOff = val(i0[0x8825]);
    if (gOff) {
      const g = ifd(gOff); const la = val(g[2]), lo = val(g[4]);
      if (la && lo && (la[0] || lo[0])) {
        const dms = a => a[0] + a[1] / 60 + a[2] / 3600;
        out.lat = dms(la) * (val(g[1]) === 'S' ? -1 : 1); out.lon = dms(lo) * (val(g[3]) === 'W' ? -1 : 1);
        const al = val(g[6]); if (al) out.alt = Math.round(al[0] * (val(g[5]) === 1 ? -1 : 1));
      }
    }
  } catch { }
  return out;
}

/* ---------------- thumbnails ---------------- */
async function imageThumb(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image(); img.src = url; await img.decode();
    const W = img.naturalWidth, H = img.naturalHeight, s = 240 / Math.max(W, H);
    const c = document.createElement('canvas'); c.width = Math.round(W * s); c.height = Math.round(H * s);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return { url: c.toDataURL('image/jpeg', 0.72), w: W, h: H };
  } finally { URL.revokeObjectURL(url); }
}
function videoThumb(file) {
  return new Promise((res, rej) => {
    const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.preload = 'auto';
    const url = URL.createObjectURL(file); let done = false;
    const fin = r => { if (done) return; done = true; try { v.pause(); } catch { } v.removeAttribute('src'); v.load(); URL.revokeObjectURL(url); r ? res(r) : rej(new Error('no thumb')); };
    v.onloadedmetadata = () => { try { v.currentTime = Math.min(0.5, (v.duration || 1) / 2); } catch { } };
    v.onseeked = () => {
      try {
        const s = 240 / Math.max(v.videoWidth, v.videoHeight); const c = document.createElement('canvas');
        c.width = Math.round(v.videoWidth * s); c.height = Math.round(v.videoHeight * s);
        c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
        fin({ url: c.toDataURL('image/jpeg', 0.72), w: v.videoWidth, h: v.videoHeight, dur: v.duration });
      } catch { fin({ url: VID_PH, dur: v.duration }); }
    };
    v.onerror = () => fin(null);
    setTimeout(() => fin(isFinite(v.duration) && v.duration ? { url: VID_PH, dur: v.duration } : { url: VID_PH }), 6000);
    v.src = url; v.load();
  });
}

/* ---------------- capture ---------------- */
function applyFix(it, f) {
  const age = Math.round((Date.now() - f.at) / 1000);
  it.lat = f.lat; it.lon = f.lon; it.acc = Math.round(f.acc); it.alt = f.alt != null ? Math.round(f.alt) : null;
  it.gpsSource = 'Phone GPS' + (age > 30 ? ` (fix ${age}s before photo)` : '');
}
async function createItem(file, source) {
  const now = Date.now();
  const isVid = (file.type || '').startsWith('video') || /\.(mov|mp4|m4v|webm|3gp)$/i.test(file.name);
  const p = curProj(); p.seq = (p.seq || 0) + 1; await saveProjects();
  const it = {
    id: uid(), projectId: p.id, seq: p.seq, ref: (p.code || 'P') + '-' + String(p.seq).padStart(4, '0'),
    kind: isVid ? 'video' : 'photo', mime: file.type || (isVid ? 'video/quicktime' : 'image/jpeg'), origName: file.name || '', size: file.size,
    createdAt: new Date(now).toISOString(), takenAt: null, timeSource: '', tzName: '', lat: null, lon: null, acc: null, alt: null, gpsSource: '',
    address: '', suburb: '', weather: null, note: '', voices: [], category: '', trade: '', activityId: '', activityName: '', safety: '',
    priority: '', status: 'Record', resp: '', siteLoc: S.settings.siteLoc || '', siteLocBase: S.settings.siteLoc || '', manual: {}, auto: {}, recordedBy: S.settings.name || '',
    exported: null, mediaId: uid(), thumb: '', source,
    categories: [], trades: [], annos: [], showAnnos: true, reviewed: false, due: '', dueType: '', title: ''
  };
  let exif = null;
  if (!isVid && /jpe?g/i.test(it.mime)) exif = await readExif(file).catch(() => null);
  const lm = file.lastModified;
  if (source === 'camera') {
    if (lm && lm <= now + 60000 && lm >= now - 15 * 60000) { it.takenAt = new Date(lm).toISOString(); it.timeSource = 'Camera'; }
    else { it.takenAt = new Date(now).toISOString(); it.timeSource = 'Phone clock when saved'; }
  } else if (exif?.date && !isNaN(exif.date)) { it.takenAt = exif.date.toISOString(); it.timeSource = 'Photo metadata (EXIF)'; }
  else if (lm) { it.takenAt = new Date(lm).toISOString(); it.timeSource = 'File date (check)'; }
  else { it.takenAt = new Date(now).toISOString(); it.timeSource = 'Phone clock when saved'; }
  it.tzName = tzName(new Date(it.takenAt));
  if (exif?.lat != null) { it.lat = exif.lat; it.lon = exif.lon; it.alt = exif.alt ?? null; it.gpsSource = 'Photo metadata (EXIF)'; }
  else if (source === 'camera' || now - Date.parse(it.takenAt) < 10 * 60000) {
    const fix = S.pos && now - S.pos.at < 120000 ? S.pos : null;
    if (fix) applyFix(it, fix);
    else getFix().then(async f => { if (f && it.lat == null) { applyFix(it, f); await saveItem(it); if (S.cur === it) renderStamp(); enrichItem(it); } });
  }
  await DB.put('blobs', { id: it.mediaId, blob: file });
  try { const t = isVid ? await videoThumb(file) : await imageThumb(file); it.thumb = t.url; it.w = t.w; it.h = t.h; if (t.dur) it.duration = Math.round(t.dur); }
  catch { it.thumb = isVid ? VID_PH : ''; }
  applySuggestions(it);
  await saveItem(it);
  S.items.push(it); S.items.sort((a, b) => b.takenAt.localeCompare(a.takenAt));
  enrichItem(it);
  return it;
}
async function onFiles(input, source) {
  const files = [...input.files]; input.value = '';
  if (!files.length) return;
  let last;
  try {
    if (files.length > 1) toast(`Adding ${files.length} items…`, 10000);
    for (const f of files) last = await createItem(f, source);
  } catch (e) { toast('Could not save: ' + e.message, 6000); return; }
  requestPersist(); renderLists();
  if (files.length === 1) { await openItem(last, source === 'camera'); if (S.settings.autoMic && source === 'camera') startVoice(); }
  else toast(`${files.length} items added`);
}
async function requestPersist() {
  try { if (navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist(); } catch { }
}

/* ---------------- suggestions ---------------- */
const STOP = new Set('the and for with from that this are was were has have had into onto over under off out all any but not our its their them then than there here very just been being of to in on at by is it be as or no up'.split(' '));
const norm = t => ' ' + String(t || '').toLowerCase().replace(/[’']/g, '').replace(/\blevel\s*(\d+)/g, 'l$1').replace(/\blvl\s*(\d+)/g, 'l$1').replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
// whole word or phrase, also matching simple plurals (board -> boards, batch -> batches)
const has = (text, phrase) => { const p = norm(phrase).trim(); return p.length > 1 && (text.includes(' ' + p + ' ') || text.includes(' ' + p + 's ') || text.includes(' ' + p + 'es ')); };
// Multi-word phrases win over the single words inside them ("floor waste" is plumbing, not waste),
// and places ("east facade", "grid B3") are not trades.
let phraseCache = null, phraseKey = '';
function allPhrases() {
  const key = S.lists; if (phraseCache && phraseKey === key) return phraseCache;
  const set = new Set(); for (const l of [S.lists.categories, S.lists.trades, S.lists.safety]) for (const e of l || []) for (const k of e.kw) { const p = norm(k).trim(); if (p.includes(' ')) set.add(p); }
  phraseCache = [...set].sort((x, y) => y.length - x.length); phraseKey = key; return phraseCache;
}
function maskText(text) {
  let t = text.replace(/ (north|south|east|west)(ern)? (facade|façade|elevation|side|end|face|wall|boundary|edge) /g, ' $1_$3 ').replace(/ grid(line)?s? [a-z]{0,2} ?\d{0,2}(?= )/g, ' grid_ref ');
  for (const p of allPhrases()) if (t.includes(' ' + p + ' ') || t.includes(' ' + p + 's ')) t = t.split(' ' + p + ' ').join(' ' + p.replace(/ /g, '_') + ' ').split(' ' + p + 's ').join(' ' + p.replace(/ /g, '_') + 's ');
  return t;
}
const hasW = (text, masked, k) => k.includes(' ') ? has(text, k) : has(masked, k);
// when two categories tie, the one that needs action comes first
const CAT_RANK = n => /safety/i.test(n) ? 0.4 : /quality|defect/i.test(n) ? 0.3 : /damage/i.test(n) ? 0.25 : /environment/i.test(n) ? 0.2 : /variation|claim|delay/i.test(n) ? 0.15 : /inspection/i.test(n) ? 0.1 : /progress/i.test(n) ? -0.2 : 0;
function scoreList(list, text, useName = true) {
  const masked = maskText(text); const isCat = list === S.lists.categories;
  return list.map(e => {
    let s = 0;
    if (useName) for (const part of e.name.split(/[\/,()]/)) { const p = part.trim().toLowerCase(); if (p && (hasW(text, masked, p) || (p.length > 4 && /s$/.test(p) && hasW(text, masked, p.slice(0, -1))))) s += 2; }
    const seen = new Set();
    for (const k of e.kw) { const st = k.replace(/(es|s)$/, ''); if (seen.has(st)) continue; if (hasW(text, masked, k)) { seen.add(st); s += k.includes(' ') ? 2 : 1; } }
    if (s > 0 && isCat) s += CAT_RANK(e.name);
    return { name: e.name, score: s };
  }).filter(x => x.score > 0).sort((a, b) => b.score - a.score);
}
const itemText = it => norm([fullText(it), it.siteLoc].join(' '));
function scoreActs(it, text) {
  const p = projById(it.projectId); const prog = p?.programme || []; const d = ymdLocal(new Date(it.takenAt));
  const trade = (it.trade || '').toLowerCase();
  return prog.map(a => {
    let s = 0; const words = new Set(norm(a.name).trim().split(' ').filter(w => (w.length > 2 && !STOP.has(w)) || /^l\d+$/.test(w)));
    for (const w of words) if (text.includes(' ' + w + ' ')) s += /^l\d+$/.test(w) ? 1.5 : 1;
    if (a.id && has(text, a.id)) s += 3;
    for (const k of a.kw || []) if (has(text, k)) s += 1.5;
    const today = !!(a.start && a.finish && a.start <= d && d <= a.finish);
    const tradeMatch = !!(trade && a.trade && a.trade.toLowerCase() === trade);
    if (s > 0 && tradeMatch) s += 1;
    if (s > 0 && today) s += 1;
    return { a, score: s, today, tradeMatch };
  });
}
function suggestionsFor(it) {
  const text = itemText(it);
  const cat = scoreList(S.lists.categories, text), trd = scoreList(S.lists.trades, text), saf = scoreList(S.lists.safety, text, false);
  const acts = scoreActs(it, text);
  if (saf[0]?.score >= 2) { // safety topics also count towards a Safety category
    const sc = S.lists.categories.find(c => /safety/i.test(c.name));
    if (sc) { const e = cat.find(c => c.name === sc.name); if (e) e.score += saf[0].score; else cat.push({ name: sc.name, score: saf[0].score }); cat.sort((a, b) => b.score - a.score); }
  }
  let act = acts.filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 4);
  if (act.length < 4) {
    const extra = acts.filter(x => x.score === 0 && x.today).sort((a, b) => (b.tradeMatch - a.tradeMatch)).slice(0, 4 - act.length);
    act = act.concat(extra);
  }
  return { cat: cat.slice(0, 4), trd: trd.slice(0, 4), saf: saf.slice(0, 3), act };
}
function recentValues(it, field) {
  const seen = new Set(), out = [];
  for (const x of S.items) { if (x === it || x.projectId !== it.projectId || !x[field]) continue; if (!seen.has(x[field])) { seen.add(x[field]); out.push(x[field]); } if (out.length >= 3) break; }
  return out;
}
function syncPrimary(it) { it.category = (it.categories || [])[0] || ''; it.trade = (it.trades || [])[0] || ''; }
function migrateItem(it) {
  if (!Array.isArray(it.categories)) it.categories = it.category ? [it.category] : [];
  if (!Array.isArray(it.trades)) it.trades = it.trade ? [it.trade] : [];
  if (!Array.isArray(it.annos)) it.annos = [];
  if (it.showAnnos == null) it.showAnnos = true;
  if (it.reviewed == null) it.reviewed = false;
  it.due = it.due || ''; it.dueType = it.dueType || ''; it.title = it.title || '';
  it.manual = it.manual || {}; it.auto = it.auto || {};
  if (it.manual.category) it.manual.categories = true; if (it.manual.trade) it.manual.trades = true;
  if (it.annosEdited && !it.annoV2) for (const a of it.annos) if (a.src === 'user' || a.src === 'ai-adjusted') a.user = true;
  it.annoV2 = true;
  syncPrimary(it);
}
function applySuggestions(it) {
  migrateItem(it);
  const sg = suggestionsFor(it);
  // once the AI has filed this exact text, keep its answer
  if (it.aiDone && it.aiHash === textHash(it)) { syncPrimary(it); return sg; }
  const m = it.manual, a = it.auto;
  // one topic per sentence: each sentence adds its best category and trade
  const perSentence = list => { const out = []; for (const snt of clauseSplit(fullText(it))) { const n = norm(snt); let sc = scoreList(list, n); if (list === S.lists.categories) { const sf = scoreList(S.lists.safety, n, false)[0]; const safeCat = list.find(c => /safety/i.test(c.name)); if (sf && safeCat && (sf.score >= 2 || /\b(unsafe|hazard|danger|make (it |this |the area )?safe)/.test(n))) { const e = sc.find(c => c.name === safeCat.name); if (e) e.score += sf.score; else sc.push({ name: safeCat.name, score: sf.score }); sc.sort((x, y) => y.score - x.score); } } for (const x of sc) if (x.score >= sc[0].score - 0.5 && !out.includes(x.name)) out.push(x.name); } return out; };
  const pickMulti = (arr, list) => { const out = perSentence(list); for (const x of arr) if (!out.includes(x.name) && (out.length === 0 ? x.score >= 1 : x.score >= (list === S.lists.categories ? 2 : 3))) out.push(x.name); return out.slice(0, 4); };
  if (!m.categories) { it.categories = pickMulti(sg.cat, S.lists.categories); a.categories = true; }
  if (!m.trades) { it.trades = pickMulti(sg.trd, S.lists.trades); a.trades = true; }
  if (!m.safety) { const safetyish = it.categories.some(c => /safety/i.test(c)) || sg.saf[0]?.score >= 2; it.safety = safetyish && sg.saf[0] ? sg.saf[0].name : ''; a.safety = true; }
  if (!m.activity) {
    const top = sg.act[0];
    if (top && top.score >= 2 && !top.a.sample) { it.activityId = top.a.id; it.activityName = top.a.name; a.activity = true; }
    else if (a.activity) { it.activityId = ''; it.activityName = ''; }
  }
  if (!it.trades.length && it.activityName && !m.trades) {
    const act = (projById(it.projectId)?.programme || []).find(x => x.name === it.activityName && x.id === it.activityId);
    if (act?.trade) { it.trades = [act.trade]; a.trades = true; }
  }
  syncPrimary(it);
  autoFields(it);
  return sg;
}

/* ---------------- voice: speak straight into the annotation ---------------- */
const SRec = window.SpeechRecognition || window.webkitSpeechRecognition;
const V = { on: false };
const clipText = c => (c.text ?? (c.cloud || c.live || '')).trim();
const transcriptOf = it => (it.voices || []).map(clipText).filter(Boolean).join('\n');
const micInfo = m => { $('micInfo').textContent = m || ''; $('micInfo').hidden = !m; };
// a new listening session continues the sentence unless it ended with punctuation
const joinCont = (p, s) => { p = (p || '').trim(); s = (s || '').trim(); if (!p) return s; if (!s) return p; if (!/[.!?]$/.test(p)) s = s[0].toLowerCase() + s.slice(1); return p + ' ' + s; };
const capFirst = s => s ? s[0].toUpperCase() + s.slice(1) : s;
const joinSp = (a, b) => { a = String(a || '').trim(); b = capFirst(String(b || '').trim()); if (!a) return b; if (!b) return a; return /[.!?,;:]$/.test(a) ? a + ' ' + b : a + '. ' + b; };
function growNote() { const t = $('shNote'); t.style.height = 'auto'; t.style.height = Math.min(Math.max(t.scrollHeight + 2, 52), 220) + 'px'; }
function showNote(it) { if (S.cur !== it) return; const t = $('shNote'); if (t.value !== (it.note || '')) { t.value = it.note || ''; growNote(); } }
function sheetVideo() { return $('shMedia').querySelector('video'); }
// iOS sometimes returns each result as the whole phrase so far; keep only the longest version.
function srText(results) {
  const parts = [];
  for (let i = 0; i < results.length; i++) {
    const s = (results[i][0]?.transcript || '').trim(); if (!s) continue;
    const last = parts[parts.length - 1];
    if (last && s.toLowerCase().startsWith(last.toLowerCase())) parts[parts.length - 1] = s;
    else if (last && last.toLowerCase().startsWith(s.toLowerCase())) continue;
    else parts.push(s);
  }
  return parts.join(' ');
}
function writeLive() {
  const it = V.item; V.clip.live = joinCont(V.prev, V.sess);
  it.note = joinSp(V.base, V.clip.live); V.written = it.note; showNote(it); if (it.note) $('talkHint').textContent = ''; liveSuggest();
}
// Must be called straight from the tap, so iOS allows the microphone, keyboard and video.
function startVoice() {
  const it = S.cur; if (!it || V.on) return;
  const vid = it.kind === 'video' ? sheetVideo() : null;
  if (vid) { try { vid.muted = true; vid.currentTime = 0; const p = vid.play(); if (p) p.catch(() => { }); } catch { } }
  const useSR = !!(S.settings.live !== false && SRec);
  if (!useSR && !S.settings.key) {
    // No speech recognition on this phone: use the keyboard's own microphone instead.
    const t = $('shNote'); t.focus(); const n = t.value.length; try { t.setSelectionRange(n, n); } catch { }
    if (t.value && !/\s$/.test(t.value)) { t.value += /[.!?]$/.test(t.value.trim()) ? ' ' : '. '; it.note = t.value; }
    micInfo('Tap the microphone key on the keyboard and speak. Your words go straight into the annotation and everything below fills in.');
    return;
  }
  Object.assign(V, { on: true, item: it, t0: Date.now(), prev: '', sess: '', srDead: !useSR, restarts: 0, rec: null, stream: null, chunks: [], base: (it.note || '').trim(), written: null, vid, heard: false });
  V.clip = { id: uid(), at: new Date().toISOString(), live: '', cloud: '', text: null, mime: '', dur: 0, audioId: null, inNote: true };
  it.voices = it.voices || []; it.voices.push(V.clip);
  $('micBtn').classList.add('rec'); micInfo(useSR ? 'Listening… speak now.' : 'Recording… it will be typed out when you stop.');
  // Keep the audio file only when it will be transcribed in the cloud, or when there is no live transcript.
  // (On iPhone, recording audio and live transcription at the same time can starve the transcript.)
  V.wantAudio = !!S.settings.key || !useSR || (!isIOS && S.settings.keepAudio);
  if (useSR) startSR(); else startRec();
  if (useSR && V.wantAudio) setTimeout(() => { if (V.on && !V.rec) startRec(); }, isIOS ? 900 : 0);
  V.timer = setInterval(() => {
    const s = Math.round((Date.now() - V.t0) / 1000);
    $('micLabel').textContent = `Stop  ${Math.floor(s / 60)}:${p2(s % 60)}`;
    if (s >= 300) stopVoice();
  }, 500);
  $('micLabel').textContent = 'Stop  0:00';
  renderVoice();
}
async function startRec() {
  if (!V.on || V.rec) return;
  try {
    V.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    if (!V.on) { V.stream.getTracks().forEach(t => t.stop()); V.stream = null; return; }
    const mt = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg'].find(t => window.MediaRecorder?.isTypeSupported?.(t));
    V.rec = new MediaRecorder(V.stream, mt ? { mimeType: mt } : undefined);
    V.rec.ondataavailable = e => { if (e.data && e.data.size) V.chunks.push(e.data); };
    V.rec.start(1000);
  } catch (e) {
    V.rec = null; if (V.stream) V.stream.getTracks().forEach(t => t.stop()); V.stream = null;
    if (V.srDead) { micInfo('Microphone not available (' + (e.name || e.message) + '). Allow the microphone for this site in Settings > Safari, or type the annotation.'); stopVoice(); }
  }
}
function startSR() {
  try {
    const r = new SRec(); r.lang = 'en-AU'; r.continuous = true; r.interimResults = true;
    r.onaudiostart = () => { V.heard = true; r.alive = true; };
    r.onresult = e => { r.alive = true; if (V.recog !== r) return; V.sess = srText(e.results); writeLive(); };
    r.onerror = e => {
      if (V.recog !== r) return;
      if (['not-allowed', 'service-not-allowed', 'audio-capture', 'language-not-supported'].includes(e.error)) {
        V.srDead = true;
        const said = [V.prev, V.sess].filter(Boolean).join(' ');
        if (S.settings.key) { micInfo('Live transcript stopped. Still recording, it will be typed out when you stop.'); startRec(); }
        else if (said) { micInfo('Live transcript paused. Tap Talk again to add more.'); stopVoice(); }
        else { micInfo(''); stopVoice().then(() => { const t = $('shNote'); t.focus(); micInfo('Live speech is not available here. Tap the microphone key on the keyboard and speak into the annotation.'); }); }
      }
    };
    r.onend = () => {
      if (V.recog !== r) return;
      if (V.sess) { V.prev = joinCont(V.prev, V.sess); V.sess = ''; }
      if (V.on && !V.srDead && V.restarts++ < 60) setTimeout(() => {
        if (!(V.on && V.recog === r)) return;
        startSR(); const r2 = V.recog;
        // iPhone sometimes refuses to start listening again without a tap: end cleanly instead of pretending to listen
        setTimeout(() => { if (V.on && V.recog === r2 && !r2.alive) { micInfo('Stopped listening. Tap Talk to add more.'); stopVoice(); } }, 2500);
      }, 150);
    };
    V.recog = r; r.start();
  } catch (err) {
    V.srDead = true;
    if (S.settings.key) startRec(); else { stopVoice(); micInfo('Live speech is not available here. Tap the annotation box and use the keyboard microphone.'); }
  }
}
async function stopVoice() {
  if (!V.on) return; V.on = false; clearInterval(V.timer);
  const clip = V.clip, it = V.item; clip.dur = Math.round((Date.now() - V.t0) / 1000);
  if (V.vid) { try { V.vid.pause(); } catch { } }
  $('micBtn').classList.remove('rec');
  const r = V.recog; V.recog = null; if (r) { try { r.stop(); } catch { } }
  if (V.rec) {
    const rec = V.rec;
    await new Promise(res => { rec.onstop = res; try { rec.stop(); } catch { res(); } setTimeout(res, 3000); });
    V.stream?.getTracks().forEach(t => t.stop());
    const type = (rec.mimeType || V.chunks[0]?.type || 'audio/mp4').split(';')[0];
    const blob = new Blob(V.chunks, { type });
    if (blob.size > 0) { clip.audioId = uid(); clip.mime = type; await DB.put('blobs', { id: clip.audioId, blob }); }
    V.rec = null; V.stream = null;
  }
  clip.live = joinCont(V.prev, V.sess);
  // put the final words in the annotation, unless the user has since edited it by hand
  if (it.note === V.written || V.written === null) it.note = joinSp(V.base, clip.live);
  if (!clip.live && !clip.audioId) it.voices = it.voices.filter(c => c !== clip);
  applySuggestions(it); await saveItem(it);
  if (S.cur === it) { showNote(it); renderVoice(); renderFiling(); renderExtra(); renderAnnos(); if (!/^(Live|Micro|Stopped)/.test($('micInfo').textContent)) micInfo(clip.live ? '' : clip.audioId ? 'Recorded. It will be typed out when you have signal.' : 'Nothing heard. Tap Talk and try again, or type the annotation.'); }
  if (!(S.settings.key && clip.audioId)) queueAnalyse(it);
  transcribeAll();
}
const extFor = (mime, kind) => kind === 'video' ? (/webm/.test(mime) ? 'webm' : /mp4|m4v/.test(mime) ? 'mp4' : 'mov') : /mp4|m4a|aac/.test(mime) ? 'm4a' : /webm/.test(mime) ? 'webm' : /ogg/.test(mime) ? 'ogg' : /wav/.test(mime) ? 'wav' : /mpeg|mp3/.test(mime) ? 'mp3' : /quicktime/.test(mime) ? 'mov' : /png/.test(mime) ? 'png' : /heic/.test(mime) ? 'heic' : /jpe?g/.test(mime) ? 'jpg' : 'bin';
let transcribing = false;
async function transcribeAll() {
  if (!S.settings.key || !navigator.onLine || transcribing) return;
  transcribing = true;
  try {
    for (const it of S.items) for (const c of it.voices || []) {
      if (c.cloud || !c.audioId || c.cloudFail >= 3 || (V.on && V.clip === c)) continue;
      try {
        const b = await getBlob(c.audioId); if (!b) continue;
        const fd = new FormData(); fd.append('file', b, 'note.' + extFor(c.mime)); fd.append('model', S.settings.model || 'gpt-4o-mini-transcribe'); fd.append('language', 'en');
        fd.append('prompt', 'Australian construction site note. ' + (S.settings.prompt || ''));
        const r = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: 'Bearer ' + S.settings.key }, body: fd });
        if (r.status === 401) { toast('Transcription key was rejected. Check it in Settings.', 5000); return; }
        if (!r.ok) throw new Error('HTTP ' + r.status);
        c.cloud = ((await r.json()).text || '').trim();
      } catch { c.cloudFail = (c.cloudFail || 0) + 1; }
      if (c.cloud && c.inNote) {
        // the better cloud transcript replaces the live one inside the annotation
        if (c.live && (it.note || '').includes(c.live)) it.note = it.note.replace(c.live, c.cloud);
        else if (!c.live) it.note = joinSp(it.note, c.cloud);
        if (S.cur === it && document.activeElement !== $('shNote')) showNote(it);
      }
      applySuggestions(it); await saveItem(it);
      if (S.cur === it) { renderVoice(); renderFiling(); renderExtra(); renderAnnos(); }
      if (c.cloud) queueAnalyse(it);
    }
  } finally { transcribing = false; }
}

/* ---------------- item sheet ---------------- */
let sheetURLs = [];
const fieldSel = (id, list, val, blank) => { $(id).innerHTML = opt('', blank) + list.map(x => opt(x, x, x === val)).join('') + (val && !list.includes(val) ? opt(val, val, true) : ''); };
async function openItem(it, fresh) {
  if (typeof it === 'string') it = S.items.find(x => x.id === it);
  if (!it) return;
  S.cur = it; $('sheet').hidden = false; $('shRef').textContent = it.ref; $('annoWrap').classList.toggle('isvid', it.kind === 'video');
  $('shMedia').innerHTML = it.thumb ? `<img src="${it.thumb}" alt="">` : ''; $('annoLayer').innerHTML = ''; $('annoSvg').innerHTML = '';
  getBlob(it.mediaId).then(b => {
    if (!b || S.cur !== it) return; const u = URL.createObjectURL(b); sheetURLs.push(u);
    $('shMedia').innerHTML = it.kind === 'video' ? `<video src="${u}" controls playsinline muted preload="auto" poster="${it.thumb && it.thumb.startsWith('data:image/jpeg') ? it.thumb : ''}"></video>` : `<img src="${u}" alt="Photo ${esc(it.ref)}">`;
    const im = $('shMedia').querySelector('img'); if (im) im.onload = renderAnnos;
    const vd = sheetVideo(); if (vd && fresh && !V.on) { vd.muted = true; vd.play().catch(() => { }); }
  });
  $('shNote').value = it.note || ''; growNote();
  $('talkHint').textContent = '';
  $('micLabel').textContent = it.kind === 'video' ? 'Talk over video' : (it.note || '').trim() ? 'Talk more' : 'Talk';
  $('nextLabel').innerHTML = 'Approve &amp;<br>next ' + (it.kind === 'video' ? 'video' : 'photo');
  $('shLoc').value = it.siteLoc || '';
  $('shResp').value = it.resp || '';
  $('shProject').innerHTML = S.projects.map(p => opt(p.id, p.name, p.id === it.projectId)).join('');
  $('respList').innerHTML = (S.settings.recentResp || []).map(x => opt(x)).join('');
  migrateItem(it); $('aiInfo').textContent = it.aiPending && S.settings.aKey ? 'Waiting to analyse…' : (it.aiErr || '');
  micInfo(''); renderStamp(); renderVoice(); renderFiling(); renderExtra(); renderAnnos();
  $('annoDetails').open = false; $('editDetails').open = false; $('stampDetails').open = false;
  $('sheet').querySelector('.sheetbody').scrollTop = 0;
}
async function closeSheet() {
  if (V.on) await stopVoice();
  const it = S.cur; if (it) {
    it.note = $('shNote').value; queueAnalyse(it); await saveItem(it);
    if (it.siteLoc) { S.settings.recentLocs = [it.siteLoc, ...(S.settings.recentLocs || []).filter(x => x !== it.siteLoc)].slice(0, 15); }
    if (it.resp) { S.settings.recentResp = [it.resp, ...(S.settings.recentResp || []).filter(x => x !== it.resp)].slice(0, 15); }
    saveSettings();
  }
  S.cur = null; $('sheet').hidden = true; $('shMedia').innerHTML = ''; $('annoLayer').innerHTML = ''; $('annoSvg').innerHTML = '';
  sheetURLs.forEach(u => URL.revokeObjectURL(u)); sheetURLs = [];
  renderLists();
}
function renderStamp() {
  const it = S.cur; if (!it) return; const d = new Date(it.takenAt); const p = projById(it.projectId);
  const map = it.lat != null ? `<a href="https://maps.google.com/?q=${it.lat},${it.lon}" target="_blank" rel="noopener">${it.lat.toFixed(6)}, ${it.lon.toFixed(6)}</a>${it.acc ? ' ±' + it.acc + ' m' : ''}` : '<span class="muted">Waiting for GPS…</span>';
  $('shStamp').innerHTML = `
    <div><span class="k">When</span>${DAYS[d.getDay()]} ${fmtDate(d)} ${fmtTime(d)} ${esc(it.tzName)} <span class="muted small">(${esc(it.timeSource)})</span></div>
    <div><span class="k">GPS</span>${map}</div>
    <div><span class="k">Address</span>${it.address ? esc(it.address) : `<span class="muted">${it.lat == null ? '—' : navigator.onLine ? 'Looking up…' : 'Will fill in when online'}</span>`}</div>
    <div><span class="k">Weather</span>${it.weather ? esc(wxLine(it.weather)) : `<span class="muted">${it.lat == null ? '—' : navigator.onLine ? 'Looking up…' : 'Will fill in when online'}</span>`}</div>
    <div><span class="k">Project</span>${esc(p?.name || '')}</div>`;
  $('shFile').textContent = baseName(it) + '.' + extFor(it.mime, it.kind);
}
function renderVoice() {
  const it = S.cur; if (!it) return;
  $('micBtn').classList.toggle('rec', V.on);
  if (!V.on) $('micLabel').textContent = it.kind === 'video' ? 'Talk over video' : (it.note || '').trim() ? 'Talk more' : 'Talk';
  const clips = (it.voices || []).filter(c => c.audioId || (!c.inNote && clipText(c)));
  $('voiceDetails').hidden = !clips.length; $('voiceCount').textContent = clips.length;
  $('audioBox').innerHTML = clips.map((c, i) => `
    <div class="clip" data-id="${c.id}">
      <div class="muted small">Recording ${i + 1}${c.dur ? ' · ' + c.dur + 's' : ''}${c.cloud ? ' · transcribed' : ''}${(V.on && V.clip === c) ? ' · recording…' : ''}
        ${c.audioId ? ` · <button class="btn small ghost" data-play="${c.id}">Play</button>` : ''} <button class="btn small ghost" data-delclip="${c.id}">Remove</button></div>
      ${!c.inNote && clipText(c) ? `<p class="small">${esc(clipText(c))}</p>` : ''}
    </div>`).join('');
}
function filingChips(boxId, items, cur, field, auto) {
  $(boxId).innerHTML = items.length ? items.map(x => `<button data-f="${field}" data-v="${esc(x.v)}" class="${x.v === cur ? 'on' : ''}${x.v === cur && auto ? ' auto' : ''}">${esc(x.label)}</button>`).join('') : '<span class="none">No match yet</span>';
}
function renderFiling() {
  const it = S.cur; if (!it) return; migrateItem(it);
  const sg = suggestionsFor(it); const pend = !it.reviewed;
  const multi = (box, field, sug) => {
    const vals = [...it[field]];
    for (const x of sug) if (!vals.includes(x.name) && vals.length < 6) vals.push(x.name);
    for (const r of recentValues(it, field === 'categories' ? 'category' : 'trade')) if (!vals.includes(r) && vals.length < 6) vals.push(r);
    $(box).innerHTML = vals.map(v => `<button data-f="${field}" data-v="${esc(v)}" class="${it[field].includes(v) ? 'on' : ''}${pend && it.auto[field] && it[field].includes(v) ? ' auto' : ''}">${esc(v)}</button>`).join('') + `<button class="more" data-more="${field}">+ more</button>`;
  };
  multi('sgCategory', 'categories', sg.cat); multi('sgTrade', 'trades', sg.trd);
  const merge = (arr, field) => { const out = arr.map(x => ({ v: x.name, label: x.name })); for (const r of recentValues(it, field)) if (!out.some(o => o.v === r) && out.length < 5) out.push({ v: r, label: r + ' (recent)' }); if (it[field] && !out.some(o => o.v === it[field])) out.unshift({ v: it[field], label: it[field] }); return out; };
  const actKey = a => a.id + '|' + a.name;
  const acts = sg.act.map(x => ({ v: actKey(x.a), label: (x.a.id ? x.a.id + ' ' : '') + x.a.name + (x.score === 0 && x.today ? ' (on programme today)' : '') }));
  const curAct = it.activityName ? it.activityId + '|' + it.activityName : '';
  if (curAct && !acts.some(a => a.v === curAct)) acts.unshift({ v: curAct, label: (it.activityId ? it.activityId + ' ' : '') + it.activityName });
  filingChips('sgActivity', acts, curAct, 'activity', pend && it.auto.activity);
  filingChips('sgSafety', merge(sg.saf, 'safety'), it.safety, 'safety', pend && it.auto.safety);
  fieldSel('shSafety', S.lists.safety.map(x => x.name), it.safety, '—');
  const prog = projById(it.projectId)?.programme || [];
  $('shActivity').innerHTML = opt('', prog.length ? '—' : 'No programme loaded (Settings)') + prog.map(a => opt(actKey(a), (a.id ? a.id + ' ' : '') + a.name + (a.start ? ` (${a.start.slice(5)}→${(a.finish || '').slice(5)})` : ''), actKey(a) === curAct)).join('') + (curAct && !prog.some(a => actKey(a) === curAct) ? opt(curAct, it.activityName, true) : '');
  $('fActivity').classList.toggle('autof', pend && !!it.auto.activity && !!curAct);
  $('fSafety').classList.toggle('autof', pend && !!it.auto.safety && !!it.safety);
  $('shFile').textContent = baseName(it) + '.' + extFor(it.mime, it.kind);
}
function renderExtra() {
  const it = S.cur; if (!it) return; const pend = !it.reviewed;
  const keep = (id, v) => { const e = $(id); if (document.activeElement !== e) e.value = v || ''; };
  $('shStatus').innerHTML = STATUSES.map(x => opt(x, x, x === (it.status || 'Record'))).join('');
  $('shPriority').innerHTML = opt('', '—') + SR_DEFAULTS.priorities.map(x => opt(x, x, x === it.priority)).join('');
  $('shDueType').innerHTML = opt('', '—') + DUE_TYPES.map(x => opt(x, x, x === it.dueType)).join('');
  keep('shDue', it.due); keep('shTitle', it.title); keep('shResp', it.resp); keep('shLoc', it.siteLoc);
  const mark = (fid, key, has) => $(fid).classList.toggle('autof', pend && !!it.auto[key] && !!has);
  mark('fStatus', 'status', it.status && it.status !== 'Record'); mark('fPriority', 'priority', it.priority); mark('fDue', 'due', it.due); mark('fDueType', 'due', it.dueType);
  mark('fTitle', 'title', it.title); mark('fResp', 'resp', it.resp); mark('fLoc', 'siteLoc', it.siteLoc);
  const rv = $('shReview');
  rv.hidden = !(it.reviewAgain && !it.reviewed); rv.className = 'review todo';
  rv.textContent = 'Updated after you approved it. Check, then Approve again.';
  $('shApprove').textContent = it.reviewed ? 'Approved ✓' : 'Approve';
  renderRecCard(it);
  $('aShow').checked = it.showAnnos !== false;
  $('aRun').hidden = !S.settings.aKey;
  if (!$('aiInfo').textContent) $('aiInfo').textContent = it.aiErr || (S.settings.aKey ? (it.aiPending ? 'Waiting to analyse…' : '') : '');
}
// Only what was recorded: one line per filled-in field. Editing lives under "Edit details".
function renderRecCard(it) {
  const d = it.due ? fmtDate(new Date(it.due + 'T12:00')) : '';
  const rows = [
    ['Category', (it.categories || []).join(', ')], ['Trade', (it.trades || []).join(', ')],
    ['Programme', it.activityName ? (it.activityId ? it.activityId + ' ' : '') + it.activityName : ''], ['Safety', it.safety],
    ['Status', it.status && it.status !== 'Record' ? it.status : ''], ['Priority', it.priority && it.priority !== 'Info' ? it.priority : ''],
    ['Due', [d, it.dueType].filter(Boolean).join(' · ')], ['Responsible', it.resp], ['Where', it.siteLoc]
  ].filter(r => r[1]);
  $('recCard').innerHTML = rows.map(r => `<div><span class="k">${r[0]}</span><span class="v">${esc(r[1])}</span></div>`).join('');
}
// Without an AI key the app can't see the photo, so arrows start at a guess: one tap on the photo places the next one.
function photoTap(e) {
  const it = S.cur; if (!it || it.kind !== 'photo' || drag) return;
  if (e.target.closest('[data-anno],[data-tip]')) return;
  const img = $('shMedia').querySelector('img'); if (!img) return;
  const r = img.getBoundingClientRect(); const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
  if (x < 0 || x > 1 || y < 0 || y > 1) return;
  const a = (it.annos || []).find(z => z.guessed && !z.tipMoved); if (!a) return;
  a.x = x; a.y = y; a.guessed = false; a.tipMoved = true; if (!a.boxMoved) { const others = it.annos.filter(z => z !== a); layoutBoxes([...others.map(z => ({ ...z, boxMoved: true })), a]); }
  it.annosEdited = true; renderAnnos(); updateTapHint(); queueSave();
}
function updateTapHint() { const it = S.cur; $('tapHint').hidden = !(it && it.kind === 'photo' && it.showAnnos !== false && (it.annos || []).some(z => z.guessed && !z.tipMoved)); }
let liveT, aiTypeT;
function liveSuggest() { clearTimeout(liveT); liveT = setTimeout(() => { const it = S.cur; if (!it) return; applySuggestions(it); renderFiling(); renderExtra(); renderAnnos(); }, 400); }
let saveT;
const queueSave = () => { clearTimeout(saveT); saveT = setTimeout(() => S.cur && saveItem(S.cur), 500); };
function setField(it, field, v) {
  migrateItem(it);
  if (field === 'activity') { const [id, ...n] = (v || '').split('|'); it.activityId = v ? id : ''; it.activityName = v ? n.join('|') : ''; }
  else if (field === 'categories' || field === 'trades') { const arr = it[field]; const k = arr.indexOf(v); if (k >= 0) arr.splice(k, 1); else if (v) arr.push(v); }
  else it[field] = v;
  if (field === 'dueType' && v && !it.due) { const days = (S.settings.dueDays || {})[v]; if (days !== '' && days != null && !isNaN(+days)) it.due = ymdLocal(addDays(new Date(it.takenAt), +days)); }
  const key = field === 'dueType' ? 'due' : field;
  it.manual[key] = true; it.auto[key] = false;
  if (field === 'activity' && v && !it.trades.length) { const a = (projById(it.projectId)?.programme || []).find(x => x.id === it.activityId && x.name === it.activityName); if (a?.trade) { it.trades = [a.trade]; it.auto.trades = true; } }
  syncPrimary(it);
  if (field === 'categories') autoFields(it);
  renderFiling(); renderExtra(); queueSave();
}
async function pickMany(field) {
  const it = S.cur; if (!it) return;
  const list = field === 'categories' ? S.lists.categories : S.lists.trades;
  const body = `<div class="picklist">${list.map(x => `<label class="check"><input type="checkbox" value="${esc(x.name)}" ${it[field].includes(x.name) ? 'checked' : ''}> ${esc(x.name)}</label>`).join('')}</div>`;
  const ok = await dialog(field === 'categories' ? 'Categories' : 'Trades', body, [{ label: 'Cancel', value: false }, { label: 'Done', value: true, cls: 'primary' }]);
  if (!ok) return;
  const chosen = [...$('dlgBody').querySelectorAll('input:checked')].map(e => e.value);
  it[field] = [...it[field].filter(v => chosen.includes(v)), ...chosen.filter(v => !it[field].includes(v))];
  it.manual[field] = true; it.auto[field] = false; syncPrimary(it);
  if (field === 'categories') autoFields(it);
  renderFiling(); renderExtra(); queueSave();
}

/* ---------------- naming / filing ---------------- */
const clean = s => String(s || '').replace(/[\\/:*?"<>|#%&{}$!@+=`~]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 60);
const short = s => clean(String(s || '').split('/')[0].trim()).replace(/ /g, '-');
function baseName(it) {
  const d = new Date(it.takenAt);
  return [it.ref, `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`, short(it.category) || 'Unfiled', short(it.trade)].filter(Boolean).join('_');
}
function folderFor(it, mode) {
  const d = new Date(it.takenAt);
  if (mode === 'trade/category') return [clean(it.trade) || 'No trade', clean(it.category) || 'Unfiled'];
  if (mode === 'activity') return [it.activityName ? clean((it.activityId ? it.activityId + ' ' : '') + it.activityName) : 'No programme activity'];
  if (mode === 'date') return [ymdLocal(d)];
  if (mode === 'flat') return [];
  return [clean(it.category) || 'Unfiled', clean(it.trade) || 'No trade'];
}

/* ---------------- lists rendering ---------------- */
function renderTop() { $('projName').textContent = curProj()?.name || 'No project'; }
function thumbHTML(it) {
  const tag = it.category ? (it.category.split('/')[0].trim() + (it.trade ? ' · ' + it.trade.split('/')[0].trim() : '')) : 'Needs filing';
  return `<button class="th" data-open="${it.id}"><img src="${it.thumb || VID_PH}" alt="" loading="lazy">${it.kind === 'video' ? `<span class="vid">${it.duration ? it.duration + 's' : 'Video'}</span>` : ''}${!it.reviewed ? '<span class="dot"></span>' : ''}<span class="tag">${esc(it.ref + ' ' + tag)}</span></button>`;
}
function renderToday() {
  const today = ymdLocal(new Date()); const pid = curProj()?.id;
  const list = S.items.filter(x => x.projectId === pid && ymdLocal(new Date(x.takenAt)) === today);
  $('todayCount').textContent = list.length ? `${list.length} item${list.length > 1 ? 's' : ''}, ${list.filter(x => !x.reviewed).length} to review` : 'Nothing yet';
  $('todayList').innerHTML = list.map(thumbHTML).join('');
  $('siteLoc').value = S.settings.siteLoc || '';
  $('siteLocList').innerHTML = (S.settings.recentLocs || []).map(x => opt(x)).join('');
}
function fillFilterSelects() {
  const keep = id => $(id).value;
  const fp = keep('fProject'), fc = keep('fCategory'), ft = keep('fTrade');
  $('fProject').innerHTML = opt('*', 'All projects') + S.projects.map(p => opt(p.id, p.name)).join('');
  $('fProject').value = fp || curProj()?.id || '*';
  if (![...$('fProject').options].some(o => o.value === $('fProject').value)) $('fProject').value = '*';
  $('fCategory').innerHTML = opt('', 'Any category') + S.lists.categories.map(x => opt(x.name)).join('');
  $('fCategory').value = fc || '';
  $('fTrade').innerHTML = opt('', 'Any trade') + S.lists.trades.map(x => opt(x.name)).join('');
  $('fTrade').value = ft || '';
}
let recLimit = 150;
function renderRecords() {
  const q = norm($('fSearch').value).trim(); const fp = $('fProject').value, fc = $('fCategory').value, ft = $('fTrade').value, ff = $('fFlag').value;
  const list = S.items.filter(it => {
    if (fp && fp !== '*' && it.projectId !== fp) return false;
    if (fc && !(it.categories || []).includes(fc)) return false; if (ft && !(it.trades || []).includes(ft)) return false;
    if (ff === 'review' && it.reviewed) return false; if (ff === 'due' && !it.due) return false; if (ff === 'ready' && it.status !== 'Ready for inspection') return false;
    if (ff === 'unfiled' && it.category) return false; if (ff === 'notext' && fullText(it)) return false;
    if (ff === 'open' && it.status !== 'Open') return false; if (ff === 'notexported' && it.exported) return false;
    if (q && !norm([it.ref, it.title, it.note, transcriptOf(it), (it.categories || []).join(' '), (it.trades || []).join(' '), it.activityName, it.activityId, it.safety, it.address, it.siteLoc, it.resp].join(' ')).includes(q)) return false;
    return true;
  });
  let html = '', day = '';
  for (const it of list.slice(0, recLimit)) {
    const d = new Date(it.takenAt); const dk = ymdLocal(d);
    if (dk !== day) { day = dk; html += `<div class="day">${DAYS[d.getDay()]} ${fmtDate(d)}</div>`; }
    const txt = it.title || fullText(it);
    html += `<button class="rec" data-open="${it.id}"><img src="${it.thumb || VID_PH}" alt="" loading="lazy"><div class="meta">
      <b>${esc(it.ref)} · ${fmtTime(d)}${it.kind === 'video' ? ' · video' : ''}${it.siteLoc ? ' · ' + esc(it.siteLoc) : ''}</b>
      ${it.title ? `<span class="t">${esc(it.title)}</span>` : ''}
      <div>${it.reviewed ? '' : '<span class="pill warn">To review</span>'}${(it.categories || []).map(c => `<span class="pill">${esc(c.split('/')[0])}</span>`).join('') || '<span class="pill warn">Needs filing</span>'}${(it.trades || []).slice(0, 2).map(c => `<span class="pill">${esc(c.split('/')[0])}</span>`).join('')}${it.status === 'Open' ? '<span class="pill red">Open</span>' : it.status === 'Ready for inspection' ? '<span class="pill ok">Ready for inspection</span>' : ''}${/High|Critical/.test(it.priority) ? `<span class="pill red">${esc(it.priority)}</span>` : ''}${it.due ? `<span class="pill${it.due < ymdLocal(new Date()) && it.status !== 'Closed' ? ' red' : ''}">Due ${fmtDate(new Date(it.due + 'T12:00'))}</span>` : ''}</div>
      <span class="n">${esc(it.title ? txt : (txt || it.address || ''))}</span></div></button>`;
  }
  if (list.length > recLimit) html += `<button class="btn wide" id="moreRec">Show more (${list.length - recLimit})</button>`;
  $('recList').innerHTML = html || '<p class="muted">No records match.</p>';
  const toReview = list.filter(x => !x.reviewed); $('bulkBar').hidden = ff !== 'review' || !toReview.length;
  $('bulkApprove').textContent = `Approve all ${toReview.length} shown`; S.bulkList = toReview;
}
function renderBadge() { const n = S.items.filter(x => !x.reviewed).length; $('badge').hidden = !n; $('badge').textContent = n; }
function renderLists() { renderTop(); renderToday(); renderBadge(); if ($('v-records').classList.contains('active')) renderRecords(); if ($('v-export').classList.contains('active')) renderExportSummary(); }

/* ---------------- settings ---------------- */
function renderSettings() {
  const cp = curProj();
  $('projList').innerHTML = S.projects.map(p => {
    const n = S.items.filter(x => x.projectId === p.id).length;
    return `<div class="proj-card ${p.id === cp.id ? 'cur' : ''}"><div class="grow"><b>${esc(p.name)}</b> <span class="muted small">${esc(p.code || '')}</span><div class="muted small">${n} records${p.lat != null ? ' · site location set' : ''}${p.programme?.length ? ' · ' + p.programme.length + ' activities' : ''}</div></div>
      <button class="btn small" data-editproj="${p.id}">Edit</button>${p.id !== cp.id ? `<button class="btn small" data-useproj="${p.id}">Use</button>` : ''}</div>`;
  }).join('');
  $('progFor').textContent = 'for ' + cp.name;
  const prog = cp.programme || [];
  $('progInfo').textContent = prog.length ? `${prog.length} activities loaded${prog.some(a => a.sample) ? ' (example list, load your own)' : ''}${prog.filter(a => a.start).length ? ', ' + prog.filter(a => a.start).length + ' with dates' : ''}.` : 'No programme loaded.';
  $('sName').value = S.settings.name || ''; $('sLive').checked = !!S.settings.live; $('sKeepAudio').checked = !!S.settings.keepAudio; $('sAutoMic').checked = !!S.settings.autoMic;
  $('sAKey').value = S.settings.aKey || ''; $('sAModel').value = S.settings.aModel || 'claude-opus-5-5'; $('sAutoAI').checked = S.settings.autoAI !== false;
  $('dueDays').innerHTML = DUE_TYPES.map(t => `<label class="field"><span>${esc(t)}</span><input type="number" inputmode="numeric" min="0" data-dued="${esc(t)}" value="${esc((S.settings.dueDays || {})[t] ?? '')}"></label>`).join('');
  $('sKey').value = S.settings.key || ''; $('sModel').value = S.settings.model || 'gpt-4o-mini-transcribe'; $('sPrompt').value = S.settings.prompt || '';
  $('ver').textContent = VERSION + (SRec ? '' : ' · live transcript not supported in this browser');
  (async () => {
    try {
      const e = await navigator.storage.estimate(); const pers = await navigator.storage.persisted?.();
      $('storageInfo').textContent = `${S.items.length} records using about ${fmtMB(e.usage || 0)}${e.quota ? ' of ' + fmtMB(e.quota) + ' available' : ''}. ${pers ? 'Storage is protected from automatic clean-up.' : 'Add the app to your Home Screen so iOS keeps this data.'} Export or back up regularly.`;
    } catch { $('storageInfo').textContent = `${S.items.length} records.`; }
  })();
}
async function editProject(p) {
  const isNew = !p; p = p || { id: uid(), name: '', code: '', address: '', lat: null, lon: null, radius: 500, seq: 0, programme: [] };
  const body = `<label class="field"><span>Project name</span><input id="pjName" value="${esc(p.name)}" placeholder="e.g. 120 Smith St Parramatta"></label>
    <label class="field"><span>Project number or short code (starts each photo reference)</span><input id="pjCode" value="${esc(p.code)}" placeholder="e.g. 2417" maxlength="12"></label>
    <label class="field"><span>Site address</span><input id="pjAddr" value="${esc(p.address)}"></label>
    <div class="field"><span>Site location (the app switches to this project when you are on site)</span>
      <div class="row gap" style="margin-top:0"><button class="btn grow" id="pjHere" type="button">Use where I am now</button><span id="pjLL" class="muted small">${p.lat != null ? p.lat.toFixed(5) + ', ' + p.lon.toFixed(5) : 'Not set'}</span></div></div>
    <label class="field"><span>On-site radius (metres)</span><input id="pjRad" type="number" inputmode="numeric" value="${p.radius || 500}"></label>`;
  const btns = [{ label: 'Cancel', value: 'cancel' }];
  if (!isNew && S.projects.length > 1) btns.push({ label: 'Delete', value: 'delete', cls: 'danger' });
  btns.push({ label: 'Save', value: 'save', cls: 'primary', validate: () => { if (!$('pjName').value.trim()) { $('pjName').focus(); return false; } return true; } });
  let ll = p.lat != null ? { lat: p.lat, lon: p.lon } : null;
  const pr = dialog(isNew ? 'New project' : 'Edit project', body, btns);
  $('pjHere').onclick = async () => { $('pjLL').textContent = 'Getting GPS…'; const f = await getFix(); if (f) { ll = { lat: f.lat, lon: f.lon }; $('pjLL').textContent = `${f.lat.toFixed(5)}, ${f.lon.toFixed(5)} ±${Math.round(f.acc)} m`; if (!$('pjAddr').value && navigator.onLine) revGeo(f.lat, f.lon).then(a => { if (!$('pjAddr').value) $('pjAddr').value = a.address; }).catch(() => { }); } else $('pjLL').textContent = 'No GPS fix. Check location permission.'; };
  const v = await pr;
  if (v === 'delete') {
    const n = S.items.filter(x => x.projectId === p.id).length;
    if (n) { await dialog('Project has records', `<p>${n} records belong to ${esc(p.name)}. Move or delete them first.</p>`, [{ label: 'OK', value: 1 }]); return; }
    S.projects = S.projects.filter(x => x !== p); if (S.settings.projectId === p.id) S.settings.projectId = S.projects[0].id;
  } else if (v === 'save') {
    p.name = $('pjName').value.trim(); p.code = clean($('pjCode').value).replace(/ /g, '') || p.name.split(/\s+/).map(w => w[0]).join('').toUpperCase().slice(0, 4) || 'P';
    p.address = $('pjAddr').value.trim(); p.radius = Math.max(50, +$('pjRad').value || 500); if (ll) { p.lat = ll.lat; p.lon = ll.lon; }
    if (isNew) { S.projects.push(p); S.settings.projectId = p.id; }
  } else return;
  await saveProjects(); await saveSettings(); renderAll();
}
async function pickProject() {
  const body = `<div class="picklist">${S.projects.map(p => `<button data-val="${p.id}" class="${p.id === curProj().id ? 'on' : ''}">${esc(p.name)} <span class="muted small">${esc(p.code || '')}</span></button>`).join('')}<button data-val="__new">+ New project</button></div>`;
  const v = await dialog('Project', body, [{ label: 'Close', value: null }]);
  if (v === '__new') return editProject(null);
  if (v) { S.settings.projectId = v; S.lastAuto = v; await saveSettings(); renderAll(); }
}
async function editListText(key, title) {
  const v = await dialog(title, `<textarea id="ltxt" spellcheck="false">${esc(listToText(S.lists[key]))}</textarea>`, [{ label: 'Reset to defaults', value: 'reset' }, { label: 'Cancel', value: null }, { label: 'Save', value: 'save', cls: 'primary' }]);
  if (v === 'save') S.lists[key] = parseList($('ltxt').value.split('\n'));
  else if (v === 'reset') { if (!(await confirmDlg('Reset list', 'Replace this list with the built-in defaults?', 'Reset', 'danger'))) return; S.lists[key] = defaultLists()[key]; }
  else return;
  await saveLists(); toast('Saved'); renderAll();
}

/* ---------------- programme import ---------------- */
let libsP = {};
function loadLib(src) { return libsP[src] = libsP[src] || new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => { delete libsP[src]; rej(new Error('Could not load ' + src)); }; document.head.appendChild(s); }); }
const loadExcel = () => loadLib('vendor/exceljs.min.js');
const loadZip = () => loadLib('vendor/jszip.min.js');
function parseCSV(t) {
  const rows = []; let row = [], f = '', q = false;
  const sep = (t.split('\n')[0].match(/\t/g) || []).length > (t.split('\n')[0].match(/,/g) || []).length ? '\t' : ',';
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true; else if (c === sep) { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && t[i + 1] === '\n') i++; row.push(f); rows.push(row); row = []; f = ''; }
    else f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows;
}
const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
function toYMD(v) {
  if (v == null || v === '') return '';
  if (v instanceof Date && !isNaN(v)) return v.getUTCFullYear() + '-' + p2(v.getUTCMonth() + 1) + '-' + p2(v.getUTCDate());
  if (typeof v === 'number' && v > 20000 && v < 80000) { const d = new Date(Date.UTC(1899, 11, 30) + v * 864e5); return toYMD(d); }
  const s = String(v); let m;
  const Y = y => (y = +y) < 100 ? 2000 + y : y;
  if ((m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})/))) return m[1] + '-' + p2(m[2]) + '-' + p2(m[3]);
  if ((m = s.match(/(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})/))) return Y(m[3]) + '-' + p2(m[2]) + '-' + p2(m[1]);
  if ((m = s.match(/(\d{1,2})[\s\-]([A-Za-z]{3})[a-z]*[\s\-,]+(\d{2,4})/)) && MON[m[2].toLowerCase()]) return Y(m[3]) + '-' + p2(MON[m[2].toLowerCase()]) + '-' + p2(m[1]);
  return '';
}
function matchTrade(s) {
  s = String(s || '').trim(); if (!s) return '';
  const n = norm(s);
  const hit = S.lists.trades.find(t => norm(t.name) === n) || S.lists.trades.find(t => t.name.split('/').some(part => has(n, part))) || S.lists.trades.find(t => t.kw.some(k => has(n, k)));
  return hit ? hit.name : s;
}
function cellVal(v) {
  if (v == null) return '';
  if (v instanceof Date) return v;
  if (typeof v === 'object') { if (v.richText) return v.richText.map(r => r.text).join(''); if ('result' in v) return cellVal(v.result); if (v.text) return cellVal(v.text); return ''; }
  return v;
}
function tableToActs(rows) {
  let h = -1; const map = {};
  for (let r = 0; r < Math.min(rows.length, 25) && h < 0; r++) {
    const cells = rows[r].map(c => String(c instanceof Date ? '' : (c ?? '')).trim().toLowerCase());
    const ni = cells.findIndex(c => /^(task name|activity name|activity description|description|task|activity|activities|name|title|item)$/.test(c));
    if (ni < 0) continue;
    h = r; map.name = ni;
    cells.forEach((c, i) => {
      if (i === ni || !c) return;
      if (map.id == null && /^(activity id|task id|id|unique id|wbs|code|activity code|ref|no\.?|number|task code)$/.test(c)) map.id = i;
      else if (map.start == null && /start/.test(c)) map.start = i;
      else if (map.finish == null && /(finish|end|complet)/.test(c)) map.finish = i;
      else if (map.trade == null && /(trade|resource|subcontract|discipline|responsib|package|contractor)/.test(c)) map.trade = i;
      else if (map.kw == null && /keyword/.test(c)) map.kw = i;
    });
  }
  if (h < 0) { // no header: either "name" or "id, name, ..." columns
    const r0 = rows.find(r => r.some(c => String(c ?? '').trim())) || [];
    const looksId = c => /^[A-Za-z]{0,4}[\-.]?\d[\w.\-]*$/.test(String(c ?? '').trim());
    if (looksId(r0[0]) && String(r0[1] ?? '').trim()) { map.id = 0; map.name = 1; map.start = 2; map.finish = 3; map.trade = 4; } else map.name = 0;
  }
  const acts = [];
  for (let r = h + 1; r < rows.length; r++) {
    const row = rows[r]; const name = String(cellVal(row[map.name]) ?? '').trim(); if (!name) continue;
    acts.push({
      id: map.id != null ? String(cellVal(row[map.id]) ?? '').trim() : '', name,
      start: map.start != null ? toYMD(cellVal(row[map.start])) : '', finish: map.finish != null ? toYMD(cellVal(row[map.finish])) : '',
      trade: map.trade != null ? matchTrade(cellVal(row[map.trade])) : '',
      kw: map.kw != null ? String(cellVal(row[map.kw]) || '').split(/[,;]/).map(s => s.trim().toLowerCase()).filter(Boolean) : []
    });
  }
  return acts;
}
async function readTable(file) {
  if (/\.xlsx$/i.test(file.name) || /spreadsheetml/.test(file.type)) {
    await loadExcel(); const wb = new ExcelJS.Workbook(); await wb.xlsx.load(await file.arrayBuffer());
    let best = null; wb.eachSheet(ws => { if (!best || ws.actualRowCount > best.actualRowCount) best = ws; });
    const rows = []; best.eachRow({ includeEmpty: true }, (row) => { const a = []; row.eachCell({ includeEmpty: true }, (c, i) => { a[i - 1] = cellVal(c.value); }); rows.push(a); });
    return rows;
  }
  if (/\.xls$/i.test(file.name)) throw new Error('Old .xls files are not supported. Save as .xlsx or CSV first.');
  return parseCSV(await file.text());
}
async function importProgramme(file) {
  try {
    const acts = tableToActs(await readTable(file));
    if (!acts.length) { toast('No activities found in that file', 5000); return; }
    const p = curProj();
    const v = await dialog('Programme', `<p>Found <b>${acts.length}</b> activities${acts.filter(a => a.start).length ? `, ${acts.filter(a => a.start).length} with dates` : ''}${acts.filter(a => a.trade).length ? `, ${acts.filter(a => a.trade).length} with a trade` : ''}.</p><p class="muted small">First: ${esc(acts.slice(0, 3).map(a => (a.id ? a.id + ' ' : '') + a.name).join('; '))}</p>`, [{ label: 'Cancel', value: null }, { label: `Load into ${p.name}`, value: 1, cls: 'primary' }]);
    if (!v) return; p.programme = acts; await saveProjects(); renderSettings(); toast('Programme loaded');
  } catch (e) { toast(e.message || 'Could not read file', 6000); }
}
async function importTrades(file) {
  try {
    const rows = (await readTable(file)).filter(r => String(cellVal(r[0]) ?? '').trim());
    let start = 0; if (/^(trade|trades|name|package)s?$/i.test(String(cellVal(rows[0]?.[0]) ?? '').trim())) start = 1;
    const list = rows.slice(start).map(r => ({ name: String(cellVal(r[0])).trim(), kw: String(cellVal(r[1]) ?? '').split(/[,;]/).map(s => s.trim().toLowerCase()).filter(Boolean) }));
    if (!list.length) { toast('No trades found', 4000); return; }
    const v = await dialog('Trade list', `<p>Found <b>${list.length}</b> trades.</p>`, [{ label: 'Cancel', value: null }, { label: 'Add to list', value: 'add' }, { label: 'Replace list', value: 'rep', cls: 'primary' }]);
    if (!v) return;
    if (v === 'rep') S.lists.trades = list; else { for (const t of list) if (!S.lists.trades.some(x => x.name.toLowerCase() === t.name.toLowerCase())) S.lists.trades.push(t); }
    await saveLists(); toast('Trade list updated'); renderAll();
  } catch (e) { toast(e.message || 'Could not read file', 6000); }
}
async function editProgText() {
  const p = curProj();
  const txt = (p.programme || []).map(a => [a.id, a.name, a.start, a.finish, a.trade].join(' | ')).join('\n');
  const v = await dialog('Programme for ' + p.name, `<p class="muted small">One per line: ID | Activity | Start (YYYY-MM-DD) | Finish | Trade. Only the activity is required.</p><textarea id="ptxt" spellcheck="false">${esc(txt)}</textarea>`, [{ label: 'Cancel', value: null }, { label: 'Save', value: 1, cls: 'primary' }]);
  if (!v) return;
  p.programme = $('ptxt').value.split('\n').map(l => l.split('|').map(s => s.trim())).filter(a => a.length === 1 ? a[0] : a[1]).map(a => a.length === 1 ? { id: '', name: a[0], start: '', finish: '', trade: '', kw: [] } : { id: a[0] || '', name: a[1], start: toYMD(a[2]), finish: toYMD(a[3]), trade: a[4] ? matchTrade(a[4]) : '', kw: [] });
  await saveProjects(); renderSettings(); toast('Programme saved');
}

/* ---------------- export ---------------- */
function exportItems() {
  const pid = $('xProject').value, from = $('xFrom').value, to = $('xTo').value, only = $('xOnly').value;
  return S.items.filter(it => {
    if (pid !== '*' && it.projectId !== pid) return false;
    const d = ymdLocal(new Date(it.takenAt)); if (from && d < from) return false; if (to && d > to) return false;
    if (only === 'notexported' && it.exported) return false;
    const cj = (it.categories || []).join(' ');
    if (only === 'safety' && !(/safety/i.test(cj) || it.safety)) return false;
    if (only === 'quality' && !/quality|defect/i.test(cj)) return false;
    if (only === 'claims' && !/variation|claim|delay|eot|damage/i.test(cj)) return false;
    if (only === 'open' && !/Open|Ready/.test(it.status || '')) return false;
    if (only === 'reviewed' && !it.reviewed) return false;
    return true;
  }).sort((a, b) => a.takenAt.localeCompare(b.takenAt));
}
function renderExportSummary() {
  const items = exportItems(); const photos = items.filter(x => x.kind === 'photo'), vids = items.filter(x => x.kind === 'video');
  let size = photos.reduce((s, x) => s + (x.size || 0), 0) * (($('xStamp').checked ? 0.8 : 0) + ($('xOrig').checked || !$('xStamp').checked ? 1 : 0));
  if ($('xVideo').checked) size += vids.reduce((s, x) => s + (x.size || 0), 0);
  if ($('xAudio').checked) size += items.reduce((s, x) => s + (x.voices || []).filter(c => c.audioId).reduce((a, c) => a + c.dur * 12000, 0), 0);
  $('xSummary').innerHTML = items.length ? `${items.length} records (${photos.length} photos, ${vids.length} videos). Zip about ${fmtMB(size)}.${size > 700e6 ? ' <span style="color:var(--red)">That is large for a phone. Export a shorter date range or leave videos out.</span>' : ''}` : 'No records in this selection.';
  $('xZip').disabled = $('xXlsx').disabled = !items.length;
}
function setRange(r) {
  const t = new Date(); const today = ymdLocal(t);
  if (r === 'today') { $('xFrom').value = today; $('xTo').value = today; }
  if (r === 'week') { const d = new Date(t); d.setDate(d.getDate() - 6); $('xFrom').value = ymdLocal(d); $('xTo').value = today; }
  if (r === 'month') { $('xFrom').value = today.slice(0, 8) + '01'; $('xTo').value = today; }
  if (r === 'all') { $('xFrom').value = ''; $('xTo').value = ''; }
  renderExportSummary();
}
function progress(frac, label) { const p = $('xProgress'); p.hidden = frac == null; if (frac == null) return; p.firstElementChild.style.width = Math.round(frac * 100) + '%'; p.lastElementChild.textContent = label || ''; }
function stampLines(it) {
  const d = new Date(it.takenAt); const p = projById(it.projectId);
  return [
    `${it.ref} · ${p?.name || ''}${it.siteLoc ? ' · ' + it.siteLoc : ''}`,
    `${DAYS[d.getDay()]} ${fmtDate(d)} ${fmtTime(d)} ${it.tzName || ''}`,
    it.address || '',
    it.lat != null ? `${it.lat.toFixed(6)}, ${it.lon.toFixed(6)}${it.acc ? ' ±' + it.acc + ' m' : ''}` : 'No GPS',
    wxLine(it.weather),
    it.title || '',
    [(it.categories || []).join(', '), (it.trades || []).join(', '), it.activityName ? (it.activityId ? it.activityId + ' ' : '') + it.activityName : ''].filter(Boolean).join(' · '),
    [it.status && it.status !== 'Record' ? 'Status: ' + it.status : '', it.due ? `Due ${fmtDate(new Date(it.due + 'T12:00'))}${it.dueType ? ' (' + it.dueType + ')' : ''}` : '', it.resp ? 'Responsible: ' + it.resp : ''].filter(Boolean).join(' · '),
    (it.annos || []).length && it.showAnnos !== false ? '' : (it.note || transcriptOf(it)).replace(/\s+/g, ' ')
  ].filter(Boolean);
}
async function stampPhoto(it, blob, withAnnos = true) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image(); img.src = url; await img.decode();
    let W = img.naturalWidth, H = img.naturalHeight; const sc = Math.min(1, 4096 / Math.max(W, H), Math.sqrt(16e6 / (W * H)));
    W = Math.round(W * sc); H = Math.round(H * sc);
    const c = document.createElement('canvas'); c.width = W; c.height = H; const g = c.getContext('2d');
    g.drawImage(img, 0, 0, W, H);
    const fs = Math.max(14, Math.round(Math.min(W, H) * 0.026)), lh = fs * 1.32, pad = fs * 0.7, x0 = pad + fs * 0.4;
    const nLines = stampLines(it).length;
    if (withAnnos && it.showAnnos !== false) drawAnnotations(g, it, W, H, H - (nLines * lh + pad * 2));
    const font = (w) => `${w} ${fs}px -apple-system, "Helvetica Neue", Helvetica, Arial, sans-serif`;
    const lines = stampLines(it).map((l, i) => { g.font = font(i === 0 ? 700 : 500); return fitText(g, l, W - x0 - pad); });
    const bh = lines.length * lh + pad * 2;
    g.fillStyle = 'rgba(0,0,0,0.62)'; g.fillRect(0, H - bh, W, bh);
    g.fillStyle = '#ffaa00'; g.fillRect(0, H - bh, Math.max(5, fs * 0.28), bh);
    g.textBaseline = 'top';
    lines.forEach((l, i) => { g.font = font(i === 0 ? 700 : 500); g.fillStyle = i === 0 ? '#ffcc55' : '#fff'; g.fillText(l, x0, H - bh + pad + i * lh); });
    const out = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.9));
    c.width = c.height = 0; return out;
  } finally { URL.revokeObjectURL(url); }
}
function fitText(g, s, w) { if (g.measureText(s).width <= w) return s; let lo = 0, hi = s.length; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (g.measureText(s.slice(0, m) + '…').width <= w) lo = m; else hi = m - 1; } return s.slice(0, lo) + '…'; }
const COLS = [
  ['Ref', 'ref', 11], ['Photo', 'thumb', 14], ['Summary', 'title', 30], ['File', 'file', 38], ['Type', 'kind', 7], ['Project', 'project', 22], ['Project no.', 'code', 11],
  ['Date', 'date', 11], ['Time', 'time', 7], ['Day', 'day', 5], ['Time zone', 'tz', 8], ['Time source', 'timeSource', 16],
  ['Where on site', 'siteLoc', 18], ['Address', 'address', 36], ['Latitude', 'lat', 11], ['Longitude', 'lon', 11], ['GPS accuracy (m)', 'acc', 9], ['Altitude (m)', 'alt', 8], ['GPS source', 'gpsSource', 16], ['Map', 'map', 7],
  ['Category', 'category', 24], ['Trade', 'trade', 26], ['Programme ID', 'actId', 11], ['Programme activity', 'actName', 30], ['Safety topic', 'safety', 22],
  ['Priority', 'priority', 9], ['Status', 'status', 12], ['Due date', 'due', 11], ['Due for', 'dueType', 14], ['Responsible', 'resp', 16], ['Annotations on photo', 'annos', 44], ['Note', 'note', 40], ['Voice transcript', 'transcript', 50], ['Voice note file(s)', 'audioFiles', 30],
  ['Weather', 'wdesc', 15], ['Temp (°C)', 'temp', 8], ['Feels like (°C)', 'feels', 8], ['Humidity (%)', 'rh', 8], ['Wind (km/h)', 'wind', 8], ['Wind dir', 'windDir', 7], ['Gusts (km/h)', 'gust', 8],
  ['Rain this hour (mm)', 'precip', 9], ['Rain so far today (mm)', 'rainToday', 10], ['Day max / min (°C)', 'tmm', 10], ['Weather source', 'wsrc', 26],
  ['Filing folder', 'folder', 28], ['Video length (s)', 'duration', 8], ['Original size (MB)', 'mb', 8], ['Recorded by', 'by', 14], ['Approved', 'reviewed', 9], ['Filled in by', 'filledBy', 12], ['Exported before', 'exported', 11], ['Record ID', 'id', 16]
];
async function buildWorkbook(items, paths, opts) {
  await loadExcel();
  const wb = new ExcelJS.Workbook(); wb.creator = 'Site Record'; wb.created = new Date();
  const ws = wb.addWorksheet('Site record', { views: [{ state: 'frozen', xSplit: 1, ySplit: 1 }] });
  ws.columns = COLS.filter(c => opts.thumbs || c[1] !== 'thumb').map(([header, key, width]) => ({ header, key, width }));
  const hdr = ws.getRow(1); hdr.font = { bold: true, color: { argb: 'FFFFFFFF' } }; hdr.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF13243A' } }; hdr.alignment = { vertical: 'middle', wrapText: true }; hdr.height = 32;
  items.forEach((it, i) => {
    const d = new Date(it.takenAt); const p = projById(it.projectId) || {}; const w = it.weather || {}; const P = paths[it.id] || {};
    const row = ws.addRow({
      ref: it.ref, file: P.main ? { text: P.main.split('/').pop(), hyperlink: encodeURI(P.main) } : baseName(it) + '.' + extFor(it.mime, it.kind), kind: it.kind === 'video' ? 'Video' : 'Photo',
      project: p.name || '', code: p.code || '',
      date: new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())), time: new Date(Date.UTC(1899, 11, 30, d.getHours(), d.getMinutes(), d.getSeconds())), day: DAYS[d.getDay()], tz: it.tzName || '', timeSource: it.timeSource || '',
      siteLoc: it.siteLoc || '', address: it.address || '', lat: it.lat != null ? +it.lat.toFixed(6) : null, lon: it.lon != null ? +it.lon.toFixed(6) : null, acc: it.acc ?? null, alt: it.alt ?? null, gpsSource: it.gpsSource || '',
      map: it.lat != null ? { text: 'Map', hyperlink: `https://maps.google.com/?q=${it.lat.toFixed(6)},${it.lon.toFixed(6)}` } : '',
      title: it.title || '', category: (it.categories || []).join('; '), trade: (it.trades || []).join('; '),
      due: it.due ? new Date(Date.UTC(+it.due.slice(0, 4), +it.due.slice(5, 7) - 1, +it.due.slice(8, 10))) : null, dueType: it.dueType || '',
      annos: (it.annos || []).map((a, k) => `${k + 1}. ${a.topic}: ${a.text}`).join('\n'), reviewed: it.reviewed ? 'Yes' : 'No', filledBy: it.aiDone ? 'AI + user' : 'App + user', actId: it.activityId || '', actName: it.activityName || '', safety: it.safety || '', priority: it.priority || '', status: it.status || '', resp: it.resp || '',
      note: it.note || '', transcript: transcriptOf(it), audioFiles: (P.audio || []).join('\n'),
      wdesc: w.desc || '', temp: w.temp ?? null, feels: w.feels ?? null, rh: w.rh ?? null, wind: w.wind ?? null, windDir: w.windDir || '', gust: w.gust ?? null, precip: w.precip ?? null, rainToday: w.rainToday ?? null,
      tmm: w.tmax != null ? `${w.tmax} / ${w.tmin}` : '', wsrc: w.src || '', folder: P.folder || folderFor(it, opts.folders).join('/'), duration: it.duration ?? null, mb: it.size ? +(it.size / 1048576).toFixed(1) : null,
      by: it.recordedBy || '', exported: it.exported ? it.exported.slice(0, 10) : '', id: it.id
    });
    row.alignment = { vertical: 'top', wrapText: true };
    row.getCell('date').numFmt = 'dd/mm/yyyy'; row.getCell('due').numFmt = 'dd/mm/yyyy'; row.getCell('time').numFmt = 'hh:mm';
    for (const k of ['file', 'map']) { const c = row.getCell(k); if (c.value && c.value.hyperlink) c.font = { color: { argb: 'FF0563C1' }, underline: true }; }
    if (opts.thumbs) {
      row.height = 66;
      if (it.thumb && it.thumb.startsWith('data:image/jpeg')) {
        const id = wb.addImage({ base64: it.thumb, extension: 'jpeg' });
        const r = (it.w && it.h) ? it.w / it.h : 1.33; const h = 82, wd = Math.min(96, h * r);
        ws.addImage(id, { tl: { col: 1.05, row: i + 1.05 }, ext: { width: wd, height: r >= 1 ? wd / r : h }, editAs: 'oneCell' });
      }
    }
  });
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columns.length } };
  // summary sheet
  const sm = wb.addWorksheet('Summary');
  sm.columns = [{ header: 'Group', key: 'g', width: 16 }, { header: 'Value', key: 'v', width: 40 }, { header: 'Count', key: 'n', width: 8 }];
  sm.getRow(1).font = { bold: true };
  const count = (label, f) => { const m = {}; items.forEach(it => { const k = f(it) || '(none)'; m[k] = (m[k] || 0) + 1; }); Object.entries(m).sort((a, b) => b[1] - a[1]).forEach(([k, n]) => sm.addRow({ g: label, v: k, n })); sm.addRow({}); };
  sm.addRow({ g: 'Records', v: `${items.length} (${items.filter(x => x.kind === 'photo').length} photos, ${items.filter(x => x.kind === 'video').length} videos)` });
  if (items.length) sm.addRow({ g: 'Period', v: `${fmtDate(new Date(items[0].takenAt))} to ${fmtDate(new Date(items[items.length - 1].takenAt))}` });
  sm.addRow({ g: 'Exported', v: new Date().toLocaleString('en-AU') }); sm.addRow({});
  const countMulti = (label, f) => { const m = {}; items.forEach(it => { const v = f(it); (v.length ? v : ['(none)']).forEach(k => { m[k] = (m[k] || 0) + 1; }); }); Object.entries(m).sort((a, b) => b[1] - a[1]).forEach(([k, n]) => sm.addRow({ g: label, v: k, n })); sm.addRow({}); };
  countMulti('Category', x => x.categories || []); countMulti('Trade', x => x.trades || []); count('Programme', x => x.activityName ? (x.activityId + ' ' + x.activityName).trim() : ''); count('Safety', x => x.safety); count('Status', x => x.status); count('Approved', x => x.reviewed ? 'Yes' : 'No');
  const ab = wb.addWorksheet('About');
  ab.getColumn(1).width = 110;
  ['Site Record export. One row per photo or video.',
    'File: click to open the media file. This works when the Excel file is kept in the same folder as the unzipped Media folder.',
    'Photos in the Media folder have the date, time, location and weather burnt in. Files ending _original are untouched camera files with their metadata.',
    'Time source: "Camera" means the time the photo was taken. "Photo metadata" means it was read from the photo. "File date (check)" means it may be the date it was saved instead.',
    'GPS: from the phone at the moment of capture, accuracy in metres. Address: OpenStreetMap (Nominatim), © OpenStreetMap contributors.',
    'Weather: Open-Meteo (open-meteo.com), model data for that location and hour, not an on-site weather station reading.',
    'Voice transcript: from Apple speech recognition or OpenAI transcription, edited by the user where needed. Check before relying on it; the voice note audio is included as the original record.'
  ].forEach(t => ab.addRow([t]).alignment = { wrapText: true });
  const buf = await wb.xlsx.writeBuffer();
  return new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}
let exporting = false;
async function doExport(withMedia) {
  if (exporting) return; exporting = true; $('xResult').hidden = true;
  const btns = [$('xZip'), $('xXlsx')]; btns.forEach(b => b.disabled = true);
  try {
    const items = exportItems(); if (!items.length) return;
    const opts = { folders: $('xFolders').value, annos: $('xAnnos').checked, stamp: $('xStamp').checked, orig: $('xOrig').checked, video: $('xVideo').checked, audio: $('xAudio').checked, thumbs: $('xThumbs').checked };
    S.settings.xFolders = opts.folders; saveSettings();
    const pid = $('xProject').value; const p = pid === '*' ? null : projById(pid);
    const from = ymdLocal(new Date(items[0].takenAt)), to = ymdLocal(new Date(items[items.length - 1].takenAt));
    const stem = clean(`SiteRecord_${p ? (p.code || p.name) : 'All'}_${from}${to !== from ? '_to_' + to : ''}`).replace(/ /g, '-');
    const paths = {}; const used = new Set();
    const uniq = path => { let p0 = path, n = 2; while (used.has(p0.toLowerCase())) p0 = path.replace(/(\.[^.]+)$/, `_${n++}$1`); used.add(p0.toLowerCase()); return p0; };
    let zip = null;
    if (withMedia) { progress(0.01, 'Preparing…'); await loadZip(); zip = new JSZip(); }
    for (let i = 0; i < items.length; i++) {
      const it = items[i]; const folder = ['Media', ...folderFor(it, opts.folders)].join('/'); const base = baseName(it);
      const P = paths[it.id] = { folder, audio: [] };
      if (withMedia) {
        progress(0.02 + 0.6 * i / items.length, `Adding ${i + 1} of ${items.length}`);
        const blob = await getBlob(it.mediaId);
        if (blob && it.kind === 'photo') {
          let stamped = null;
          if (opts.stamp) { try { stamped = await stampPhoto(it, blob, opts.annos); } catch { stamped = null; } }
          if (stamped) { P.main = uniq(`${folder}/${base}.jpg`); zip.file(P.main, stamped, { binary: true }); }
          if (!stamped || opts.orig) { const op = uniq(`${folder}/${base}${stamped ? '_original' : ''}.${extFor(it.mime, it.kind)}`); zip.file(op, blob, { binary: true }); if (!P.main) P.main = op; }
        } else if (blob && it.kind === 'video' && opts.video) { P.main = uniq(`${folder}/${base}.${extFor(it.mime, it.kind)}`); zip.file(P.main, blob, { binary: true }); }
        if (opts.audio) {
          let n = 1;
          for (const c of it.voices || []) {
            if (!c.audioId) continue; const ab = await getBlob(c.audioId); if (!ab) continue;
            const ap = uniq(`${folder}/${base}_voice${n++}.${extFor(c.mime)}`); zip.file(ap, ab, { binary: true }); P.audio.push(ap);
          }
        }
      }
    }
    progress(withMedia ? 0.65 : 0.3, 'Building Excel…');
    const xlsx = await buildWorkbook(items, paths, opts);
    let out, name;
    if (withMedia) {
      zip.file(stem + '.xlsx', xlsx, { binary: true });
      out = await zip.generateAsync({ type: 'blob', compression: 'STORE', streamFiles: true, mimeType: 'application/zip' }, m => progress(0.65 + 0.35 * m.percent / 100, 'Zipping ' + Math.round(m.percent) + '%'));
      name = stem + '.zip';
    } else { out = xlsx; name = stem + '.xlsx'; }
    const stampT = new Date().toISOString();
    for (const it of items) { if (!it.exported) { it.exported = stampT; await saveItem(it); } }
    progress(null); offerFile(out, name);
  } catch (e) { progress(null); toast('Export failed: ' + (e.message || e), 8000); console.error(e); }
  finally { exporting = false; btns.forEach(b => b.disabled = false); renderExportSummary(); }
}
let lastURL = null;
function offerFile(blob, name) {
  if (lastURL) URL.revokeObjectURL(lastURL); lastURL = URL.createObjectURL(blob);
  const file = new File([blob], name, { type: blob.type });
  const canShare = !!(navigator.canShare && navigator.canShare({ files: [file] }));
  const r = $('xResult'); r.hidden = false;
  r.innerHTML = `<b>${esc(name)}</b> <span class="muted">(${fmtMB(blob.size)})</span> is ready.
    <div class="row gap wrap">${canShare ? '<button id="rShare" class="btn primary grow">Share or Save to Files</button>' : ''}<a class="btn grow" href="${lastURL}" download="${esc(name)}">Download</a></div>
    <p class="muted small">On iPhone, Share then "Save to Files" (or OneDrive, Teams, Mail). Open the zip on a computer and keep the Excel file next to the Media folder so the file links work.</p>`;
  if (canShare) $('rShare').onclick = async () => { try { await navigator.share({ files: [file], title: name }); } catch (e) { if (e.name !== 'AbortError') toast('Sharing failed, use Download instead'); } };
}

/* ---------------- backup / restore ---------------- */
async function backup() {
  try {
    toast('Preparing backup…', 20000); await loadZip(); const zip = new JSZip();
    const blobs = {};
    for (const it of S.items) {
      for (const id of [it.mediaId, ...(it.voices || []).map(c => c.audioId)]) { if (!id) continue; const b = await getBlob(id); if (b) { zip.file('blobs/' + id, b, { binary: true }); blobs[id] = b.type; } }
    }
    const settings = { ...S.settings, key: '' };
    zip.file('data.json', JSON.stringify({ app: 'site-record', version: VERSION, at: new Date().toISOString(), settings, projects: S.projects, lists: S.lists, items: S.items, blobs }));
    const out = await zip.generateAsync({ type: 'blob', compression: 'STORE', mimeType: 'application/zip' });
    $('toast').hidden = true;
    showView('export'); offerFile(out, `SiteRecord_backup_${ymdLocal(new Date())}.zip`);
  } catch (e) { toast('Backup failed: ' + e.message, 6000); }
}
async function restore(file) {
  try {
    await loadZip(); const zip = await JSZip.loadAsync(file); const j = JSON.parse(await zip.file('data.json').async('string'));
    if (j.app !== 'site-record') throw new Error('Not a Site Record backup');
    const newItems = j.items.filter(it => !S.items.some(x => x.id === it.id));
    if (!(await confirmDlg('Restore backup', `Add ${newItems.length} records and ${j.projects.filter(p => !projById(p.id)).length} projects from this backup? Existing records are kept.`, 'Restore'))) return;
    toast('Restoring…', 60000);
    for (const p of j.projects) { const ex = projById(p.id); if (!ex) S.projects.push(p); else ex.seq = Math.max(ex.seq || 0, p.seq || 0); }
    for (const it of newItems) {
      for (const id of [it.mediaId, ...(it.voices || []).map(c => c.audioId)]) { if (!id) continue; const f = zip.file('blobs/' + id); if (f) await DB.put('blobs', { id, blob: new Blob([await f.async('arraybuffer')], { type: j.blobs[id] || '' }) }); }
      await DB.put('items', it); S.items.push(it);
    }
    S.items.sort((a, b) => b.takenAt.localeCompare(a.takenAt));
    await saveProjects(); toast(`Restored ${newItems.length} records`); renderAll();
  } catch (e) { toast('Restore failed: ' + e.message, 6000); }
}

/* ---------------- navigation and events ---------------- */
function showView(v) {
  document.querySelectorAll('.view').forEach(x => x.classList.toggle('active', x.id === 'v-' + v));
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('active', b.dataset.view === v));
  if (v === 'records') { fillFilterSelects(); renderRecords(); }
  if (v === 'export') { const keep = $('xProject').value; $('xProject').innerHTML = opt('*', 'All projects') + S.projects.map(p => opt(p.id, p.name)).join(''); $('xProject').value = keep && keep !== '' ? keep : curProj().id; if (!$('xProject').value) $('xProject').value = curProj().id; $('xFolders').value = S.settings.xFolders || 'category/trade'; renderExportSummary(); }
  if (v === 'settings') renderSettings();
  window.scrollTo(0, 0);
}
function renderAll() { renderTop(); renderToday(); renderBadge(); const a = document.querySelector('.view.active').id.slice(2); if (a !== 'capture') showView(a); }
function bind() {
  document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => showView(b.dataset.view));
  $('inPhoto').onchange = e => onFiles(e.target, 'camera');
  $('inVideo').onchange = e => onFiles(e.target, 'camera');
  $('inLib').onchange = e => onFiles(e.target, 'library');
  $('siteLoc').onchange = () => { S.settings.siteLoc = $('siteLoc').value.trim(); saveSettings(); };
  $('projBtn').onclick = pickProject;
  document.addEventListener('click', e => {
    const o = e.target.closest('[data-open]'); if (o) { openItem(o.dataset.open); return; }
    const mo = e.target.closest('[data-more]'); if (mo && S.cur) { pickMany(mo.dataset.more); return; }
    const ad = e.target.closest('[data-adel]'); if (ad && S.cur) { const it = S.cur; const x = it.annos.find(y => y.id === ad.dataset.adel); if (x && !x.user) it.hiddenTopics = [...(it.hiddenTopics || []), x.topic]; it.annos = it.annos.filter(y => y !== x); it.annosEdited = true; renderAnnos(); queueSave(); return; }
    const cm = e.target.closest('.chips button[data-f="categories"],.chips button[data-f="trades"]'); if (cm && S.cur) { setField(S.cur, cm.dataset.f, cm.dataset.v); return; }
    const c = e.target.closest('.chips button[data-f]'); if (c && S.cur) { const cur = c.dataset.f === 'activity' ? (S.cur.activityName ? S.cur.activityId + '|' + S.cur.activityName : '') : S.cur[c.dataset.f]; setField(S.cur, c.dataset.f, cur === c.dataset.v ? '' : c.dataset.v); return; }
    const ep = e.target.closest('[data-editproj]'); if (ep) { editProject(projById(ep.dataset.editproj)); return; }
    const up = e.target.closest('[data-useproj]'); if (up) { S.settings.projectId = up.dataset.useproj; S.lastAuto = up.dataset.useproj; saveSettings(); renderAll(); return; }
    const pl = e.target.closest('[data-play]'); if (pl && S.cur) { const c2 = S.cur.voices.find(x => x.id === pl.dataset.play); getBlob(c2?.audioId).then(b => { if (!b) return; const u = URL.createObjectURL(b); sheetURLs.push(u); const a = new Audio(u); a.play().catch(() => toast('Could not play audio')); }); return; }
    const dc = e.target.closest('[data-delclip]'); if (dc && S.cur) { (async () => { if (!(await confirmDlg('Remove recording', 'Remove this audio recording? The annotation text stays.', 'Remove', 'danger'))) return; const it = S.cur; const c2 = it.voices.find(x => x.id === dc.dataset.delclip); if (c2?.audioId) await DB.del('blobs', c2.audioId); it.voices = it.voices.filter(x => x !== c2); applySuggestions(it); await saveItem(it); renderVoice(); renderFiling(); })(); return; }
    const lb = e.target.closest('[data-list]'); if (lb) { editListText(lb.dataset.list, { trades: 'Trades', categories: 'Categories', safety: 'Safety topics' }[lb.dataset.list]); return; }
    const rg = e.target.closest('[data-range]'); if (rg) { setRange(rg.dataset.range); return; }
    if (e.target.id === 'moreRec') { recLimit += 150; renderRecords(); }
  });
  document.addEventListener('input', e => {
    const t = e.target; if (!S.cur) return;
    if (t.id === 'shNote') { const it = S.cur; it.note = t.value; growNote(); $('talkHint').textContent = ''; liveSuggest(); queueSave(); clearTimeout(aiTypeT); aiTypeT = setTimeout(() => { if (S.cur === it && !V.on) queueAnalyse(it); }, 4000); }
    else if (t.id === 'shLoc') { S.cur.siteLoc = t.value; S.cur.manual.siteLoc = true; S.cur.auto.siteLoc = false; liveSuggest(); queueSave(); }
    else if (t.id === 'shResp') { S.cur.resp = t.value; S.cur.manual.resp = true; S.cur.auto.resp = false; queueSave(); }
    else if (t.id === 'shTitle') { S.cur.title = t.value; S.cur.manual.title = true; S.cur.auto.title = false; queueSave(); }
    else if (t.dataset.atext || t.dataset.atopic) { const a = (S.cur.annos || []).find(x => x.id === (t.dataset.atext || t.dataset.atopic)); if (a) { if (t.dataset.atext) a.text = t.value; else a.topic = t.value; a.user = true; S.cur.annosEdited = true; renderAnnosLight(); liveSuggest(); queueSave(); } }
  });
  $('shSafety').onchange = e => setField(S.cur, 'safety', e.target.value);
  $('shActivity').onchange = e => setField(S.cur, 'activity', e.target.value);
  $('shPriority').onchange = e => setField(S.cur, 'priority', e.target.value);
  $('shStatus').onchange = e => setField(S.cur, 'status', e.target.value);
  $('shDue').onchange = e => setField(S.cur, 'due', e.target.value);
  $('shDueType').onchange = e => setField(S.cur, 'dueType', e.target.value);
  const approve = async () => { const it = S.cur; if (!it) return; if (V.on) await stopVoice(); it.reviewed = true; it.reviewAgain = false; it.reviewedAt = new Date().toISOString(); it.note = $('shNote').value; await saveItem(it); };
  $('shApprove').onclick = async () => { await approve(); await closeSheet(); };
  $('aShow').onchange = e => { if (!S.cur) return; S.cur.showAnnos = e.target.checked; renderAnnos(); queueSave(); };
  $('aAdd').onclick = addAnno;
  $('aRun').onclick = () => { const it = S.cur; if (!it) return; if (!navigator.onLine) { toast('No signal. It will analyse when you are back online.'); } it.aiDone = false; it.aiFails = 0; it.aiPending = true; aiQ.add(it.id); runAIQueue(it.id); };
  $('annoWrap').addEventListener('click', photoTap);
  const lay = $('annoLayer');
  lay.addEventListener('pointerdown', annoPointerDown); lay.addEventListener('pointermove', annoPointerMove);
  lay.addEventListener('pointerup', annoPointerUp); lay.addEventListener('pointercancel', annoPointerUp);
  addEventListener('resize', () => { if (S.cur) renderAnnos(); });
  $('bulkApprove').onclick = async () => { const list = S.bulkList || []; if (!list.length) return; if (!(await confirmDlg('Approve all', `Approve ${list.length} records as filled in?`, 'Approve'))) return; const t = new Date().toISOString(); for (const it of list) { it.reviewed = true; it.reviewedAt = t; await saveItem(it); } toast(`Approved ${list.length}`); renderLists(); renderRecords(); };
  $('shProject').onchange = e => { S.cur.projectId = e.target.value; S.cur.manual.activity = false; applySuggestions(S.cur); renderFiling(); renderStamp(); queueSave(); };
  $('micBtn').onclick = () => V.on ? stopVoice() : startVoice();
  $('shClose').onclick = closeSheet;
  $('shNext').onclick = () => { const kind = S.cur?.kind; (kind === 'video' ? $('inVideo') : $('inPhoto')).click(); approve().then(closeSheet); };
  $('shDelete').onclick = async () => {
    const it = S.cur; if (!it) return;
    if (!(await confirmDlg('Delete ' + it.ref, 'Delete this ' + it.kind + ', its voice notes and details from this phone? This cannot be undone.', 'Delete', 'danger'))) return;
    if (V.on) await stopVoice();
    await DB.del('blobs', it.mediaId); for (const c of it.voices || []) if (c.audioId) await DB.del('blobs', c.audioId);
    await DB.del('items', it.id); S.items = S.items.filter(x => x !== it); S.cur = null; $('sheet').hidden = true; renderLists(); toast('Deleted');
  };
  $('shShare').onclick = async () => {
    const it = S.cur; if (!it) return; const b = await getBlob(it.mediaId); if (!b) return;
    const f = new File([b], baseName(it) + '.' + extFor(it.mime, it.kind), { type: b.type || it.mime });
    const text = stampLines(it).join('\n');
    try { if (navigator.canShare?.({ files: [f] })) await navigator.share({ files: [f], text }); else { await navigator.clipboard.writeText(text); toast('Details copied'); } } catch (e) { if (e.name !== 'AbortError') toast('Sharing not available'); }
  };
  ['fSearch', 'fProject', 'fCategory', 'fTrade', 'fFlag'].forEach(id => $(id).addEventListener(id === 'fSearch' ? 'input' : 'change', () => { recLimit = 150; renderRecords(); }));
  ['xProject', 'xFrom', 'xTo', 'xOnly', 'xStamp', 'xOrig', 'xVideo', 'xAudio'].forEach(id => $(id).addEventListener('change', renderExportSummary));
  $('xZip').onclick = () => doExport(true); $('xXlsx').onclick = () => doExport(false);
  $('addProj').onclick = () => editProject(null);
  $('inProg').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) importProgramme(f); };
  $('inTrades').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) importTrades(f); };
  $('editProg').onclick = editProgText;
  $('clearProg').onclick = async () => { if (await confirmDlg('Clear programme', 'Remove all programme activities for ' + curProj().name + '?', 'Clear', 'danger')) { curProj().programme = []; await saveProjects(); renderSettings(); } };
  const sset = (id, key, prop = 'value') => $(id).addEventListener('change', () => { S.settings[key] = prop === 'checked' ? $(id).checked : $(id).value.trim(); saveSettings(); if (key === 'key') transcribeAll(); if (key === 'aKey' && S.settings.aKey) runAIQueue(); });
  sset('sName', 'name'); sset('sLive', 'live', 'checked'); sset('sKeepAudio', 'keepAudio', 'checked'); sset('sAutoMic', 'autoMic', 'checked'); sset('sKey', 'key'); sset('sAKey', 'aKey'); sset('sAModel', 'aModel'); sset('sAutoAI', 'autoAI', 'checked');
  $('dueDays').addEventListener('change', e => { const t = e.target.dataset.dued; if (!t) return; S.settings.dueDays[t] = e.target.value === '' ? '' : +e.target.value; saveSettings(); }); sset('sModel', 'model'); sset('sPrompt', 'prompt');
  $('backupBtn').onclick = backup;
  $('inRestore').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) restore(f); };
  $('enrichBtn').onclick = () => enrichAll(true);
  const net = () => { $('netChip').hidden = navigator.onLine; if (navigator.onLine) { maybeWx(); enrichAll(); runAIQueue(); } };
  addEventListener('online', net); addEventListener('offline', net); net();
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { renderGps(); maybeWx(); enrichAll(); } else if (V.on) stopVoice(); });
}

async function init() {
  // An old cached page with new code (or the reverse) can't work: clear the caches and reload once.
  if (window.SR_BUILD !== VERSION) {
    if (!sessionStorage.getItem('srReload')) {
      sessionStorage.setItem('srReload', '1');
      try { for (const r of (await navigator.serviceWorker?.getRegistrations?.()) || []) await r.unregister(); for (const k of await caches.keys()) await caches.delete(k); } catch { }
      location.reload(); return;
    }
  } else sessionStorage.removeItem('srReload');
  try { await load(); } catch (e) { document.body.innerHTML = '<p style="padding:20px">Storage is not available in this browser mode (' + esc(e.message) + '). Open the app in Safari, not a private tab.</p>'; return; }
  bind(); renderAll(); startGPS();
  $('installHint').hidden = !(isIOS && !standalone);
  if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('sw.js').catch(() => { });
  if (S.settings.firstRun) {
    S.settings.firstRun = false; await saveSettings();
    await editProject(curProj());
  }
  setTimeout(() => enrichAll(), 3000);
}
init();
