'use strict';
/* Site Record: photo annotations and automatic pre-filling.
   - Rule-based (offline, free): one annotation box per topic in the voice note / note,
     filing, status, due date and priority from keywords.
   - AI (optional, needs an Anthropic API key): Claude looks at the photo plus the note,
     places each arrow on the right spot and fills in every field.
   Loaded before app.js; uses app.js globals (S, $, esc, saveItem, ...) only at run time. */

const STATUSES = ['Record', 'Open', 'Ready for inspection', 'Closed'];
const DUE_TYPES = ['Rectify defect', 'Complete works', 'Submit notice', 'Submit claim', 'Respond to RFI', 'Inspection', 'Make safe', 'Other'];

/* ---------- helpers ---------- */
const sentenceSplit = t => String(t || '').replace(/\s+/g, ' ').split(/(?<=[.!?])\s+|\s*;\s*|\s+(?:also|and also|another thing|next|secondly|thirdly)[,:]?\s+/i).map(s => s.trim()).filter(s => s.length > 3);
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const WD = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/* ---------- due date parsing ---------- */
function parseDue(text, takenAt) {
  const t = ' ' + String(text || '').toLowerCase() + ' ';
  const base = new Date(takenAt); base.setHours(12, 0, 0, 0);
  let type = '';
  if (/\b(make safe|made safe|immediately|urgent(ly)?|straight away|asap)\b/.test(t) && /(safety|unsafe|hazard|danger|edge|fall|trip|exposed)/.test(t)) type = 'Make safe';
  else if (/\b(notice|notify|notification|delay notice|eot)\b/.test(t)) type = 'Submit notice';
  else if (/\b(claim|variation|backcharge|back charge|dayworks)\b/.test(t)) type = 'Submit claim';
  else if (/\brfi\b/.test(t)) type = 'Respond to RFI';
  else if (/\b(rectify|rectified|fix|repair|replace|make good|defect|redo|rework|patch)\b/.test(t)) type = 'Rectify defect';
  else if (/\b(inspect|inspection|hold point|sign off|certif)/.test(t)) type = 'Inspection';
  else if (/\b(complete|finish|finished|completion)\b/.test(t) && /\b(by|before|within|until)\b/.test(t)) type = 'Complete works';
  let date = null, m;
  if (/\b(today|by end of (the )?day|eod|close of business|cob)\b/.test(t)) date = base;
  else if (/\btomorrow\b/.test(t)) date = addDays(base, 1);
  else if ((m = t.match(/\b(?:within|in|next)\s+(\d+|one|two|three|four|five|six|seven|ten|fourteen|fourteen|twenty one|twenty-one|twenty eight|twenty-eight)\s+(business\s+|working\s+)?(day|days|week|weeks)\b/))) {
    const words = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, ten: 10, fourteen: 14, 'twenty one': 21, 'twenty-one': 21, 'twenty eight': 28, 'twenty-eight': 28 };
    let n = +m[1] || words[m[1]] || 0; const wk = /week/.test(m[3]);
    if (wk) date = addDays(base, n * 7);
    else if (m[2]) { date = new Date(base); while (n > 0) { date = addDays(date, 1); if (date.getDay() % 6) n--; } }
    else date = addDays(base, n);
  }
  else if (/\bend of (the )?week\b/.test(t)) date = addDays(base, (5 - base.getDay() + 7) % 7 || 7);
  else if (/\bnext week\b/.test(t)) date = addDays(base, 7);
  else if (/\bend of (the )?month\b/.test(t)) date = new Date(base.getFullYear(), base.getMonth() + 1, 0, 12);
  else if ((m = t.match(/\b(?:by|before|on|until|due)\s+(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?(?:[\/\-.](\d{1,2})(?:[\/\-.](\d{2,4}))?)?\b/)) && +m[1] <= 31) {
    let y = m[3] ? (+m[3] < 100 ? 2000 + +m[3] : +m[3]) : base.getFullYear(); let mo = m[2] ? +m[2] - 1 : base.getMonth();
    date = new Date(y, mo, +m[1], 12); if (!m[2] && date < base) date = new Date(y, mo + 1, +m[1], 12);
    if (m[2] && !m[3] && date < addDays(base, -1)) date.setFullYear(y + 1);
  }
  else if ((m = t.match(/\b(?:by|before|on|until|due|this|next)\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/))) {
    const wd = WD.indexOf(m[1]); let diff = (wd - base.getDay() + 7) % 7 || 7; if (/next\s/.test(m[0]) && diff < 7) diff += 0; date = addDays(base, diff);
  }
  return { type, date: date && !isNaN(date) ? ymdLocal(date) : '' };
}

/* ---------- rule-based annotations ---------- */
function topicOf(sentence) {
  const n = norm(sentence);
  const saf = scoreList(S.lists.safety, n, false)[0], trd = scoreList(S.lists.trades, n)[0], cat = scoreList(S.lists.categories, n)[0];
  const lab = x => x.name.split('/')[0].trim();
  if (saf && saf.score >= 2) return 'Safety: ' + lab(saf);
  if (trd && cat) return lab(cat) + ': ' + lab(trd);
  if (trd) return lab(trd);
  if (cat) return lab(cat);
  return 'Note';
}
function ruleAnnotations(it) {
  const text = [transcriptOf(it), it.note].filter(Boolean).join('. ');
  const groups = [];
  for (const s of sentenceSplit(text)) {
    const tp = topicOf(s); const g = groups.find(x => x.topic === tp);
    if (g) g.text += ' ' + s; else groups.push({ topic: tp, text: s });
  }
  return layoutBoxes(groups.slice(0, 6).map((g, i) => ({ id: uid(), topic: g.topic, text: g.text.length > 160 ? g.text.slice(0, 157) + '…' : g.text, x: 0.4 + 0.2 * (i % 2), y: 0.45 + 0.1 * Math.floor(i / 2), guessed: true, src: 'auto' })));
}

/* ---------- rule-based pre-fill of the other fields ---------- */
function autoFields(it) {
  const m = it.manual || (it.manual = {}); const a = it.auto || (it.auto = {});
  const text = [transcriptOf(it), it.note].join(' ').toLowerCase();
  if (!m.status && !a.statusAI) {
    let st = 'Record';
    if (/\bready (for|to be) (inspect|inspection|sign ?off|hold point|pour|handover)|\bready to inspect\b|\bfor inspection\b/.test(text)) st = 'Ready for inspection';
    else if (/\b(now closed|has been (fixed|rectified|repaired|made good)|rectified ok|signed off|closed out)\b/.test(text)) st = 'Closed';
    else if (it.categories.some(c => /quality|defect|safety|variation|claim|delay|damage/i.test(c))) st = 'Open';
    it.status = st; a.status = true;
  }
  if (!m.due && !a.dueAI) {
    const d = parseDue(text, it.takenAt);
    let type = d.type;
    if (!type && it.categories.some(c => /safety/i.test(c)) && it.status === 'Open') type = 'Make safe';
    if (!type && it.categories.some(c => /quality|defect/i.test(c)) && it.status === 'Open') type = 'Rectify defect';
    let date = d.date;
    if (!date && type) { const days = (S.settings.dueDays || {})[type]; if (days !== '' && days != null && !isNaN(+days)) date = ymdLocal(addDays(new Date(it.takenAt), +days)); }
    it.dueType = type; it.due = date; a.due = true;
  }
  if (!m.priority && !a.priorityAI) {
    let p = '';
    if (/\b(critical|serious|dangerous|imminent|stop work|immediately)\b/.test(text)) p = 'Critical';
    else if (/\b(urgent|asap|high priority|unsafe)\b/.test(text) || (it.categories.some(c => /safety/i.test(c)) && it.status === 'Open')) p = 'High';
    else if (it.status === 'Open') p = 'Medium';
    it.priority = p; a.priority = true;
  }
  if (!m.resp && !a.respAI) {
    const mm = text.match(/(?:^|[,.;]\s*|\b(?:get|tell|ask|notify|have|for)\s+)(?:the\s+|our\s+)?([a-z]+(?:\s[a-z]+)?)\s+(?:to\s+(?:fix|rectify|repair|clean|clean up|remove|install|complete|replace|make good|redo|patch|sort)|is responsible|are responsible)\b/);
    let v = mm ? mm[1] : '';
    if (/^(need|needs|has|have|is|are|was|we|i|you|need us|going|want|this|that|it)\b/.test(v)) v = '';
    if (v && !/^(us|me|them|it|this|that)$/.test(v)) { it.resp = v.replace(/\b\w/g, c => c.toUpperCase()); a.resp = true; } else if (a.resp) { it.resp = ''; a.resp = false; }
  }
  if (!m.title && !a.titleAI) {
    const first = sentenceSplit([transcriptOf(it), it.note].filter(Boolean).join('. '))[0] || '';
    it.title = first.length > 70 ? first.slice(0, 67) + '…' : first; a.title = true;
  }
  if (it.kind === 'photo' && !it.annosEdited && !it.aiAnnos) it.annos = ruleAnnotations(it);
}

/* ---------- AI analysis (Anthropic Claude) ---------- */
// Size Claude processes an image at (high-resolution tier, Claude 4.7 and later): long edge <= 2576, <= 4784 visual tokens.
function resizedSize(width, height, maxEdge = 2576, maxTokens = 4784) {
  const fits = (w, h) => Math.ceil(w / 28) * 28 <= maxEdge && Math.ceil(h / 28) * 28 <= maxEdge && Math.ceil(w / 28) * Math.ceil(h / 28) <= maxTokens;
  if (fits(width, height)) return [width, height];
  if (height > width) { const [h, w] = resizedSize(height, width, maxEdge, maxTokens); return [w, h]; }
  const aspect = width / height; let lo = 1, hi = width;
  const rnd = x => { const f = Math.floor(x); const d = x - f; return d > 0.5 ? f + 1 : d < 0.5 ? f : (f % 2 === 0 ? f : f + 1); };
  while (lo + 1 < hi) { const mid = (lo + hi) >> 1; if (fits(mid, Math.max(rnd(mid / aspect), 1))) lo = mid; else hi = mid; }
  return [lo, Math.max(rnd(lo / aspect), 1)];
}
async function frameForAI(it) {
  const blob = await getBlob(it.mediaId); if (!blob) throw new Error('Media missing');
  const url = URL.createObjectURL(blob);
  try {
    let src, W, H;
    if (it.kind === 'video') {
      src = document.createElement('video'); src.muted = true; src.playsInline = true; src.preload = 'auto'; src.src = url;
      await new Promise((res, rej) => { src.onloadeddata = res; src.onerror = rej; setTimeout(res, 6000); });
      try { src.currentTime = Math.min(1, (src.duration || 2) / 2); await new Promise(r => { src.onseeked = r; setTimeout(r, 3000); }); } catch { }
      W = src.videoWidth; H = src.videoHeight;
    } else { src = new Image(); src.src = url; await src.decode(); W = src.naturalWidth; H = src.naturalHeight; }
    if (!W || !H) throw new Error('Could not read the image');
    const [w, h] = resizedSize(W, H);
    const c = document.createElement('canvas'); c.width = w; c.height = h; c.getContext('2d').drawImage(src, 0, 0, w, h);
    const data = c.toDataURL('image/jpeg', 0.85).split(',')[1]; c.width = c.height = 0;
    return { data, w, h };
  } finally { URL.revokeObjectURL(url); }
}
function programmeCandidates(it) {
  const prog = projById(it.projectId)?.programme || []; const d = ymdLocal(new Date(it.takenAt)); const text = itemText(it);
  const scored = scoreActs(it, text).map(x => {
    let near = 0; if (x.a.start && x.a.finish) { if (x.a.start <= d && d <= x.a.finish) near = 3; else { const gap = Math.min(Math.abs(Date.parse(x.a.start) - Date.parse(d)), Math.abs(Date.parse(x.a.finish) - Date.parse(d))) / 864e5; near = gap < 14 ? 2 : gap < 45 ? 1 : 0; } }
    return { a: x.a, s: x.score * 2 + near };
  });
  scored.sort((a, b) => b.s - a.s);
  return (prog.length <= 60 ? prog.map(a => ({ a })) : scored.slice(0, 60)).map((x, i) => ({ a: x.a, label: `${i + 1}. ${x.a.id ? x.a.id + ' ' : ''}${x.a.name}${x.a.start ? ` (${x.a.start} to ${x.a.finish || '?'})` : ''}`.slice(0, 160) }));
}
const AI_SYSTEM = `You prepare the site record for photos and videos taken by a project manager at a commercial building company in Australia. For each item you receive the photo (or a frame from the video), the voice note transcript and typed note from the person who took it, and the project's filing lists. The person will only review and approve what you return, so be accurate and complete, and never invent facts.

Return:
- title: a short factual headline, at most 10 words.
- annotations: one box per distinct topic the person talks about (for example each defect, safety issue, instruction or progress item). Use their own words, tidied up, at most 25 words each, with a 1 to 4 word topic label. Give x and y as integer pixel coordinates in the image as sent, on the exact spot the text refers to (for example the crack, the missing handrail, the damaged panel). If the item is not visible in the image, point at the most relevant area and set confident to false. If there is no note at all, annotate up to 3 clearly visible items that matter for quality, safety or progress, and keep the text factual. Do not add measurements, causes or names that were not given.
- categories and trades: every option from the lists that applies, most relevant first. Always give at least one category. Give trades only when the item clearly relates to that trade.
- programme_activity: the programme option this item best relates to, or "none".
- safety_topic: only when there is a safety issue, otherwise "none".
- status: "Open" for defects, safety issues and actions still to be done; "Ready for inspection" when the person says work is ready to be inspected or signed off; "Closed" when they say the issue has been resolved; otherwise "Record".
- priority: "Critical" for immediate danger, "High" for safety issues and urgent items, "Medium" for normal defects and actions, "Low" or "Info" otherwise.
- due_type and due_date: due_date as YYYY-MM-DD only when the person states or clearly implies a deadline, resolving words like "Friday", "tomorrow" or "within 7 days" against the capture date; otherwise "". due_type is what has to happen by then, or "none".
- responsible: the company, trade or person the person says must act, otherwise "".
- site_location: the level, grid, area or unit if mentioned or obvious from the note, otherwise "".`;
function aiSchema(cands) {
  const str = { type: 'string' };
  return {
    type: 'object', additionalProperties: false,
    required: ['title', 'annotations', 'categories', 'trades', 'programme_activity', 'safety_topic', 'status', 'priority', 'due_type', 'due_date', 'responsible', 'site_location'],
    properties: {
      title: str,
      annotations: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['topic', 'text', 'x', 'y', 'confident'], properties: { topic: str, text: str, x: { type: 'integer' }, y: { type: 'integer' }, confident: { type: 'boolean' } } } },
      categories: { type: 'array', items: { type: 'string', enum: S.lists.categories.map(c => c.name) } },
      trades: { type: 'array', items: { type: 'string', enum: S.lists.trades.map(c => c.name) } },
      programme_activity: { type: 'string', enum: ['none', ...cands.map(c => c.label)] },
      safety_topic: { type: 'string', enum: ['none', ...S.lists.safety.map(c => c.name)] },
      status: { type: 'string', enum: STATUSES },
      priority: { type: 'string', enum: SR_DEFAULTS.priorities },
      due_type: { type: 'string', enum: ['none', ...DUE_TYPES] },
      due_date: str, responsible: str, site_location: str
    }
  };
}
let aiClient = null, aiClientKey = '';
async function getAIClient() {
  await loadLib('vendor/anthropic-sdk.min.js');
  if (!aiClient || aiClientKey !== S.settings.aKey) { aiClient = new AnthropicSDK({ apiKey: S.settings.aKey, dangerouslyAllowBrowser: true, timeout: 180000, maxRetries: 2 }); aiClientKey = S.settings.aKey; }
  return aiClient;
}
async function callClaude(params) {
  const client = await getAIClient();
  try {
    // Server-side fallback: if the model declines, the API re-runs the request on Anthropic's recommended fallback model.
    return await client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
  } catch (e) {
    if (e?.status === 400 && /fallback/i.test(e.message || '')) return await client.messages.create(params);
    throw e;
  }
}
async function aiAnalyse(it) {
  const img = await frameForAI(it);
  const cands = programmeCandidates(it);
  const d = new Date(it.takenAt); const p = projById(it.projectId);
  const text = [
    `Image size: ${img.w} x ${img.h} pixels.${it.kind === 'video' ? ' This is a frame from a video.' : ''}`,
    `Captured: ${DAYS[d.getDay()]} ${ymdLocal(d)} ${fmtTime(d)} ${it.tzName || ''}.`,
    `Project: ${p?.name || ''}${p?.address ? ', ' + p.address : ''}.`,
    it.address ? `Location: ${it.address}.` : '', it.weather ? `Weather: ${wxLine(it.weather)}.` : '',
    `Where on site (entered by the user): ${it.siteLoc || 'not given'}.`,
    `Voice note transcript: ${transcriptOf(it) || '(none)'}`,
    `Typed note: ${it.note || '(none)'}`,
    (S.settings.recentResp || []).length ? `Companies used on this project before: ${S.settings.recentResp.join(', ')}.` : ''
  ].filter(Boolean).join('\n');
  const resp = await callClaude({
    model: S.settings.aModel || 'claude-opus-5-5', max_tokens: 16000,
    system: AI_SYSTEM,
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: aiSchema(cands) } },
    messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: img.data } }, { type: 'text', text }] }]
  });
  if (resp.stop_reason === 'refusal') throw new Error('The AI declined to analyse this item');
  if (resp.stop_reason === 'max_tokens') throw new Error('The AI answer was cut off');
  const tb = (resp.content || []).find(b => b.type === 'text');
  if (!tb) throw new Error('No answer from the AI');
  const r = JSON.parse(tb.text);
  return { r, img, cands };
}
function applyAI(it, { r, img, cands }, force) {
  const m = it.manual || (it.manual = {}); const a = it.auto || (it.auto = {});
  const okList = (arr, list) => (arr || []).filter((v, i, s) => list.some(x => x.name === v) && s.indexOf(v) === i);
  if (!m.categories) { const v = okList(r.categories, S.lists.categories); if (v.length) { it.categories = v; a.categories = true; } }
  if (!m.trades) { it.trades = okList(r.trades, S.lists.trades); a.trades = true; }
  if (!m.safety) { it.safety = r.safety_topic && r.safety_topic !== 'none' ? r.safety_topic : ''; a.safety = true; }
  if (!m.activity) {
    const c = cands.find(c => c.label === r.programme_activity);
    it.activityId = c ? c.a.id : ''; it.activityName = c ? c.a.name : ''; a.activity = true;
  }
  if (!m.status && STATUSES.includes(r.status)) { it.status = r.status; a.status = a.statusAI = true; }
  if (!m.priority && SR_DEFAULTS.priorities.includes(r.priority)) { it.priority = r.priority; a.priority = a.priorityAI = true; }
  if (!m.due) {
    let type = r.due_type && r.due_type !== 'none' ? r.due_type : ''; let date = /^\d{4}-\d{2}-\d{2}$/.test(r.due_date || '') ? r.due_date : '';
    if (!date && type) { const days = (S.settings.dueDays || {})[type]; if (days !== '' && days != null && !isNaN(+days)) date = ymdLocal(addDays(new Date(it.takenAt), +days)); }
    it.dueType = type; it.due = date; a.due = a.dueAI = true;
  }
  if (!m.resp && r.responsible) { it.resp = r.responsible; a.resp = a.respAI = true; }
  if (!m.siteLoc && !it.siteLoc && r.site_location) { it.siteLoc = r.site_location; a.siteLoc = true; }
  if (!m.title && r.title) { it.title = r.title; a.title = a.titleAI = true; }
  if (it.kind === 'photo' && (force || !it.annosEdited)) {
    const n = r.annotations.length;
    it.annos = r.annotations.slice(0, 8).map((x, i) => {
      const tx = Math.min(1, Math.max(0, x.x / img.w)), ty = Math.min(1, Math.max(0, x.y / img.h));
      return { id: uid(), topic: x.topic, text: x.text, x: tx, y: ty, guessed: !x.confident, src: 'ai' };
    });
    layoutBoxes(it.annos); it.aiAnnos = true; it.annosEdited = false;
  }
  if (it.reviewed) { it.reviewed = false; it.reviewAgain = true; }
  syncPrimary(it);
}
// Place each box in open space near its point: never on top of any arrow point or another box,
// preferring the top and bottom bands of the photo so the subject stays visible.
function layoutBoxes(annos) {
  const BW = 0.42, BH = 0.22, placed = [];
  const cands = []; for (const by of [0.12, 0.3, 0.5, 0.7, 0.86]) for (const bx of [0.22, 0.5, 0.78]) cands.push({ bx, by });
  const covers = (c, x, y, m = 0.04) => Math.abs(x - c.bx) < BW / 2 + m && Math.abs(y - c.by) < BH / 2 + m;
  for (const a of annos) {
    if (a.boxMoved) { placed.push({ bx: a.bx, by: a.by }); continue; }
    let best = null, bs = Infinity;
    for (const c of cands) {
      const d = Math.hypot(c.bx - a.x, (c.by - a.y) * 0.8);
      let sc = Math.abs(d - 0.32);
      for (const o of annos) if (covers(c, o.x, o.y)) sc += 6;
      for (const p of placed) if (Math.abs(p.bx - c.bx) < BW && Math.abs(p.by - c.by) < BH) sc += 8;
      if (c.by > 0.2 && c.by < 0.8) sc += 0.15;
      if (sc < bs) { bs = sc; best = c; }
    }
    a.bx = best.bx; a.by = best.by; placed.push(best);
  }
  return annos;
}
const textHash = it => [transcriptOf(it), it.note, it.siteLoc, it.projectId].join('|');
const aiQ = new Set(); let aiBusy = false, aiT;
function queueAnalyse(it, now) {
  if (!it) return;
  autoFields(it); // instant rule-based fill, always
  if (!S.settings.aKey || S.settings.autoAI === false) return;
  if (it.aiHash === textHash(it) && it.aiDone) return;
  it.aiPending = true; aiQ.add(it.id); clearTimeout(aiT); aiT = setTimeout(runAIQueue, now ? 0 : 1500);
}
async function runAIQueue(force) {
  if (aiBusy || !S.settings.aKey) return;
  if (!navigator.onLine) return;
  aiBusy = true;
  try {
    for (const it of S.items) if (it.aiPending && !aiQ.has(it.id)) aiQ.add(it.id);
    for (const id of [...aiQ]) {
      const it = S.items.find(x => x.id === id); aiQ.delete(id); if (!it) continue;
      if (V.on && V.item === it) { aiQ.add(id); continue; }
      const h = textHash(it);
      setAIInfo(it, 'Analysing photo and note…');
      try {
        const res = await aiAnalyse(it);
        if (textHash(it) !== h) { aiQ.add(id); continue; } // note changed while we waited
        applyAI(it, res, force === it.id);
        it.aiDone = true; it.aiHash = h; it.aiPending = false; it.aiErr = '';
        await saveItem(it);
        setAIInfo(it, 'Filled in automatically. Check, then Approve.');
        if (S.cur === it) { renderAnnos(); renderFiling(); renderExtra(); }
      } catch (e) {
        it.aiErr = aiErrText(e); it.aiFails = (it.aiFails || 0) + 1; if (it.aiFails >= 3 || e?.status === 401) it.aiPending = false;
        await saveItem(it); setAIInfo(it, it.aiErr);
        if (e?.status === 401) { toast('The Anthropic key was rejected. Check it in Settings.', 6000); break; }
      }
    }
  } finally { aiBusy = false; renderLists(); }
}
function aiErrText(e) {
  if (!navigator.onLine) return 'Offline. Will analyse when you have signal.';
  if (e?.status === 401) return 'AI key rejected. Check Settings.';
  if (e?.status === 429) return 'AI is busy (rate limit). Will retry.';
  if (e?.status >= 500) return 'AI service error. Will retry.';
  return 'AI analysis failed: ' + (e?.message || e);
}
function setAIInfo(it, msg) { if (S.cur === it) $('aiInfo').textContent = msg; }

/* ---------- annotation editor on the photo ---------- */
function annoGeometry(box, tx, ty) {
  // point on the box edge facing the target
  const cx = box.x + box.w / 2, cy = box.y + box.h / 2; const dx = tx - cx, dy = ty - cy;
  if (!dx && !dy) return { sx: cx, sy: cy };
  const s = Math.min(Math.abs((box.w / 2) / (dx || 1e-9)), Math.abs((box.h / 2) / (dy || 1e-9)));
  return { sx: cx + dx * Math.min(s, 1), sy: cy + dy * Math.min(s, 1) };
}
function renderAnnos() { drawAnnoOverlay(); renderAnnoList(); }
function drawAnnoOverlay() {
  const it = S.cur; const wrap = $('annoWrap'); if (!it || !wrap) return;
  const isPhoto = it.kind === 'photo';
  $('annoTools').hidden = !isPhoto;
  const layer = $('annoLayer'); const svg = $('annoSvg');
  if (!isPhoto || it.showAnnos === false) { layer.innerHTML = ''; svg.innerHTML = ''; return; }
  const media = wrap.querySelector('img'); if (!media) return;
  const W = media.clientWidth, H = media.clientHeight; if (!W || !H) return;
  layer.style.width = svg.style.width = W + 'px'; layer.style.height = svg.style.height = H + 'px';
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  layer.innerHTML = (it.annos || []).map((a, i) => `<div class="abox${a.guessed ? ' guess' : ''}" data-anno="${a.id}" style="left:${a.bx * 100}%;top:${a.by * 100}%"><b>${i + 1}. ${esc(a.topic)}</b>${esc(a.text)}</div><div class="atip" data-tip="${a.id}" style="left:${a.x * 100}%;top:${a.y * 100}%"></div>`).join('');
  let lines = '<defs><marker id="ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="#ffaa00"/></marker></defs>';
  for (const a of it.annos || []) {
    const el = layer.querySelector(`[data-anno="${a.id}"]`); if (!el) continue;
    const w = el.offsetWidth, h = el.offsetHeight;
    const left = Math.min(W - w - 2, Math.max(2, a.bx * W - w / 2)), top = Math.min(H - h - 2, Math.max(2, a.by * H - h / 2));
    el.style.left = left + 'px'; el.style.top = top + 'px';
    const r = { x: left, y: top, w, h };
    const tx = a.x * W, ty = a.y * H; const { sx, sy } = annoGeometry(r, tx, ty);
    lines += `<line x1="${sx}" y1="${sy}" x2="${tx}" y2="${ty}" stroke="#000" stroke-opacity=".55" stroke-width="5"/><line x1="${sx}" y1="${sy}" x2="${tx}" y2="${ty}" stroke="#ffaa00" stroke-width="3" ${a.guessed ? 'stroke-dasharray="7 5"' : ''} marker-end="url(#ah)"/>`;
  }
  svg.innerHTML = lines;
}
function renderAnnoList() {
  const it = S.cur; if (!it) return;
  const L = $('annoList');
  if (it.kind !== 'photo') { L.innerHTML = ''; return; }
  const any = (it.annos || []).length;
  L.innerHTML = any ? (it.annos.map((a, i) => `<div class="arow"><span class="anum">${i + 1}</span><div class="grow"><input data-atopic="${a.id}" value="${esc(a.topic)}" aria-label="Topic ${i + 1}"><textarea data-atext="${a.id}" rows="2" aria-label="Annotation ${i + 1}">${esc(a.text)}</textarea></div><button class="btn small ghost" data-adel="${a.id}" aria-label="Remove annotation ${i + 1}">✕</button></div>`).join('') +
    ((it.annos || []).some(a => a.guessed) ? '<p class="muted small">Dashed arrows are a best guess. Drag the yellow dot onto the right spot, or drag a box to move it.</p>' : '<p class="muted small">Drag a box or its yellow dot to adjust.</p>'))
    : '<p class="muted small">No annotations yet. They appear automatically from your voice note, or tap Add box.</p>';
}
let drag = null;
function annoPointerDown(e) {
  const it = S.cur; if (!it) return;
  const t = e.target.closest('[data-anno],[data-tip]'); if (!t) return;
  const id = t.dataset.anno || t.dataset.tip; const a = it.annos.find(x => x.id === id); if (!a) return;
  e.preventDefault(); t.setPointerCapture?.(e.pointerId);
  const rect = $('annoLayer').getBoundingClientRect();
  drag = { a, kind: t.dataset.tip ? 'tip' : 'box', rect, ox: e.clientX, oy: e.clientY, sx: t.dataset.tip ? a.x : a.bx, sy: t.dataset.tip ? a.y : a.by, moved: false };
}
function annoPointerMove(e) {
  if (!drag) return; e.preventDefault();
  const dx = (e.clientX - drag.ox) / drag.rect.width, dy = (e.clientY - drag.oy) / drag.rect.height;
  if (Math.abs(dx) + Math.abs(dy) > 0.005) drag.moved = true;
  const cl = v => Math.min(1, Math.max(0, v));
  if (drag.kind === 'tip') { drag.a.x = cl(drag.sx + dx); drag.a.y = cl(drag.sy + dy); drag.a.guessed = false; }
  else { drag.a.bx = cl(drag.sx + dx); drag.a.by = cl(drag.sy + dy); drag.a.boxMoved = true; }
  drawAnnoOverlay();
}
function annoPointerUp() {
  if (!drag) return; const it = S.cur;
  if (drag.moved && it) { it.annosEdited = true; drag.a.src = drag.a.src === 'ai' ? 'ai-adjusted' : 'user'; queueSave(); }
  drag = null;
}
function addAnno() {
  const it = S.cur; if (!it) return; it.annos = it.annos || [];
  const n = it.annos.length;
  it.annos.push({ id: uid(), topic: 'Note', text: '', bx: n % 2 ? 0.73 : 0.27, by: 0.15 + (Math.floor(n / 2) % 4) * 0.18, x: 0.5, y: 0.5, guessed: true, src: 'user' });
  it.annosEdited = true; it.showAnnos = true; $('aShow').checked = true; renderAnnos(); queueSave();
  setTimeout(() => document.querySelector(`[data-atext="${it.annos[n].id}"]`)?.focus(), 50);
}

/* ---------- draw annotations onto an exported photo ---------- */
function wrapLines(g, text, maxW) {
  const words = String(text || '').split(/\s+/); const out = []; let line = '';
  for (const w of words) { const t = line ? line + ' ' + w : w; if (g.measureText(t).width > maxW && line) { out.push(line); line = w; } else line = t; }
  if (line) out.push(line); return out;
}
function drawAnnotations(g, it, W, H, bandTop) {
  const annos = it.annos || []; if (!annos.length) return;
  const fs = Math.max(14, Math.round(Math.min(W, H) * 0.024)), pad = fs * 0.55, lh = fs * 1.25, maxW = W * 0.36;
  const font = w => `${w} ${fs}px -apple-system, "Helvetica Neue", Helvetica, Arial, sans-serif`;
  const boxes = annos.map((a, i) => {
    g.font = font(700); const head = `${i + 1}. ${a.topic}`; const headLines = wrapLines(g, head, maxW);
    g.font = font(500); const body = wrapLines(g, a.text, maxW);
    g.font = font(700); let w = Math.max(...headLines.map(l => g.measureText(l).width)); g.font = font(500); for (const l of body) w = Math.max(w, g.measureText(l).width);
    w += pad * 2 + fs * 0.25; const h = (headLines.length + body.length) * lh + pad * 2;
    let x = a.bx * W - w / 2, y = a.by * H - h / 2;
    x = Math.min(W - w - fs * 0.4, Math.max(fs * 0.4, x)); y = Math.min(bandTop - h - fs * 0.4, Math.max(fs * 0.4, y));
    return { a, headLines, body, x, y, w, h };
  });
  // arrows first, under the boxes
  for (const b of boxes) {
    const tx = b.a.x * W, ty = Math.min(b.a.y * H, bandTop - 4); const { sx, sy } = annoGeometry(b, tx, ty);
    const ang = Math.atan2(ty - sy, tx - sx), hl = fs * 1.1, lw = Math.max(3, fs * 0.2);
    const ex = tx - Math.cos(ang) * hl * 0.6, ey = ty - Math.sin(ang) * hl * 0.6;
    g.lineCap = 'round';
    g.strokeStyle = 'rgba(0,0,0,0.6)'; g.lineWidth = lw + 4; g.beginPath(); g.moveTo(sx, sy); g.lineTo(ex, ey); g.stroke();
    g.strokeStyle = '#ffaa00'; g.lineWidth = lw; g.beginPath(); g.moveTo(sx, sy); g.lineTo(ex, ey); g.stroke();
    g.beginPath(); g.moveTo(tx, ty); g.lineTo(tx - Math.cos(ang - 0.45) * hl, ty - Math.sin(ang - 0.45) * hl); g.lineTo(tx - Math.cos(ang + 0.45) * hl, ty - Math.sin(ang + 0.45) * hl); g.closePath();
    g.fillStyle = '#ffaa00'; g.strokeStyle = 'rgba(0,0,0,0.7)'; g.lineWidth = 2; g.fill(); g.stroke();
  }
  for (const b of boxes) {
    g.fillStyle = 'rgba(255,255,255,0.94)'; g.strokeStyle = '#13243a'; g.lineWidth = Math.max(2, fs * 0.1);
    roundRect(g, b.x, b.y, b.w, b.h, fs * 0.3); g.fill(); g.stroke();
    g.fillStyle = '#ffaa00'; g.fillRect(b.x + g.lineWidth / 2, b.y + fs * 0.3, fs * 0.25, b.h - fs * 0.6);
    g.textBaseline = 'top'; let yy = b.y + pad; const xx = b.x + pad + fs * 0.25;
    g.font = font(700); g.fillStyle = '#9a5b00'; for (const l of b.headLines) { g.fillText(l, xx, yy); yy += lh; }
    g.font = font(500); g.fillStyle = '#111'; for (const l of b.body) { g.fillText(l, xx, yy); yy += lh; }
  }
}
function roundRect(g, x, y, w, h, r) { g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); }
const renderAnnosLight = () => drawAnnoOverlay();
