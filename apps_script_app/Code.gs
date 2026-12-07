/**
 * MALAYSIA AI e-RPH  -  Code.gs   (container-bound to the e-RPH spreadsheet)
 *
 * Principles
 *  1. The `Lessons` sheet is an interface contract: exactly 13 columns A:M, never renamed,
 *     reordered or extended. Every write goes through assertLessonsSchema_().
 *  2. Curriculum first, AI second: SK/SP/SK2/SP2 are ALWAYS copied by the server from the
 *     approved `Curriculum` sheet. The AI never writes them.
 *  3. All metadata (status, year, version, model ...) lives in supporting sheets.
 *  4. Batch generation is queue based, resumable, and uses parallel UrlFetchApp.fetchAll.
 */

const APP_NAME = 'Malaysia AI e-RPH';
const LESSON_HEADERS = ['LessonID', 'Week', 'Subject', 'Topic', 'SK', 'SP', 'SK2', 'SP2',
  'Objective', 'SuccessCriteria', 'Activities', 'Reflection', 'Language'];

const SCHEMA = {
  Curriculum: ['CurrID', 'Form', 'Subject', 'Type', 'Code', 'Text', 'ParentSK', 'SourceDoc', 'Status', 'Verified'],
  RPT: ['RPTID', 'Year', 'Form', 'Subject', 'Class', 'Week', 'Month', 'LessonNo', 'Topic', 'SK', 'SP', 'SK2', 'SP2',
    'DurationMin', 'Language', 'Status', 'SourceDoc', 'Verified', 'LessonID'],
  Lesson_Meta: ['LessonID', 'Form', 'Subject', 'Year', 'Week', 'Month', 'RPTID', 'Status', 'CurrIDs', 'Model',
    'Version', 'CreatedBy', 'CreatedAt', 'UpdatedAt', 'Part', 'Parts', 'DurationMin', 'Focus'],
  Lesson_Versions: ['VersionID', 'LessonID', 'Version', 'Timestamp', 'User', 'Reason', 'Snapshot'],
  Generation_Log: ['Timestamp', 'User', 'JobID', 'RPTID', 'LessonID', 'Provider', 'Model', 'Status', 'TokensIn', 'TokensOut', 'Message'],
  Jobs: ['JobID', 'Mode', 'Scope', 'Total', 'Status', 'CreatedBy', 'CreatedAt', 'Options'],
  Gen_Queue: ['JobID', 'Seq', 'RPTID', 'Status', 'LessonID', 'Attempts', 'Message', 'UpdatedAt'],
  Subjects: ['Subject', 'Code', 'DefaultLanguage', 'Guidance'],
  AI_Config: ['Key', 'Value'],
  Teachers: ['Email', 'Name', 'Role', 'Active'],
  Document_Register: ['DocID', 'Name', 'Type', 'Form', 'Subject', 'Year', 'FileId', 'TextDocId', 'Chunks', 'Rows', 'Status', 'UploadedBy', 'UploadedAt']
};
const KEYS = { Curriculum: 'CurrID', RPT: 'RPTID', Teachers: 'Email', Subjects: 'Subject' };
// Codes like 2.1 / 2.10 must stay TEXT, otherwise Sheets turns them into numbers (2.10 -> 2.1) and lookups break.
const TEXT_COLS = { RPT: ['Week', 'Month', 'LessonNo', 'Class', 'SK', 'SP', 'SK2', 'SP2'], Curriculum: ['Code', 'ParentSK'], Lesson_Meta: ['Week', 'Month'] };

const DEFAULT_CONFIG = {
  provider: 'gemini', model: 'gemini-3.8-flash', endpoint: '', temperature: '0.6', maxTokens: '4096',
  maxRetries: '2', dailyLimit: '600', batchSize: '4', defaultLanguage: 'BI', defaultDuration: '60', periodMinutes: '40',
  useStyleExample: 'Y', instructions: '',
  headPre: 'Pre-lesson:', headDev: 'Lesson development:', headPost: 'Post-lesson:'
};
const DEFAULT_REFLECTION = '  /   Present in class, and   absent from school\n  /   Understand and follows instructions\n' +
  '  /   Requires guidance and lesson repetition\n  /   achieves the learning objectives\n(Objectives achieved)';

/* ============================== WEB APP ============================== */

function doGet() {
  return HtmlService.createHtmlOutputFromFile('Index').setTitle(APP_NAME)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT);
}

function onOpen() {
  SpreadsheetApp.getUi().createMenu('e-RPH')
    .addItem('Set up / repair supporting sheets', 'setup')
    .addItem('Check Lessons schema', 'menuCheckSchema')
    .addItem('Seed Curriculum from existing Lessons', 'seedCurriculumFromLessons')
    .addItem('Fill empty SK in RPT from SP codes', 'menuRepairRpt')
    .addItem('Back up now', 'backupNow')
    .addItem('Re-inspect AppSheet', 'menuReinspect')
    .addItem('Show web app link', 'menuShowUrl')
    .addToUi();
}
function menuRepairRpt() { SpreadsheetApp.getUi().alert(repairRptStandards() + ' RPT row(s) updated.'); }
function menuCheckSchema() { SpreadsheetApp.getUi().alert(checkSchema().message); }
function menuShowUrl() {
  const u = ScriptApp.getService().getUrl();
  SpreadsheetApp.getUi().alert(u || 'Deploy first: Deploy > New deployment > Web app.');
}

/* ============================== SPREADSHEET HELPERS ============================== */

function ss_() {
  const props = PropertiesService.getScriptProperties();
  let s = null;
  try { s = SpreadsheetApp.getActiveSpreadsheet(); } catch (e) { /* ignore */ }
  if (s) { props.setProperty('SSID', s.getId()); return s; }
  return SpreadsheetApp.openById(props.getProperty('SSID'));
}
function sheet_(name) {
  const sh = ss_().getSheetByName(name);
  if (!sh) throw new Error('Missing sheet "' + name + '". Run e-RPH > Set up / repair supporting sheets.');
  return sh;
}
function now_() { return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss'); }
function today_() { return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd'); }
function clean_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm');
  return v === null || v === undefined ? '' : v;
}
function str_(v) { return v === null || v === undefined ? '' : String(v).trim(); }
function idList_(v) { return str_(v).split(',').map(function (s) { return s.trim(); }).filter(Boolean); }
function pad_(n, w) { let s = String(n); while (s.length < w) s = '0' + s; return s; }

function readTable_(name) {
  const sh = sheet_(name);
  const v = sh.getDataRange().getValues();
  const headers = v[0].map(String);
  const rows = [];
  for (let i = 1; i < v.length; i++) {
    if (v[i].every(function (c) { return c === ''; })) continue;
    const o = { _row: i + 1 };
    headers.forEach(function (h, j) { o[h] = clean_(v[i][j]); });
    rows.push(o);
  }
  return { headers: headers, rows: rows, sh: sh };
}
function appendObjects_(name, objs) {
  if (!objs.length) return;
  const cols = SCHEMA[name], sh = sheet_(name);
  const start = sh.getLastRow() + 1;
  const tc = TEXT_COLS[name] || [];
  tc.forEach(function (c) { const i = cols.indexOf(c) + 1; if (i) sh.getRange(start, i, objs.length, 1).setNumberFormat('@'); });
  sh.getRange(start, 1, objs.length, cols.length)
    .setValues(objs.map(function (o) { return cols.map(function (c) { return o[c] === undefined ? '' : o[c]; }); }));
}
function updateObject_(name, rowNum, patch) {
  const cols = SCHEMA[name], sh = sheet_(name);
  const rng = sh.getRange(rowNum, 1, 1, cols.length);
  const cur = rng.getValues()[0];
  const tc = TEXT_COLS[name] || [];
  cols.forEach(function (c, i) {
    if (patch[c] !== undefined) {
      if (tc.indexOf(c) >= 0) sh.getRange(rowNum, i + 1).setNumberFormat('@');
      cur[i] = patch[c];
    }
  });
  rng.setValues([cur]);
}
function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try { return fn(); } finally { lock.releaseLock(); }
}

/* ============================== SETUP ============================== */

function setup() {
  const s = ss_();
  Object.keys(SCHEMA).forEach(function (name) {
    let sh = s.getSheetByName(name);
    const cols = SCHEMA[name];
    if (!sh) sh = s.insertSheet(name);
    if (sh.getMaxColumns() < cols.length) sh.insertColumnsAfter(sh.getMaxColumns(), cols.length - sh.getMaxColumns());
    const cur = sh.getRange(1, 1, 1, cols.length).getValues()[0];
    let same = true, additive = true;
    cols.forEach(function (c, i) { if (cur[i] !== c) { same = false; if (str_(cur[i]) !== '') additive = false; } });
    // new trailing columns added in a later version: just write the missing headers, keep all data
    if (!same && additive && str_(cur[0]) !== '') { sh.getRange(1, 1, 1, cols.length).setValues([cols]); same = true; }
    if (!same) {
      if (sh.getLastRow() > 1 || (sh.getLastRow() === 1 && str_(cur[0]) !== '')) {
        throw new Error('Sheet "' + name + '" exists with different headers. Rename it or fix its header row.');
      }
      sh.getRange(1, 1, 1, cols.length).setValues([cols]);
    }
    sh.getRange(1, 1, 1, cols.length).setFontWeight('bold').setBackground('#e8eefc');
    sh.setFrozenRows(1);
    (TEXT_COLS[name] || []).forEach(function (c) { sh.getRange(2, cols.indexOf(c) + 1, sh.getMaxRows() - 1, 1).setNumberFormat('@'); });
  });
  // seed config + subjects when empty
  const cfg = sheet_('AI_Config');
  if (cfg.getLastRow() < 2) {
    const rows = Object.keys(DEFAULT_CONFIG).map(function (k) { return [k, DEFAULT_CONFIG[k]]; });
    cfg.getRange(2, 1, rows.length, 2).setValues(rows);
  }
  const sub = sheet_('Subjects');
  if (sub.getLastRow() < 2) {
    const rows = defaultSubjects_();
    sub.getRange(2, 1, rows.length, 4).setValues(rows);
  }
  // soft-protect Lessons header row (warning only, never blocks)
  const les = s.getSheetByName('Lessons');
  if (les) {
    const p = les.getRange(1, 1, 1, 13).protect();
    p.setDescription('e-RPH contract: do not rename or move these 13 headers').setWarningOnly(true);
  }
  topicSheet_();
  checkSchema();
  return 'Setup complete';
}

function defaultSubjects_() {
  return [
    ['ENGLISH', 'ENG', 'BI', 'Cover the four language skills (listening, speaking, reading, writing) and literature where the standard requires it. Use pre/while/post stages. Use CEFR-aligned simple instructions and concrete, classroom-ready tasks.'],
    ['BAHASA MELAYU', 'BM', 'BM', 'Gunakan pendekatan bahasa bersepadu: mendengar, bertutur, membaca, menulis dan tatabahasa. Aktiviti berpusatkan murid, teks sebenar, dan latihan pengukuhan.'],
    ['MATEMATIK', 'MAT', 'BM', 'Include worked examples, guided practice, independent problem solving and a short formative check. Use concrete/pictorial/abstract progression and real-life contexts.'],
    ['SAINS', 'SCI', 'BM', 'Use scientific inquiry: question, predict, investigate or observe, record, conclude. Include safety notes for any practical work and a simple discussion of results.'],
    ['SEJARAH', 'SEJ', 'BM', 'Use source analysis, timelines, cause-and-effect discussion and short structured answers. Develop historical thinking skills.'],
    ['GEOGRAFI', 'GEO', 'BM', 'Use maps, data, diagrams and case studies. Include a short fieldwork or map-skills task where suitable.'],
    ['PENDIDIKAN ISLAM', 'PI', 'BM', 'Include recitation/discussion, understanding of concepts and practice of values. Keep activities respectful and appropriate.'],
    ['REKA BENTUK DAN TEKNOLOGI', 'RBT', 'BM', 'Use design thinking: identify problem, generate ideas, make/prototype, evaluate. Include safety and tool-use reminders.']
  ];
}

function checkSchema() {
  const les = ss_().getSheetByName('Lessons');
  if (!les) return { ok: false, message: 'Sheet "Lessons" not found.' };
  const lastCol = les.getLastColumn();
  const head = les.getRange(1, 1, 1, Math.max(lastCol, 13)).getValues()[0].map(String);
  const errs = [];
  LESSON_HEADERS.forEach(function (h, i) { if (head[i] !== h) errs.push('Column ' + (i + 1) + ' is "' + head[i] + '", expected "' + h + '"'); });
  if (lastCol !== 13) errs.push('Lessons has ' + lastCol + ' columns, expected exactly 13');
  return errs.length ? { ok: false, message: errs.join('\n') }
    : { ok: true, message: 'Lessons schema OK: 13 columns, order and names unchanged.' };
}
/** One-time, additive: adds new trailing header cells (e.g. Lesson_Meta Part/Parts/DurationMin/Focus). Never touches data. */
function migrateSchema_() {
  const p = PropertiesService.getScriptProperties();
  if (p.getProperty('SCHEMA_REV') === '2') return;
  const s = ss_();
  Object.keys(SCHEMA).forEach(function (name) {
    const sh = s.getSheetByName(name), cols = SCHEMA[name];
    if (!sh) return;
    if (sh.getMaxColumns() < cols.length) sh.insertColumnsAfter(sh.getMaxColumns(), cols.length - sh.getMaxColumns());
    const cur = sh.getRange(1, 1, 1, cols.length).getValues()[0];
    let ok = str_(cur[0]) !== '';
    cols.forEach(function (h, i) { if (cur[i] !== h && str_(cur[i]) !== '') ok = false; });
    if (ok) sh.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight('bold').setBackground('#e8eefc');
  });
  p.setProperty('SCHEMA_REV', '2');
}
function assertLessonsSchema_() {
  const r = checkSchema();
  if (!r.ok) throw new Error('Lessons schema check failed - write blocked.\n' + r.message);
}

/* ============================== AUTH ============================== */

function me_() {
  const email = (Session.getActiveUser().getEmail() || '').toLowerCase();
  const owner = (Session.getEffectiveUser().getEmail() || '').toLowerCase();
  let teachers = [];
  try { teachers = readTable_('Teachers').rows; } catch (e) { /* not set up yet */ }
  if (!teachers.length) return { email: email || owner || 'owner', name: email || 'Owner', role: 'admin' };
  if (email && email === owner) return { email: email, name: 'Owner', role: 'admin' };
  const t = teachers.filter(function (r) { return str_(r.Email).toLowerCase() === email; })[0];
  if (!t || String(t.Active).toUpperCase() === 'N') throw new Error('Access denied for ' + (email || 'unknown user') + '. Ask the administrator to add you under Settings > Teachers.');
  return { email: email, name: t.Name || email, role: String(t.Role).toLowerCase() === 'admin' ? 'admin' : 'teacher' };
}
function requireAdmin_() { const u = me_(); if (u.role !== 'admin') throw new Error('Administrator permission required.'); return u; }
function canSee_(meta, u) { return u.role === 'admin' || (meta && str_(meta.CreatedBy).toLowerCase() === u.email); }

/* ============================== CONFIG / AI KEY ============================== */

let CFG_MEMO_ = null;
function getConfig_() {
  if (CFG_MEMO_) return CFG_MEMO_;
  const c = {}; Object.keys(DEFAULT_CONFIG).forEach(function (k) { c[k] = DEFAULT_CONFIG[k]; });
  readTable_('AI_Config').rows.forEach(function (r) { if (r.Key) c[r.Key] = String(r.Value); });
  CFG_MEMO_ = c; return c;
}
function getConfig() {
  const u = me_();
  const c = getConfig_();
  const out = {}; Object.keys(c).forEach(function (k) { out[k] = c[k]; });
  out.hasKey = !!PropertiesService.getScriptProperties().getProperty('AI_API_KEY');
  out.isAdmin = u.role === 'admin';
  return out;
}
function saveConfig(cfg) {
  const u = requireAdmin_();
  const sh = sheet_('AI_Config');
  const cur = readTable_('AI_Config').rows;
  Object.keys(DEFAULT_CONFIG).forEach(function (k) {
    if (cfg[k] === undefined) return;
    const hit = cur.filter(function (r) { return r.Key === k; })[0];
    if (hit) sh.getRange(hit._row, 2).setValue(String(cfg[k]));
    else sh.appendRow([k, String(cfg[k])]);
  });
  if (cfg.apiKey && String(cfg.apiKey).trim()) PropertiesService.getScriptProperties().setProperty('AI_API_KEY', String(cfg.apiKey).trim());
  CFG_MEMO_ = null;
  log_([{ Timestamp: now_(), User: u.email, Status: 'CONFIG', Message: 'AI settings saved (' + getConfig_().provider + ' / ' + getConfig_().model + ')' }]);
  return getConfig();
}

/* ============================== AI PROVIDERS ============================== */

function aiRequest_(cfg, system, user) {
  const key = PropertiesService.getScriptProperties().getProperty('AI_API_KEY');
  if (!key) throw new Error('No API key set. Administrator: Settings > AI provider.');
  const temp = parseFloat(cfg.temperature), maxTok = parseInt(cfg.maxTokens, 10);
  const p = cfg.provider;
  if (p === 'gemini') {
    const base = cfg.endpoint || 'https://generativelanguage.googleapis.com/v1beta/models';
    return {
      url: base + '/' + cfg.model + ':generateContent', method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { 'x-goog-api-key': key },
      payload: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: { temperature: temp, maxOutputTokens: maxTok, responseMimeType: 'application/json' }
      })
    };
  }
  if (p === 'anthropic') {
    return {
      url: cfg.endpoint || 'https://api.anthropic.com/v1/messages', method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      payload: JSON.stringify({ model: cfg.model, max_tokens: maxTok, temperature: Math.min(temp, 1), system: system, messages: [{ role: 'user', content: user }] })
    };
  }
  // openai or any OpenAI-compatible endpoint (custom)
  const body = {
    model: cfg.model, temperature: temp,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    response_format: { type: 'json_object' }
  };
  if (p === 'openai') body.max_completion_tokens = maxTok; else body.max_tokens = maxTok;
  return {
    url: cfg.endpoint || 'https://api.openai.com/v1/chat/completions', method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + key }, payload: JSON.stringify(body)
  };
}

/* ---- Model fallback (Gemini): if the chosen model is overloaded (429/5xx) or unknown (404), try other models.
 * Script property FALLBACK_MODELS (comma separated) overrides the default list. Other providers are not affected. ---- */
function aiModels_(cfg) {
  if (cfg.provider !== 'gemini') return [cfg.model];
  const extra = String(PropertiesService.getScriptProperties().getProperty('FALLBACK_MODELS') || 'gemini-3.5-flash,gemini-2.5-flash')
    .split(',').map(function (s) { return s.trim(); }).filter(Boolean);
  return [cfg.model].concat(extra).filter(function (m, i, a) { return a.indexOf(m) === i; });
}
function aiBusy_(resp) { const c = resp.getResponseCode(); return c === 429 || c >= 500 || c === 404; }
function aiFetchWith_(cfg, model, system, user) {
  const c = {}; Object.keys(cfg).forEach(function (k) { c[k] = cfg[k]; }); c.model = model;
  const req = aiRequest_(c, system, user);
  return UrlFetchApp.fetch(req.url, req);
}
/** One AI call with retry on the main model and then fallback models. Returns the HTTPResponse (success, or the first failure). */
function aiFetch_(cfg, system, user) {
  const models = aiModels_(cfg); let first = null, lastErr = null;
  for (let mi = 0; mi < models.length; mi++) {
    const tries = mi === 0 ? 2 : 1;
    for (let t = 1; t <= tries; t++) {
      let resp = null;
      try { resp = aiFetchWith_(cfg, models[mi], system, user); } catch (e) { lastErr = e; }
      if (resp) {
        if (!first) first = resp;
        if (!aiBusy_(resp)) return resp;
      }
      if (t < tries) Utilities.sleep(2000);
    }
  }
  if (first) return first;
  throw lastErr || new Error('Network error calling AI provider');
}
/** For batch calls already sent with fetchAll: if this answer was a busy/unknown-model error, retry it on the fallback models. */
function aiRescue_(cfg, system, user, resp) {
  if (cfg.provider !== 'gemini' || (resp && !aiBusy_(resp))) return resp;
  const models = aiModels_(cfg).slice(1);
  for (let i = 0; i < models.length; i++) {
    try { const r = aiFetchWith_(cfg, models[i], system, user); if (!aiBusy_(r)) return r; } catch (e) { /* try next */ }
  }
  return resp;
}

function aiParse_(cfg, resp) {
  const code = resp.getResponseCode(), raw = resp.getContentText();
  let j = null; try { j = JSON.parse(raw); } catch (e) { /* non-json */ }
  if (code < 200 || code >= 300) {
    const m = j && (j.error && (j.error.message || j.error) || j.message) || raw.slice(0, 200);
    return { ok: false, http: code, error: 'HTTP ' + code + ': ' + (typeof m === 'string' ? m : JSON.stringify(m)).slice(0, 300) };
  }
  let text = '', tin = 0, tout = 0, finish = '', truncated = false;
  if (cfg.provider === 'gemini') {
    const cand = j.candidates && j.candidates[0];
    const parts = cand && cand.content && cand.content.parts || [];
    text = parts.map(function (x) { return x.text || ''; }).join('');
    finish = cand && cand.finishReason || '';
    truncated = finish === 'MAX_TOKENS';
    if (!cand && j.promptFeedback && j.promptFeedback.blockReason) return { ok: false, http: code, error: 'AI blocked the request: ' + j.promptFeedback.blockReason };
    tin = j.usageMetadata ? j.usageMetadata.promptTokenCount || 0 : 0; tout = j.usageMetadata ? j.usageMetadata.candidatesTokenCount || 0 : 0;
  } else if (cfg.provider === 'anthropic') {
    text = (j.content || []).map(function (x) { return x.text || ''; }).join('');
    finish = j.stop_reason || ''; truncated = finish === 'max_tokens';
    tin = j.usage ? j.usage.input_tokens || 0 : 0; tout = j.usage ? j.usage.output_tokens || 0 : 0;
  } else {
    text = j.choices && j.choices[0] && j.choices[0].message ? j.choices[0].message.content || '' : '';
    finish = j.choices && j.choices[0] && j.choices[0].finish_reason || ''; truncated = finish === 'length';
    tin = j.usage ? j.usage.prompt_tokens || 0 : 0; tout = j.usage ? j.usage.completion_tokens || 0 : 0;
  }
  if (!text) return { ok: false, http: code, error: 'Empty AI response' + (finish ? ' (stopped: ' + finish + ')' : '') };
  return { ok: true, text: text, tin: tin, tout: tout, truncated: truncated, finish: finish };
}

/**
 * Parse the JSON object inside an AI reply.
 * salvage=true: if the reply was cut off mid-array (token limit, provider hiccup), keep every
 * COMPLETE item and close the brackets instead of failing the whole call.
 */
function extractJson_(text, salvage) {
  const t = String(text).replace(/```json|```/g, '').trim();
  const a = t.indexOf('{');
  if (a < 0) throw new Error('No JSON object in AI response');
  const b = t.lastIndexOf('}');
  if (b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch (e) { if (!salvage) throw new Error('Bad JSON: ' + e.message); } }
  else if (!salvage) throw new Error('No complete JSON object in AI response (reply was cut off)');
  // salvage: walk back through every "}" and try closing the array + object after it
  const s = t.slice(a);
  const closers = ['', ']}', ']}}', '}]}'];
  for (let end = s.lastIndexOf('}'); end > 0; end = s.lastIndexOf('}', end - 1)) {
    const head = s.slice(0, end + 1);
    for (let c = 0; c < closers.length; c++) {
      try { return JSON.parse(head + closers[c]); } catch (e) { /* keep trying */ }
    }
  }
  throw new Error('Could not recover any complete item from the AI reply');
}
function bumpUsage_(n) {
  const p = PropertiesService.getScriptProperties(), k = 'USAGE_' + today_();
  const v = (parseInt(p.getProperty(k) || '0', 10)) + n; p.setProperty(k, String(v)); return v;
}
function usageToday_() { return parseInt(PropertiesService.getScriptProperties().getProperty('USAGE_' + today_()) || '0', 10); }

function testConnection() {
  requireAdmin_();
  const cfg = getConfig_();
  try {
    const req = aiRequest_(cfg, 'Reply with JSON only.', 'Return {"ok": true}');
    const t0 = Date.now();
    const r = aiParse_(cfg, UrlFetchApp.fetch(req.url, req));
    if (!r.ok) return { ok: false, message: r.error };
    return { ok: true, message: 'Connected to ' + cfg.provider + ' / ' + cfg.model + ' in ' + (Date.now() - t0) + ' ms.' };
  } catch (e) { return { ok: false, message: String(e.message || e) }; }
}

/* ============================== CURRICULUM RESOLUTION ============================== */

function codeOf_(v) { const m = /^\s*([A-Za-z]{0,3}\d+(?:\.\d+)*)/.exec(str_(v)); return m ? m[1] : ''; }
/**
 * Most school RPTs print only the learning-standard (SP) codes, e.g. "Speaking 2.1.1".
 * The content standard (SK) is simply the first two numbers of the SP: 2.1.1 -> 2.1.
 * Fill SK / SK2 from SP / SP2 when they are empty, so the RPT never shows an empty SK.
 */
function skOfSp_(sp) { const p = codeOf_(sp).split('.'); return p.length >= 3 ? p.slice(0, 2).join('.') : ''; }
function fillSk_(o) {
  if (!str_(o.SK) && str_(o.SP)) o.SK = skOfSp_(o.SP);
  if (!str_(o.SK2) && str_(o.SP2)) o.SK2 = skOfSp_(o.SP2);
  if (str_(o.SK2) && codeOf_(o.SK2) === codeOf_(o.SK)) o.SK2 = '';   // both SPs under the same SK: one SK is enough
  return o;
}
/** One-click repair for rows imported earlier: fill SK/SK2 from the SP codes and re-check against Curriculum. */
function repairRptStandards() {
  me_();
  const t = readTable_('RPT'), map = currMap_(); let n = 0;
  t.rows.forEach(function (r) {
    const f = fillSk_(Object.assign({}, r)), v = rptVerified_(f, map);
    if (str_(f.SK) !== str_(r.SK) || str_(f.SK2) !== str_(r.SK2) || v !== str_(r.Verified)) {
      updateObject_('RPT', r._row, { SK: f.SK, SK2: f.SK2, Verified: v }); n++;
    }
  });
  return n;
}
function norm_(s) { return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase(); }
function subj_(s) { return str_(s).toUpperCase(); }

function currMap_() {
  const m = {};
  readTable_('Curriculum').rows.forEach(function (r) {
    if (r.Status !== 'Approved') return;
    m[[r.Form, subj_(r.Subject), r.Type, r.Code].join('|')] = r;
  });
  return m;
}
function resolveStd_(map, form, subject, type, value) {
  const code = codeOf_(value);
  if (!code) return null;
  return map[[String(form), subj_(subject), type, code].join('|')] || null;
}

function seedCurriculumFromLessons() {
  const les = readLessons_();
  const have = {}; readTable_('Curriculum').rows.forEach(function (r) { have[[r.Form, subj_(r.Subject), r.Type, r.Code].join('|')] = 1; });
  const freq = {};
  les.forEach(function (r) {
    const form = String(r.LessonID).charAt(1), sub = subj_(r.Subject);
    ['SK', 'SP', 'SK2', 'SP2'].forEach(function (c) {
      const v = str_(r[c]); const code = codeOf_(v); if (!code) return;
      const type = code.split('.').length >= 3 ? 'SP' : 'SK';
      const k = [form, sub, type, code].join('|');
      freq[k] = freq[k] || {}; freq[k][v] = (freq[k][v] || 0) + 1;
    });
  });
  const counters = {}, out = [];
  Object.keys(freq).sort().forEach(function (k) {
    if (have[k]) return;
    const p = k.split('|'); const best = Object.keys(freq[k]).sort(function (a, b) { return freq[k][b] - freq[k][a]; })[0];
    const ck = p[0] + p[1] + p[2]; counters[ck] = (counters[ck] || 0) + 1;
    out.push({
      CurrID: 'CURR-F' + p[0] + '-' + subjCode_(p[1]) + '-' + p[2] + '-' + pad_(counters[ck] + countExisting_(p[0], p[1], p[2]), 3),
      Form: p[0], Subject: p[1], Type: p[2], Code: p[3], Text: best, ParentSK: p[2] === 'SP' ? p[3].split('.').slice(0, 2).join('.') : '',
      SourceDoc: 'Existing Lessons sheet', Status: 'Approved', Verified: 'Y'
    });
  });
  appendObjects_('Curriculum', out);
  return out.length + ' standards added to Curriculum.';
}
function countExisting_(form, subject, type) {
  return readTable_('Curriculum').rows.filter(function (r) { return String(r.Form) === form && subj_(r.Subject) === subject && r.Type === type; }).length;
}
function subjCode_(subject) {
  const r = readTable_('Subjects').rows.filter(function (x) { return subj_(x.Subject) === subj_(subject); })[0];
  return r && r.Code ? r.Code : subj_(subject).replace(/[^A-Z]/g, '').slice(0, 3);
}

/* ============================== LESSONS SHEET ACCESS ============================== */

function readLessons_() {
  const sh = sheet_('Lessons');
  const last = sh.getLastRow();
  if (last < 2) return [];
  const v = sh.getRange(2, 1, last - 1, 13).getValues();
  const out = [];
  v.forEach(function (row, i) {
    if (str_(row[0]) === '') return;
    const o = { _row: i + 2 };
    LESSON_HEADERS.forEach(function (h, j) { o[h] = clean_(row[j]); });
    out.push(o);
  });
  return out;
}
function nlStyle_() {
  const sh = sheet_('Lessons');
  if (sh.getLastRow() < 2) return '\n';
  return String(sh.getRange(2, 11).getValue()).indexOf('\r\n') >= 0 ? '\r\n' : '\n';
}
function reflectionTemplate_() {
  const sh = sheet_('Lessons');
  if (sh.getLastRow() >= 2) { const v = str_(sh.getRange(2, 12).getValue()); if (v) return sh.getRange(2, 12).getValue(); }
  return DEFAULT_REFLECTION;
}

/** The ONLY function that appends to Lessons. rows are arrays of 13 values in header order. */
function appendLessons_(rows) {
  if (!rows.length) return;
  withLock_(function () {
    assertLessonsSchema_();
    const sh = sheet_('Lessons');
    const lastRow = sh.getLastRow();
    const colA = lastRow > 0 ? sh.getRange(1, 1, lastRow, 1).getValues() : [['LessonID']];
    let end = colA.length; while (end > 1 && str_(colA[end - 1][0]) === '') end--;
    const ids = {}; colA.forEach(function (r) { ids[str_(r[0])] = 1; });
    rows.forEach(function (r) {
      if (r.length !== 13) throw new Error('Internal error: lesson row must have 13 values');
      if (ids[str_(r[0])]) throw new Error('Duplicate LessonID ' + r[0] + ' - write blocked');
      ids[str_(r[0])] = 1;
    });
    const start = end + 1;
    const target = sh.getRange(start, 1, rows.length, 13);
    if (end >= 2) sh.getRange(2, 1, 1, 13).copyTo(target, SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false);
    rows.forEach(function (r, i) { if (typeof r[1] === 'string' && r[1] !== '') sh.getRange(start + i, 2).setNumberFormat('@'); });
    target.setValues(rows);
  });
}
function updateLesson_(id, patch) {
  return withLock_(function () {
    assertLessonsSchema_();
    const sh = sheet_('Lessons');
    const colA = sh.getRange(1, 1, sh.getLastRow(), 1).getValues();
    let row = -1; for (let i = 1; i < colA.length; i++) if (str_(colA[i][0]) === id) { row = i + 1; break; }
    if (row < 0) throw new Error('Lesson ' + id + ' not found');
    const rng = sh.getRange(row, 1, 1, 13), cur = rng.getValues()[0];
    LESSON_HEADERS.forEach(function (h, j) {
      if (h === 'LessonID' || patch[h] === undefined) return;
      if (h === 'Week' && typeof patch[h] === 'string' && patch[h] !== '') sh.getRange(row, 2).setNumberFormat('@');
      cur[j] = patch[h];
    });
    rng.setValues([cur]);
    return row;
  });
}
function deleteLessonRow_(id) {
  return withLock_(function () {
    assertLessonsSchema_();
    const sh = sheet_('Lessons');
    const colA = sh.getRange(1, 1, sh.getLastRow(), 1).getValues();
    for (let i = 1; i < colA.length; i++) if (str_(colA[i][0]) === id) { sh.deleteRow(i + 1); return true; }
    return false;
  });
}

/* ============================== LESSON META + VERSIONS ============================== */

function metaMap_() { const m = {}; readTable_('Lesson_Meta').rows.forEach(function (r) { m[r.LessonID] = r; }); return m; }
function upsertMeta_(id, patch) {
  const t = readTable_('Lesson_Meta');
  const hit = t.rows.filter(function (r) { return r.LessonID === id; })[0];
  patch.UpdatedAt = now_();
  if (hit) updateObject_('Lesson_Meta', hit._row, patch);
  else { patch.LessonID = id; patch.CreatedAt = patch.CreatedAt || now_(); patch.Version = patch.Version || 1; appendObjects_('Lesson_Meta', [patch]); }
}
function snapshot_(id, reason, user) {
  const les = readLessons_().filter(function (r) { return r.LessonID === id; })[0];
  if (!les) return;
  const meta = metaMap_()[id]; const ver = meta ? (parseInt(meta.Version, 10) || 1) : 1;
  const snap = {}; LESSON_HEADERS.forEach(function (h) { snap[h] = les[h]; });
  appendObjects_('Lesson_Versions', [{ VersionID: id + '-v' + ver + '-' + Date.now(), LessonID: id, Version: ver, Timestamp: now_(), User: user, Reason: reason, Snapshot: JSON.stringify(snap) }]);
  upsertMeta_(id, { Version: ver + 1 });
}

/* ============================== LESSON API ============================== */

function bootstrap() {
  const u = me_();
  try { migrateSchema_(); } catch (e) { /* non-fatal */ }
  let subjects = [], schema = checkSchema();
  try { subjects = readTable_('Subjects').rows.map(function (r) { return r.Subject; }); } catch (e) { return { needsSetup: true, user: u }; }
  return { user: u, subjects: subjects, schema: schema, periodMin: parseInt(getConfig_().periodMinutes, 10) || 40, ai: { provider: getConfig_().provider, model: getConfig_().model, hasKey: !!PropertiesService.getScriptProperties().getProperty('AI_API_KEY') } };
}

function listLessons(f) {
  const u = me_(); f = f || {};
  const meta = metaMap_(), q = norm_(f.search);
  const out = [];
  readLessons_().forEach(function (r) {
    const m = meta[r.LessonID];
    if (u.role !== 'admin' && !canSee_(m, u)) return;
    const form = String(r.LessonID).charAt(1);
    const status = m ? m.Status : 'Legacy';
    if (f.form && String(f.form) !== form) return;
    if (f.subject && subj_(f.subject) !== subj_(r.Subject)) return;
    if (f.week !== undefined && f.week !== '' && str_(f.week) !== str_(r.Week) && !(m && str_(f.week) === str_(m.Week))) return;
    if (f.month && !(m && str_(m.Month) === str_(f.month))) return;
    if (f.year && !(m && str_(m.Year) === str_(f.year))) return;
    if (f.status && f.status !== status) return;
    if (q && norm_(r.Topic + ' ' + r.LessonID).indexOf(q) < 0) return;
    out.push({ LessonID: r.LessonID, Form: form, Week: r.Week || (m ? m.Week : ''), Subject: r.Subject, Topic: r.Topic, Language: r.Language, Status: status, Year: m ? m.Year : '', Part: m ? m.Part : '', Parts: m ? m.Parts : '', DurationMin: m ? m.DurationMin : '' });
  });
  return out;
}
function getLesson(id) {
  const u = me_(); const m = metaMap_()[id];
  if (u.role !== 'admin' && !canSee_(m, u)) throw new Error('Not permitted');
  const r = readLessons_().filter(function (x) { return x.LessonID === id; })[0];
  if (!r) throw new Error('Lesson not found');
  const o = {}; LESSON_HEADERS.forEach(function (h) { o[h] = r[h]; });
  o._status = m ? m.Status : 'Legacy'; o._version = m ? m.Version : 1; o._model = m ? m.Model : '';
  o._part = m ? m.Part : ''; o._parts = m ? m.Parts : ''; o._duration = m ? m.DurationMin : ''; o._focus = m ? m.Focus : '';
  return o;
}
function saveLesson(id, fields, reason) {
  const u = me_();
  const m = metaMap_()[id];
  if (u.role !== 'admin' && !canSee_(m, u)) throw new Error('Not permitted');
  const patch = {}; LESSON_HEADERS.forEach(function (h) { if (h !== 'LessonID' && fields[h] !== undefined) patch[h] = fields[h]; });
  if (!str_(patch.Topic !== undefined ? patch.Topic : 'x')) throw new Error('Topic cannot be empty');
  const before = getLesson(id);
  if (patch.Activities !== undefined) patch.Activities = String(patch.Activities).replace(/\r\n/g, '\n').replace(/\n/g, nlStyle_());
  snapshot_(id, reason || 'Manual edit', u.email);
  updateLesson_(id, patch);
  upsertMeta_(id, { Status: m ? (m.Status === 'Approved' ? 'Draft' : m.Status) : 'Legacy', CreatedBy: m ? m.CreatedBy : u.email, Form: String(id).charAt(1), Subject: patch.Subject || before.Subject });
  return getLesson(id);
}
function approveLessons(ids) {
  const u = me_();
  ids.forEach(function (id) {
    const m = metaMap_()[id];
    if (u.role !== 'admin' && !canSee_(m, u)) return;
    const les = readLessons_().filter(function (r) { return r.LessonID === id; })[0];
    if (!les) return;
    upsertMeta_(id, { Status: 'Approved', Form: String(id).charAt(1), Subject: les.Subject, CreatedBy: m ? m.CreatedBy : u.email });
  });
  return ids.length;
}
function deleteLesson(id) {
  const u = me_(); const m = metaMap_()[id];
  if (!m || m.Status !== 'Draft') throw new Error('Only generated drafts can be deleted. Approved and legacy lessons are protected.');
  if (u.role !== 'admin' && !canSee_(m, u)) throw new Error('Not permitted');
  snapshot_(id, 'Deleted draft', u.email);
  deleteLessonRow_(id);
  upsertMeta_(id, { Status: 'Deleted' });
  readTable_('RPT').rows.forEach(function (r) {
    const l = idList_(r.LessonID);
    if (l.indexOf(id) >= 0) updateObject_('RPT', r._row, { LessonID: l.filter(function (x) { return x !== id; }).join(',') });
  });
  return true;
}
function duplicateLesson(id) {
  const u = me_(); const src = getLesson(id);
  const used = {}; readLessons_().forEach(function (r) { used[r.LessonID] = 1; });
  const newId = allocateId_(String(id).charAt(1), used);
  const row = LESSON_HEADERS.map(function (h) { return h === 'LessonID' ? newId : src[h]; });
  appendLessons_([row]);
  upsertMeta_(newId, { Form: String(id).charAt(1), Subject: src.Subject, Week: src.Week, Status: 'Draft', CreatedBy: u.email, Version: 1 });
  return newId;
}
function listVersions(id) {
  me_();
  return readTable_('Lesson_Versions').rows.filter(function (r) { return r.LessonID === id; })
    .map(function (r) { return { VersionID: r.VersionID, Version: r.Version, Timestamp: r.Timestamp, User: r.User, Reason: r.Reason }; }).reverse();
}
function restoreVersion(versionId) {
  const u = me_();
  const v = readTable_('Lesson_Versions').rows.filter(function (r) { return r.VersionID === versionId; })[0];
  if (!v) throw new Error('Version not found');
  snapshot_(v.LessonID, 'Before restore of v' + v.Version, u.email);
  updateLesson_(v.LessonID, JSON.parse(v.Snapshot));
  return getLesson(v.LessonID);
}

function allocateId_(form, used) {
  let max = 0;
  Object.keys(used).forEach(function (id) { const m = /^L(\d)(\d{3,})$/.exec(id); if (m && m[1] === String(form)) max = Math.max(max, parseInt(m[2], 10)); });
  const n = max + 1;
  if (n > 9999) throw new Error('LessonID range for Form ' + form + ' is exhausted (9999)');
  const id = 'L' + form + pad_(n, 3); used[id] = 1; return id;
}

/* ============================== GENERIC TABLE API (RPT / Curriculum / Teachers / Subjects) ============================== */

function listTable(name, f) {
  const u = me_(); if (!KEYS[name]) throw new Error('Bad table');
  if (name === 'Teachers' && u.role !== 'admin') throw new Error('Administrator permission required.');
  f = f || {};
  return readTable_(name).rows.filter(function (r) {
    if (f.form && String(r.Form) !== String(f.form)) return false;
    if (f.subject && subj_(r.Subject) !== subj_(f.subject)) return false;
    if (f.year && String(r.Year) !== String(f.year)) return false;
    if (f.status && r.Status !== f.status) return false;
    if (f.search && norm_(JSON.stringify(r)).indexOf(norm_(f.search)) < 0) return false;
    return true;
  }).map(function (r) { delete r._row; return r; });
}
function saveRow(name, obj) {
  const u = me_(); if (!KEYS[name]) throw new Error('Bad table');
  if (name !== 'RPT') requireAdmin_();
  const key = KEYS[name], t = readTable_(name);
  if (obj.Subject) obj.Subject = subj_(obj.Subject);
  if (name === 'Curriculum') {
    obj.Code = codeOf_(obj.Code || obj.Text);
    if (!obj.Code) throw new Error('Code is required (e.g. 2.1 or 2.1.1)');
    if (!obj.Type) obj.Type = obj.Code.split('.').length >= 3 ? 'SP' : 'SK';
    if (obj.Type === 'SP' && !obj.ParentSK) obj.ParentSK = obj.Code.split('.').slice(0, 2).join('.');
    obj.Status = obj.Status || 'Approved'; obj.Verified = obj.Verified || 'Y'; obj.SourceDoc = obj.SourceDoc || 'Manual entry';
  }
  if (name === 'RPT') { obj.Status = obj.Status || 'Approved'; obj.Verified = obj.Verified || ''; }
  if (!str_(obj[key])) {
    if (name === 'Curriculum') {
      const n = t.rows.filter(function (r) { return String(r.Form) === String(obj.Form) && subj_(r.Subject) === obj.Subject && r.Type === obj.Type; }).length + 1;
      obj[key] = 'CURR-F' + obj.Form + '-' + subjCode_(obj.Subject) + '-' + obj.Type + '-' + pad_(n, 3);
      while (t.rows.some(function (r) { return r[key] === obj[key]; })) { obj[key] = obj[key].replace(/-(\d+)$/, function (m, d) { return '-' + pad_(parseInt(d, 10) + 1, 3); }); }
    } else if (name === 'RPT') {
      const n = t.rows.filter(function (r) { return String(r.Year) === String(obj.Year) && String(r.Form) === String(obj.Form) && subj_(r.Subject) === obj.Subject; }).length + 1;
      obj[key] = 'RPT-' + obj.Year + '-F' + obj.Form + '-' + subjCode_(obj.Subject) + '-' + pad_(n, 3);
      while (t.rows.some(function (r) { return r[key] === obj[key]; })) { obj[key] = obj[key].replace(/-(\d+)$/, function (m, d) { return '-' + pad_(parseInt(d, 10) + 1, 3); }); }
    } else throw new Error(key + ' is required');
  }
  const hit = t.rows.filter(function (r) { return String(r[key]).toLowerCase() === String(obj[key]).toLowerCase(); })[0];
  if (name === 'RPT') { fillSk_(obj); obj.Verified = rptVerified_(obj); }
  if (hit) updateObject_(name, hit._row, obj); else appendObjects_(name, [obj]);
  return obj[key];
}
function deleteRows(name, keys) {
  me_(); if (!KEYS[name]) throw new Error('Bad table'); if (name !== 'RPT') requireAdmin_();
  const key = KEYS[name], t = readTable_(name);
  const rows = t.rows.filter(function (r) { return keys.indexOf(String(r[key])) >= 0; }).map(function (r) { return r._row; }).sort(function (a, b) { return b - a; });
  rows.forEach(function (r) { t.sh.deleteRow(r); });
  return rows.length;
}
function approveRows(name, keys) {
  me_(); if (name !== 'RPT' && name !== 'Curriculum') throw new Error('Bad table'); if (name === 'Curriculum') requireAdmin_();
  const key = KEYS[name], t = readTable_(name); let n = 0;
  t.rows.forEach(function (r) { if (keys.indexOf(String(r[key])) >= 0) { updateObject_(name, r._row, { Status: 'Approved' }); n++; } });
  return n;
}
function rptVerified_(obj, map) {
  map = map || currMap_();
  obj = fillSk_(Object.assign({}, obj));
  const ok = resolveStd_(map, obj.Form, obj.Subject, 'SK', obj.SK) && resolveStd_(map, obj.Form, obj.Subject, 'SP', obj.SP) &&
    (!str_(obj.SK2) || resolveStd_(map, obj.Form, obj.Subject, 'SK', obj.SK2)) && (!str_(obj.SP2) || resolveStd_(map, obj.Form, obj.Subject, 'SP', obj.SP2));
  return ok ? 'Y' : 'N';
}
/** Paste rows copied from Excel (tab separated). First line = header names from the RPT sheet. */
function importRptTsv(base, tsv) {
  me_();
  const lines = String(tsv).split(/\r?\n/).filter(function (l) { return l.trim() !== ''; });
  if (lines.length < 2) throw new Error('Paste a header row plus at least one data row.');
  const head = lines[0].split('\t').map(function (h) { return h.trim(); });
  const t = readTable_('RPT'); const map = currMap_(); const out = [];
  let n = t.rows.filter(function (r) { return String(r.Year) === String(base.Year) && String(r.Form) === String(base.Form) && subj_(r.Subject) === subj_(base.Subject); }).length;
  lines.slice(1).forEach(function (l) {
    const c = l.split('\t'), o = {};
    head.forEach(function (h, i) { if (SCHEMA.RPT.indexOf(h) >= 0) o[h] = str_(c[i]); });
    ['Year', 'Form', 'Subject', 'Language', 'DurationMin'].forEach(function (k) { if (!o[k] && base[k]) o[k] = base[k]; });
    o.Subject = subj_(o.Subject); n++;
    o.RPTID = 'RPT-' + o.Year + '-F' + o.Form + '-' + subjCode_(o.Subject) + '-' + pad_(n, 3);
    o.Status = 'Approved'; o.SourceDoc = 'Pasted'; o.LessonID = '';
    fillSk_(o);
    o.Verified = rptVerified_(o, map);
    out.push(o);
  });
  appendObjects_('RPT', out);
  return { added: out.length, unverified: out.filter(function (o) { return o.Verified !== 'Y'; }).length };
}

/* ============================== PROMPTING + VALIDATION ============================== */

function timetableMinutes_(form) {
  // uses Planner.gs readers: handles 9:00 / 7.40 / 1:20 (afternoon) and real time cells
  try {
    const r = plRead_('Timetable').rows.filter(function (x) { return String(x.Form) === String(form) && x.StartTime && x.EndTime && plDurMin_(x) > 0; })[0];
    return r ? plDurMin_(r) : 0;
  } catch (e) { return 0; }
}
function stripNum_(s) { return str_(s).replace(/^\s*(?:\d+[\.\)]|[-*•])\s*/, ''); }

function styleExample_(lessons, subject, form) {
  const c = lessons.filter(function (r) { return subj_(r.Subject) === subj_(subject) && String(r.LessonID).charAt(1) === String(form) && str_(r.Activities).length > 200; });
  if (!c.length) return '';
  const r = c[c.length - 1];
  return 'STYLE REFERENCE (an existing lesson by this teacher - imitate its tone, style and layout, NOT its content; the length must follow the lesson duration given in the task):\n' +
    'Objective: ' + r.Objective + '\nSuccessCriteria: ' + r.SuccessCriteria + '\nActivities:\n' + String(r.Activities).slice(0, 1800) + '\n\n';
}

function sysPrompt_() {
  return 'You are an expert Malaysian secondary-school teacher and KSSM curriculum specialist who writes Rancangan Pengajaran Harian (RPH). ' +
    'You write practical, classroom-ready lesson content. You NEVER invent, alter or restate curriculum codes: the standards are supplied and are final. ' +
    'Respond with ONE valid JSON object only - no markdown, no commentary.';
}

function contextText_(ctx, cfg, example, lock, withDuration) {
  const bm = ctx.language === 'BM';
  let u = '';
  u += 'CONTEXT\nCountry: Malaysia\nForm: ' + ctx.form + '\nSubject: ' + ctx.subject + '\nAcademic year: ' + ctx.year + '\nWeek: ' + ctx.week +
    '\nTopic (from approved school RPT): ' + ctx.topic + (ctx.subtopic ? '\nSub-topic chosen by the teacher (centre the lesson on this focus within the topic): ' + ctx.subtopic : '') + (withDuration ? '\nLesson duration: ' + ctx.duration + ' minutes' : '') +
    '\nInstructional language of the lesson text: ' + (bm ? 'Bahasa Melayu' : 'English') + '\n';
  if (ctx.className) u += 'Class: ' + ctx.className + '\n';
  if (ctx.part) {
    u += '\nSEQUENCE: this lesson is Part ' + ctx.part.part + ' of ' + ctx.part.parts + ' for the same topic.' +
      (ctx.part.focus ? ' Focus of this lesson: ' + ctx.part.focus + '.' : '') + ' Do not repeat what the other parts cover.\n';
    if (ctx.part.others && ctx.part.others.length) u += 'Other parts: ' + ctx.part.others.join(' | ') + '\n';
  }
  u += '\nOFFICIAL STANDARDS (verbatim, do not change):\n';
  ctx.standards.forEach(function (s) { u += '- ' + s.label + ': ' + s.text + '\n'; });
  if (ctx.guidance) u += '\nSUBJECT PEDAGOGY: ' + ctx.guidance + '\n';
  if (cfg.instructions) u += '\nSCHOOL/ADMIN INSTRUCTIONS: ' + cfg.instructions + '\n';
  if (ctx.teacherNote) u += '\nTEACHER INSTRUCTIONS FOR THIS LESSON: ' + ctx.teacherNote + '\n';
  if (lock) u += '\nLOCKED CONTENT (keep the new text consistent with it):\n' + lock + '\n';
  if (example) u += '\n' + example;
  return u;
}

function buildPrompt_(ctx, cfg, example, lock) {
  const bm = ctx.language === 'BM';
  let u = contextText_(ctx, cfg, example, lock, true);
  u += '\nTASK\nWrite the lesson content for exactly this one lesson, covering the supplied standards, sized for ' + ctx.duration + ' minutes.\n' +
    '- "objectives": 2 or 3 short, measurable pupil outcomes. Each starts with an action verb phrase and does NOT include numbering or the stem "By the end of the lesson".\n' +
    '- "successCriteria": ONE observable sentence that begins with "' + (bm ? 'Murid boleh' : 'Pupils can') + '".\n' +
    '- "activities": three arrays of imperative teacher-led steps (no numbering): "pre" (1-3 steps), "development" (3-6 steps), "post" (1-3 steps). Mention timing only if useful. Activities must fit ' + ctx.duration + ' minutes and the subject.\n' +
    'Return exactly: {"objectives":["..."],"successCriteria":"...","activities":{"pre":["..."],"development":["..."],"post":["..."]}}';
  return { system: sysPrompt_(), user: u };
}

/* ---------- split topic -> several lessons (double / single periods) ---------- */

function cleanParts_(parts) {
  if (!parts || !parts.length) return [];
  if (parts.length > 10) throw new Error('Maximum 10 lessons per topic.');
  return parts.map(function (n) {
    n = parseInt(n, 10);
    if (!(n >= 1 && n <= 4)) throw new Error('Each lesson must be 1 to 4 periods.');
    return n;
  });
}
function splitPlan_(opts, cfg) {
  const raw = cleanParts_(opts.parts);
  if (!raw.length) return null;
  const pm = parseInt(opts.periodMin, 10) || parseInt(cfg.periodMinutes, 10) || 40;
  return { pm: pm, parts: raw.map(function (n) { return { periods: n, min: n * pm }; }) };
}
function structureText_(parts, pm) { return parts.map(function (n) { return (n * pm) + ' min'; }).join(' + '); }
function splitCfg_(cfg, n) {
  const c = {}; Object.keys(cfg).forEach(function (k) { c[k] = cfg[k]; });
  c.maxTokens = String(Math.min(16000, Math.max(parseInt(cfg.maxTokens, 10) || 4096, 1200 * n + 800)));
  return c;
}
function periodWord_(p) { return p === 1 ? 'single period' : p === 2 ? 'double period' : p === 3 ? 'triple period' : 'quadruple period'; }
function devRange_(p) { return p <= 1 ? '2-4' : p === 2 ? '4-7' : p === 3 ? '6-9' : '8-11'; }

function buildSplitPrompt_(ctx, cfg, example, split) {
  const bm = ctx.language === 'BM', n = split.parts.length;
  let u = contextText_(ctx, cfg, example, '', false);
  u += '\nLESSON STRUCTURE\n' + (n === 1 ? 'This topic is taught as ONE lesson (one period = ' + split.pm + ' minutes):\n'
    : 'This topic is taught as ' + n + ' separate lessons, in this order (one period = ' + split.pm + ' minutes):\n');
  split.parts.forEach(function (p, i) {
    u += 'Lesson ' + (i + 1) + ': ' + periodWord_(p.periods) + ', ' + p.min + ' minutes - development ' + devRange_(p.periods) + ' steps\n';
  });
  u += '\nTASK\n' + (n === 1 ? 'Write the lesson content for this lesson, covering the supplied standards, sized for its length.\n'
    : 'Plan and write all ' + n + ' lessons as ONE coherent teaching sequence for this topic.\n' +
    '- Together the lessons cover all the supplied standards. Each lesson has its own distinct focus that builds on the one before (for example: introduce, develop, practise, apply, consolidate). Never repeat the same activity or content in two lessons.\n' +
    '- Size every lesson to ITS OWN length: a longer lesson needs fuller, deeper tasks; a single-period lesson is tight and single-focus (for example practice, consolidation or a short formative check).\n') +
    '- "focus": a short phrase (max 12 words) naming what this lesson covers.\n' +
    '- "objectives": 2 or 3 short, measurable pupil outcomes. Each starts with an action verb phrase and does NOT include numbering or the stem "By the end of the lesson".\n' +
    '- "successCriteria": ONE observable sentence that begins with "' + (bm ? 'Murid boleh' : 'Pupils can') + '".\n' +
    '- "activities": three arrays of imperative teacher-led steps (no numbering): "pre" (1-3 steps), "development" (number of steps as listed above for that lesson), "post" (1-3 steps). Activities must fit that lesson\'s minutes.\n' +
    'Return exactly: {"lessons":[{"focus":"...","objectives":["..."],"successCriteria":"...","activities":{"pre":["..."],"development":["..."],"post":["..."]}}]} ' +
    'with exactly ' + n + ' object(s) in the order Lesson 1 to Lesson ' + n + '.';
  return { system: sysPrompt_(), user: u };
}

function validateAi_(ai) {
  const errs = [], warns = [];
  const obj = (ai.objectives || []).map(stripNum_).filter(Boolean);
  if (!obj.length) errs.push('No objectives');
  const sc = str_(ai.successCriteria);
  if (sc.length < 20) errs.push('Success criteria missing or too short');
  const a = ai.activities || {};
  const pre = (a.pre || []).map(stripNum_).filter(Boolean), dev = (a.development || []).map(stripNum_).filter(Boolean), post = (a.post || []).map(stripNum_).filter(Boolean);
  if (!pre.length || !dev.length || !post.length) errs.push('Activities must have pre, development and post steps');
  const vague = /^(know|learn|appreciate|be aware|be familiar)\b/i;
  obj.forEach(function (o) { if (vague.test(o)) warns.push('Objective not very measurable: "' + o.slice(0, 40) + '"'); });
  return { ok: !errs.length, errors: errs, warnings: warns, obj: obj, sc: sc, pre: pre, dev: dev, post: post };
}

function compose_(v, ctx, cfg, nl) {
  const bm = ctx.language === 'BM';
  const objective = (bm ? 'Pada akhir pelajaran, murid dapat: ' : 'By the end of the lesson, pupils will be able to: ') + v.obj.map(function (o, i) { return (i + 1) + '. ' + o.replace(/[.\s]+$/, ''); }).join(' ');
  let sc = v.sc; const lead = bm ? 'Murid boleh' : 'Pupils can';
  if (sc.toLowerCase().indexOf(lead.toLowerCase()) !== 0) sc = lead + ' ' + sc.charAt(0).toLowerCase() + sc.slice(1);
  const block = function (head, steps) { return head + nl + steps.map(function (s, i) { return (i + 1) + '. ' + s; }).join(nl); };
  const activities = block(cfg.headPre, v.pre) + nl + nl + block(cfg.headDev, v.dev) + nl + nl + block(cfg.headPost, v.post);
  return { objective: objective, success: sc, activities: activities };
}

/* ============================== CONTEXT FROM RPT ROW ============================== */

function makeCtx_(rpt, map, subjectsCfg, cfg, note) {
  rpt = fillSk_(Object.assign({}, rpt));
  const form = String(rpt.Form), subject = subj_(rpt.Subject);
  const std = [], miss = [], ids = [];
  const slots = [['SK', 'SK', rpt.SK, true], ['SP', 'SP', rpt.SP, true], ['SK2', 'SK', rpt.SK2, false], ['SP2', 'SP', rpt.SP2, false]];
  const resolved = {};
  slots.forEach(function (s) {
    if (!str_(s[2])) { if (s[3]) miss.push(s[0] + ' is empty in RPT'); resolved[s[0]] = ''; return; }
    const r = resolveStd_(map, form, subject, s[1], s[2]);
    if (!r) { miss.push(s[0] + ' "' + codeOf_(s[2]) + '" is not an approved ' + s[1] + ' in Curriculum for Form ' + form + ' ' + subject); resolved[s[0]] = ''; return; }
    resolved[s[0]] = r.Text; ids.push(r.CurrID); std.push({ label: s[0], text: r.Text });
  });
  const sj = subjectsCfg[subject] || {};
  const dur = parseInt(rpt.DurationMin, 10) || timetableMinutes_(form) || parseInt(cfg.defaultDuration, 10) || 60;
  return {
    rptId: rpt.RPTID, year: rpt.Year, form: form, subject: subject, week: rpt.Week, month: rpt.Month, topic: rpt.Topic, className: rpt.Class,
    language: str_(rpt.Language) || str_(sj.DefaultLanguage) || cfg.defaultLanguage, duration: dur, standards: std, resolved: resolved,
    missing: miss, currIds: ids, guidance: sj.Guidance || '', teacherNote: note || ''
  };
}
function subjectsCfg_() { const m = {}; readTable_('Subjects').rows.forEach(function (r) { m[subj_(r.Subject)] = r; }); return m; }

/* ============================== JOBS ============================== */

function selectRpt_(mode, p) {
  const lessonsById = {}; readLessons_().forEach(function (r) { lessonsById[r.LessonID] = 1; });
  return readTable_('RPT').rows.filter(function (r) {
    if (r.Status !== 'Approved') return false;
    if (mode === 'single') return r.RPTID === p.rptId;
    if (mode === 'pick') return (p.rptIds || []).indexOf(r.RPTID) >= 0;
    if (p.year && String(r.Year) !== String(p.year)) return false;
    if (p.form && String(r.Form) !== String(p.form)) return false;
    if (p.subject && subj_(r.Subject) !== subj_(p.subject)) return false;
    if (mode === 'week' && str_(r.Week) !== str_(p.week)) return false;
    if (mode === 'month' && str_(r.Month) !== str_(p.month)) return false;
    return true;
  }).map(function (r) { r._exists = idList_(r.LessonID).some(function (x) { return !!lessonsById[x]; }); return r; });
}
function previewJob(mode, p) {
  me_();
  const parts = cleanParts_(p.parts), pm = parseInt(getConfig_().periodMinutes, 10) || 40;
  const rows = selectRpt_(mode, p);
  const todo = rows.filter(function (r) { return p.overwrite || !r._exists; });
  const map = currMap_(), sj = subjectsCfg_(), cfg = getConfig_();
  const problems = [];
  todo.forEach(function (r) { const c = makeCtx_(r, map, sj, cfg, ''); if (c.missing.length) problems.push(r.RPTID + ': ' + c.missing.join('; ')); });
  return {
    matched: rows.length, toGenerate: todo.length, lessonsTotal: todo.length * (parts.length || 1), structure: parts.length ? structureText_(parts, pm) : '', skippedExisting: rows.length - todo.length, problems: problems.slice(0, 30), problemCount: problems.length,
    items: todo.slice(0, 40).map(function (r) { return { RPTID: r.RPTID, Week: (p.weeks && str_(p.weeks[r.RPTID])) || r.Week, Topic: r.Topic, SK: codeOf_(r.SK), SP: codeOf_(r.SP) }; }),
    usageToday: usageToday_(), dailyLimit: parseInt(cfg.dailyLimit, 10)
  };
}
function startJob(mode, p) {
  const u = me_();
  if (mode === 'manual') {
    const rid = createManualRpt_(p);
    mode = 'pick'; p.rptIds = [rid]; p.weeks = {}; p.weeks[rid] = str_((p.manual || {}).week);
    p.subtopics = {}; if (str_((p.manual || {}).subtopic)) p.subtopics[rid] = str_(p.manual.subtopic).slice(0, 300);
  }
  const rows = selectRpt_(mode, p).filter(function (r) { return p.overwrite || !r._exists; });
  if (!rows.length) throw new Error('Nothing to generate for this selection.');
  const parts = cleanParts_(p.parts), periodMin = parseInt(getConfig_().periodMinutes, 10) || 40;
  autoBackup_();
  const jobId = 'JOB-' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyMMdd-HHmmss');
  appendObjects_('Jobs', [{ JobID: jobId, Mode: mode, Scope: [p.year, 'F' + (p.form || ''), p.subject, p.week ? 'W' + p.week : '', p.month ? 'M' + p.month : '', mode === 'pick' ? (p.rptIds || []).length + ' topic(s)' : '', parts.length ? 'split ' + parts.join('+') : ''].filter(Boolean).join(' '), Total: rows.length, Status: 'Running', CreatedBy: u.email, CreatedAt: now_(), Options: JSON.stringify({ overwrite: !!p.overwrite, note: p.note || '', parts: parts, periodMin: periodMin, weeks: p.weeks || {}, subtopics: p.subtopics || {} }) }]);
  appendObjects_('Gen_Queue', rows.map(function (r, i) { return { JobID: jobId, Seq: i + 1, RPTID: r.RPTID, Status: 'Pending', LessonID: '', Attempts: 0, Message: '', UpdatedAt: now_() }; }));
  ensureTrigger_();
  return jobId;
}
function jobProgress_(jobId, qAll, jAll) {
  const q = (qAll || readTable_('Gen_Queue').rows).filter(function (r) { return r.JobID === jobId; });
  const j = (jAll || readTable_('Jobs').rows).filter(function (r) { return r.JobID === jobId; })[0];
  const c = { Pending: 0, Done: 0, Failed: 0 }; q.forEach(function (r) { c[r.Status] = (c[r.Status] || 0) + 1; });
  return { jobId: jobId, status: j ? j.Status : '?', total: q.length, done: c.Done, failed: c.Failed, pending: c.Pending, usageToday: usageToday_(),
    errors: q.filter(function (r) { return r.Status === 'Failed' || (r.Status === 'Pending' && r.Message); }).slice(0, 15).map(function (r) { return r.RPTID + ': ' + r.Message; }) };
}
function listJobs() {
  const u = me_();
  const jAll = readTable_('Jobs').rows, qAll = readTable_('Gen_Queue').rows;
  return jAll.filter(function (r) { return u.role === 'admin' || r.CreatedBy === u.email; }).slice(-15).reverse().map(function (r) {
    const p = jobProgress_(r.JobID, qAll, jAll); return { JobID: r.JobID, Scope: r.Scope, Mode: r.Mode, Status: r.Status, total: p.total, done: p.done, failed: p.failed, pending: p.pending, CreatedAt: r.CreatedAt };
  });
}
function jobAction(jobId, action) {
  me_();
  const j = readTable_('Jobs').rows.filter(function (r) { return r.JobID === jobId; })[0];
  if (!j) throw new Error('Job not found');
  if (action === 'pause') updateObject_('Jobs', j._row, { Status: 'Paused' });
  if (action === 'cancel') updateObject_('Jobs', j._row, { Status: 'Cancelled' });
  if (action === 'resume') { updateObject_('Jobs', j._row, { Status: 'Running' }); ensureTrigger_(); }
  if (action === 'retry') {
    readTable_('Gen_Queue').rows.filter(function (r) { return r.JobID === jobId && r.Status === 'Failed'; }).forEach(function (r) { updateObject_('Gen_Queue', r._row, { Status: 'Pending', Attempts: 0, Message: '' }); });
    updateObject_('Jobs', j._row, { Status: 'Running' }); ensureTrigger_();
  }
  return jobProgress_(jobId);
}
function runJob(jobId) { me_(); return processJob_(jobId, 90000); }

function ensureTrigger_() {
  const has = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'resumeJobs'; });
  if (!has) ScriptApp.newTrigger('resumeJobs').timeBased().everyMinutes(1).create();
}
function resumeJobs() {
  const running = readTable_('Jobs').rows.filter(function (r) { return r.Status === 'Running'; });
  if (!running.length) { ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'resumeJobs') ScriptApp.deleteTrigger(t); }); return; }
  running.forEach(function (j) { processJob_(j.JobID, 200000); });
}

function processJob_(jobId, budgetMs) {
  const cache = CacheService.getScriptCache();
  if (cache.get('JOB_BUSY')) return Object.assign(jobProgress_(jobId), { busy: true });
  cache.put('JOB_BUSY', '1', 240);
  const t0 = Date.now();
  try {
    const cfg = getConfig_(), nl = nlStyle_(), reflection = reflectionTemplate_();
    const jobRow = readTable_('Jobs').rows.filter(function (r) { return r.JobID === jobId; })[0];
    if (!jobRow || jobRow.Status !== 'Running') return jobProgress_(jobId);
    const opts = JSON.parse(jobRow.Options || '{}');
    const batchSize = Math.max(1, Math.min(10, parseInt(cfg.batchSize, 10) || 4));
    const maxRetries = parseInt(cfg.maxRetries, 10) || 0, limit = parseInt(cfg.dailyLimit, 10) || 1e9;
    const map = currMap_(), sj = subjectsCfg_(), lessons = readLessons_();
    const rptById = {}; readTable_('RPT').rows.forEach(function (r) { rptById[r.RPTID] = r; });
    const used = {}; lessons.forEach(function (r) { used[r.LessonID] = 1; });
    const split = splitPlan_(opts, cfg);

    while (Date.now() - t0 < budgetMs - 50000) {
      const pend = readTable_('Gen_Queue').rows.filter(function (r) { return r.JobID === jobId && r.Status === 'Pending'; }).slice(0, batchSize);
      if (!pend.length) { updateObject_('Jobs', jobRow._row, { Status: 'Done' }); break; }
      if (usageToday_() + pend.length > limit) {
        updateObject_('Jobs', jobRow._row, { Status: 'Paused' });
        log_([{ Timestamp: now_(), User: 'system', JobID: jobId, Status: 'PAUSED', Message: 'Daily request limit reached (' + limit + ')' }]);
        break;
      }
      const items = [], reqs = [], logs = [], newRows = [], metaOps = [], rptOps = [];
      pend.forEach(function (q) {
        const rpt0 = rptById[q.RPTID];
        const rpt = (rpt0 && opts.weeks && str_(opts.weeks[q.RPTID])) ? Object.assign({}, rpt0, { Week: str_(opts.weeks[q.RPTID]) }) : rpt0;
        if (!rpt) { updateObject_('Gen_Queue', q._row, { Status: 'Failed', Message: 'RPT row not found', UpdatedAt: now_() }); return; }
        const ctx = makeCtx_(rpt, map, sj, cfg, opts.note);
        ctx.subtopic = (opts.subtopics && str_(opts.subtopics[q.RPTID])) || '';
        if (ctx.missing.length) { updateObject_('Gen_Queue', q._row, { Status: 'Failed', Message: ctx.missing.join('; '), UpdatedAt: now_() }); logs.push(logRow_(jobId, ctx.rptId, '', cfg, 'REJECTED', 0, 0, ctx.missing.join('; '))); return; }
        const ex = cfg.useStyleExample === 'Y' ? styleExample_(lessons, ctx.subject, ctx.form) : '';
        const pr = split ? buildSplitPrompt_(ctx, cfg, ex, split) : buildPrompt_(ctx, cfg, ex, '');
        const rcfg = split ? splitCfg_(cfg, split.parts.length) : cfg;
        items.push({ q: q, rpt: rpt, ctx: ctx, rcfg: rcfg, pr: pr }); reqs.push(aiRequest_(rcfg, pr.system, pr.user));
      });
      if (reqs.length) {
        bumpUsage_(reqs.length);
        let resps; try { resps = UrlFetchApp.fetchAll(reqs); } catch (e) { resps = null; }
        let fatal = '';
        items.forEach(function (it, i) {
          const q = it.q, ctx = it.ctx, attempts = (parseInt(q.Attempts, 10) || 0) + 1;
          const fail = function (msg, hard) {
            const dead = hard || attempts > maxRetries;
            updateObject_('Gen_Queue', q._row, { Status: dead ? 'Failed' : 'Pending', Attempts: attempts, Message: msg, UpdatedAt: now_() });
            logs.push(logRow_(jobId, ctx.rptId, '', cfg, dead ? 'FAILED' : 'RETRY', 0, 0, msg));
          };
          if (!resps) { fail('Network error calling AI provider'); return; }
          const r = aiParse_(cfg, aiRescue_(it.rcfg, it.pr.system, it.pr.user, resps[i]));
          if (!r.ok) { if (r.http === 401 || r.http === 403 || r.http === 404) fatal = r.error; fail(r.error, r.http === 401 || r.http === 403); return; }
          if (split) {
            const arr = [], vs = [];
            try {
              const j = extractJson_(r.text), got = j.lessons || j.parts;
              if (!Array.isArray(got)) throw new Error('"lessons" array missing');
              if (got.length !== split.parts.length) throw new Error('expected ' + split.parts.length + ' lessons but got ' + got.length);
              got.forEach(function (a, k) {
                const vv = validateAi_(a || {});
                if (!vv.ok) throw new Error('lesson ' + (k + 1) + ' - ' + vv.errors.join(', '));
                vs.push(vv); arr.push(a);
              });
            } catch (e) { fail('Bad split output: ' + e.message); return; }
            const n = split.parts.length, word = ctx.language === 'BM' ? 'Bahagian' : 'Part';
            const wk = /^\d+$/.test(str_(ctx.week)) ? Number(ctx.week) : str_(ctx.week);
            const prior = idList_(it.rpt.LessonID), ids = [], warns = [];
            vs.forEach(function (v, k) {
              const cc = compose_(v, ctx, cfg, nl), rs2 = ctx.resolved;
              const reuse = (opts.overwrite && prior[k] && used[prior[k]]) ? prior[k] : '';
              const id = reuse || allocateId_(ctx.form, used);
              const topic = n > 1 ? ctx.topic + ' (' + word + ' ' + (k + 1) + '/' + n + ')' : ctx.topic;
              const rowVals = [id, wk, ctx.subject, topic, rs2.SK, rs2.SP, rs2.SK2, rs2.SP2, cc.objective, cc.success, cc.activities, reflection, ctx.language];
              if (reuse) {
                snapshot_(reuse, 'Regenerated in ' + jobId, 'system');
                const patch = {}; LESSON_HEADERS.forEach(function (h, m2) { if (m2 > 0 && h !== 'Reflection') patch[h] = rowVals[m2]; }); updateLesson_(reuse, patch);
              } else newRows.push(rowVals);
              metaOps.push({ id: id, patch: { Form: ctx.form, Subject: ctx.subject, Year: ctx.year, Week: ctx.week, Month: ctx.month, RPTID: ctx.rptId, Status: 'Draft', CurrIDs: ctx.currIds.join(','), Model: cfg.provider + '/' + cfg.model, CreatedBy: jobRow.CreatedBy,
                Part: n > 1 ? k + 1 : '', Parts: n > 1 ? n : '', DurationMin: split.parts[k].min, Focus: str_(arr[k].focus) } });
              ids.push(id); v.warnings.forEach(function (w) { warns.push('L' + (k + 1) + ': ' + w); });
            });
            const keep = prior.slice(n).filter(function (x) { return used[x]; });
            rptOps.push({ row: it.rpt._row, ids: ids.concat(keep).join(',') });
            updateObject_('Gen_Queue', q._row, { Status: 'Done', LessonID: ids.join(','), Attempts: attempts, Message: warns.join('; '), UpdatedAt: now_() });
            logs.push(logRow_(jobId, ctx.rptId, ids.join(','), cfg, 'OK', r.tin, r.tout, warns.join('; ')));
            return;
          }
          let v; try { v = validateAi_(extractJson_(r.text)); } catch (e) { fail('Bad JSON: ' + e.message); return; }
          if (!v.ok) { fail('Validation: ' + v.errors.join('; ')); return; }
          const c = compose_(v, ctx, cfg, nl);
          const rs = ctx.resolved;
          const prior1 = idList_(it.rpt.LessonID);
          const existingId = (opts.overwrite && prior1[0] && used[prior1[0]]) ? prior1[0] : '';
          const id = existingId || allocateId_(ctx.form, used);
          const week = /^\d+$/.test(str_(ctx.week)) ? Number(ctx.week) : str_(ctx.week);
          const rowVals = [id, week, ctx.subject, ctx.topic, rs.SK, rs.SP, rs.SK2, rs.SP2, c.objective, c.success, c.activities, reflection, ctx.language];
          if (existingId) {
            snapshot_(existingId, 'Regenerated in ' + jobId, 'system');
            const patch = {}; LESSON_HEADERS.forEach(function (h, k) { if (k > 0 && h !== 'Reflection') patch[h] = rowVals[k]; }); updateLesson_(existingId, patch);
          } else newRows.push(rowVals);
          metaOps.push({ id: id, patch: { Form: ctx.form, Subject: ctx.subject, Year: ctx.year, Week: ctx.week, Month: ctx.month, RPTID: ctx.rptId, Status: 'Draft', CurrIDs: ctx.currIds.join(','), Model: cfg.provider + '/' + cfg.model, CreatedBy: jobRow.CreatedBy, Part: '', Parts: '', DurationMin: ctx.duration, Focus: '' } });
          rptOps.push({ row: it.rpt._row, ids: [id].concat(prior1.slice(1).filter(function (x) { return used[x]; })).join(',') });
          updateObject_('Gen_Queue', q._row, { Status: 'Done', LessonID: id, Attempts: attempts, Message: v.warnings.join('; '), UpdatedAt: now_() });
          logs.push(logRow_(jobId, ctx.rptId, id, cfg, 'OK', r.tin, r.tout, v.warnings.join('; ')));
        });
        appendLessons_(newRows);
        metaOps.forEach(function (m) { upsertMeta_(m.id, m.patch); });
        rptOps.forEach(function (o) { updateObject_('RPT', o.row, { LessonID: o.ids }); });
        log_(logs);
        if (fatal) { updateObject_('Jobs', jobRow._row, { Status: 'Paused' }); break; }
      } else log_(logs);
    }
  } finally { cache.remove('JOB_BUSY'); }
  return jobProgress_(jobId);
}

function logRow_(jobId, rptId, lessonId, cfg, status, tin, tout, msg) {
  return { Timestamp: now_(), User: 'job', JobID: jobId, RPTID: rptId, LessonID: lessonId, Provider: cfg.provider, Model: cfg.model, Status: status, TokensIn: tin, TokensOut: tout, Message: msg };
}
function log_(rows) { if (rows && rows.length) appendObjects_('Generation_Log', rows); }

/* ============================== REGENERATE SELECTED FIELDS ============================== */

function regenerateFields(id, fields, note) {
  const u = me_(); const cfg = getConfig_();
  const les = getLesson(id);
  const mmap = metaMap_(), meta = mmap[id] || {};
  const form = String(id).charAt(1), map = currMap_(), sj = subjectsCfg_();
  const rptRow = {
    RPTID: meta.RPTID || id, Year: meta.Year || '', Form: form, Subject: les.Subject, Week: les.Week, Month: meta.Month || '', Topic: les.Topic,
    SK: les.SK, SP: les.SP, SK2: les.SK2, SP2: les.SP2, Language: les.Language, DurationMin: meta.DurationMin || ''
  };
  const ctx = makeCtx_(rptRow, map, sj, cfg, note);
  if (parseInt(meta.Parts, 10) > 1) {
    const others = Object.keys(mmap).map(function (k) { return mmap[k]; })
      .filter(function (m) { return meta.RPTID && m.RPTID === meta.RPTID && m.LessonID !== id && str_(m.Part) !== '' && m.Status !== 'Deleted'; })
      .sort(function (a, b) { return (parseInt(a.Part, 10) || 0) - (parseInt(b.Part, 10) || 0); })
      .map(function (m) { return 'Part ' + m.Part + (m.Focus ? ': ' + m.Focus : ''); });
    ctx.part = { part: meta.Part, parts: meta.Parts, focus: meta.Focus || '', others: others };
  }
  if (!ctx.standards.length) throw new Error('Standards on this lesson are not in the approved Curriculum, so AI regeneration is blocked.');
  ctx.standards = ['SK', 'SP', 'SK2', 'SP2'].filter(function (k) { return str_(les[k]); }).map(function (k) { return { label: k, text: les[k] }; });
  let lock = '';
  if (fields.indexOf('Objective') < 0) lock += 'Objective: ' + les.Objective + '\n';
  if (fields.indexOf('SuccessCriteria') < 0) lock += 'SuccessCriteria: ' + les.SuccessCriteria + '\n';
  if (fields.indexOf('Activities') < 0) lock += 'Activities: ' + String(les.Activities).slice(0, 1500) + '\n';
  const pr = buildPrompt_(ctx, cfg, '', lock);
  bumpUsage_(1);
  const r = aiParse_(cfg, aiFetch_(cfg, pr.system, pr.user));
  if (!r.ok) throw new Error(r.error);
  const v = validateAi_(extractJson_(r.text));
  if (!v.ok) throw new Error('AI output failed validation: ' + v.errors.join('; '));
  const c = compose_(v, ctx, cfg, nlStyle_()); const patch = {};
  if (fields.indexOf('Objective') >= 0) patch.Objective = c.objective;
  if (fields.indexOf('SuccessCriteria') >= 0) patch.SuccessCriteria = c.success;
  if (fields.indexOf('Activities') >= 0) patch.Activities = c.activities;
  snapshot_(id, 'AI regenerated: ' + fields.join(', '), u.email);
  updateLesson_(id, patch);
  upsertMeta_(id, { Status: 'Draft', Model: cfg.provider + '/' + cfg.model, CreatedBy: meta.CreatedBy || u.email, Form: form, Subject: les.Subject });
  log_([logRow_('', rptRow.RPTID, id, cfg, 'OK', r.tin, r.tout, 'Regenerated ' + fields.join(', '))]);
  return getLesson(id);
}

/* ============================== DOCUMENT IMPORTER ============================== */

function driveFolder_() {
  const p = PropertiesService.getScriptProperties();
  let id = p.getProperty('FOLDER_ID'), f = null;
  if (id) { try { f = DriveApp.getFolderById(id); } catch (e) { f = null; } }
  if (!f) { f = DriveApp.createFolder('Malaysia AI e-RPH'); p.setProperty('FOLDER_ID', f.getId()); }
  return f;
}

/** meta: {type:'DSKP'|'RPT', form, subject, year, language}. Max ~30 MB via google.script.run, usually far less. */
function uploadDocument(name, mime, b64, meta) {
  const u = me_(); if (meta.type === 'DSKP') requireAdmin_();
  const folder = driveFolder_();
  const blob = Utilities.newBlob(Utilities.base64Decode(b64), mime, name);
  const file = folder.createFile(blob);
  let text = '';
  const isSheet = /sheet|excel|csv/.test(mime) || /\.(xlsx|xls|csv)$/i.test(name);
  try {
    if (typeof Drive === 'undefined') throw new Error('Enable the Drive API advanced service (Services > Drive API v3).');
    const target = isSheet ? 'application/vnd.google-apps.spreadsheet' : 'application/vnd.google-apps.document';
    const conv = Drive.Files.create({ name: 'TEXT - ' + name, mimeType: target, parents: [folder.getId()] }, blob, { ocrLanguage: meta.language === 'BM' ? 'ms' : 'en' });
    if (isSheet) {
      const s = SpreadsheetApp.openById(conv.id);
      s.getSheets().forEach(function (sh) { text += '## ' + sh.getName() + '\n' + sh.getDataRange().getDisplayValues().map(function (r) { return r.join(' | '); }).join('\n') + '\n'; });
    } else text = DocumentApp.openById(conv.id).getBody().getText();
    var textId = conv.id;
  } catch (e) { throw new Error('Could not read the document: ' + (e.message || e)); }
  if (text.replace(/\s/g, '').length < 50) throw new Error('No readable text found (scanned image with poor quality?).');
  const chunks = chunkText_(text);
  const docId = 'DOC-' + Date.now();
  appendObjects_('Document_Register', [{ DocID: docId, Name: name, Type: meta.type, Form: meta.form, Subject: subj_(meta.subject), Year: meta.year, FileId: file.getId(), TextDocId: textId, Chunks: chunks.length, Rows: 0, Status: 'Uploaded', UploadedBy: u.email, UploadedAt: now_() }]);
  CacheService.getScriptCache().put(docId, '1', 21600);
  return { docId: docId, chunks: chunks.length, chars: text.length };
}
/**
 * Small chunks => short replies that never hit the output limit.
 * Each chunk starts with the tail of the previous one (OVERLAP) so a table row that straddles
 * a boundary is still seen whole; duplicates are removed later by week+topic.
 */
const CHUNK_MAX = 4000, CHUNK_OVERLAP = 500;
function chunkText_(text) {
  const lines = [];
  String(text).split(/\n+/).forEach(function (p) {
    while (p.length > CHUNK_MAX) { lines.push(p.slice(0, CHUNK_MAX)); p = p.slice(CHUNK_MAX); }
    if (p) lines.push(p);
  });
  const out = []; let cur = '';
  lines.forEach(function (p) {
    if ((cur + '\n' + p).length > CHUNK_MAX && cur) {
      out.push(cur);
      let tail = cur.slice(-CHUNK_OVERLAP); const nl = tail.indexOf('\n'); if (nl >= 0) tail = tail.slice(nl + 1);
      cur = tail + '\n' + p;
    } else cur += (cur ? '\n' : '') + p;
  });
  if (cur) out.push(cur);
  return out;
}
/** Ask the AI for {"items":[...]}; if the reply is cut off or unreadable, split the text in half and retry each half. */
function aiItems_(cfg, sys, task, chunk, depth) {
  const tcfg = withTokens_(cfg, 12000);
  bumpUsage_(1);
  let err = '';
  try {
    const r = aiParse_(cfg, aiFetch_(tcfg, sys, task + '\n\nSOURCE TEXT:\n' + chunk));
    if (!r.ok) {
      if (r.http === 401 || r.http === 403 || r.http === 404) throw new Error(r.error); // key/model problem: do not retry
      err = r.error;
    } else if (!r.truncated) {
      return extractJson_(r.text, true).items || [];
    } else err = 'reply cut off (' + r.finish + ')';
  } catch (e) {
    if (/HTTP (401|403|404)/.test(String(e.message))) throw e;
    err = String(e.message || e);
  }
  if (depth >= 3 || chunk.length < 800) throw new Error(err);
  const mid = chunk.indexOf('\n', Math.floor(chunk.length / 2));
  if (mid < 0) throw new Error(err);
  const left = aiItems_(cfg, sys, task, chunk.slice(0, mid), depth + 1);
  const right = aiItems_(cfg, sys, task, chunk.slice(mid + 1), depth + 1);
  return left.concat(right);
}
function docText_(reg) {
  const id = reg.TextDocId; let text = '';
  try { text = DocumentApp.openById(id).getBody().getText(); } catch (e) {
    const s = SpreadsheetApp.openById(id);
    s.getSheets().forEach(function (sh) { text += '## ' + sh.getName() + '\n' + sh.getDataRange().getDisplayValues().map(function (r) { return r.join(' | '); }).join('\n') + '\n'; });
  }
  return text;
}
function extractChunk(docId, idx) {
  me_();
  const cfg = getConfig_();
  const reg = readTable_('Document_Register').rows.filter(function (r) { return r.DocID === docId; })[0];
  if (!reg) throw new Error('Document not registered');
  const full = docText_(reg), chunks = chunkText_(full);
  if (idx >= chunks.length) { updateObject_('Document_Register', reg._row, { Status: 'Extracted' }); return { done: true, added: 0, next: idx }; }
  const chunk = chunks[idx], isDskp = reg.Type === 'DSKP';
  const sys = 'You extract structured data from Malaysian KSSM curriculum documents. Copy text VERBATIM from the source. Never invent or "fix" codes or wording. Return ONE JSON object only.';
  const task = isDskp
    ? 'This is DSKP text for ' + reg.Subject + ' Form ' + reg.Form + '. List every Standard Kandungan / Content Standard (type "SK", code like 2.1) and every Standard Pembelajaran / Learning Standard (type "SP", code like 2.1.1) that appears in the text below. Return {"items":[{"type":"SK|SP","code":"2.1.1","text":"<code> <verbatim wording>"}]}. The "text" must start with the code followed by the exact wording. If none, return {"items":[]}.'
    : 'This is a school RPT (annual teaching plan) for ' + reg.Subject + ' Form ' + reg.Form + ' year ' + reg.Year + '. Extract one item per teaching week/lesson row. Return {"items":[{"week":"5","month":"","topic":"...","sk":"2.1","sp":"2.1.1","sk2":"","sp2":"","skText":"","spText":"","sk2Text":"","sp2Text":""}]}. "sk","sp","sk2","sp2" hold the standard CODES only: digits and dots, e.g. "2.1.1", never the skill name (write "2.1.1", not "Speaking 2.1.1"). Many RPTs print only learning-standard codes (three numbers, e.g. 2.1.1): put the first in "sp" and a second one in "sp2", and leave "sk"/"sk2" empty unless a content-standard code (two numbers, e.g. 2.1) is actually printed."skText","spText","sk2Text","sp2Text" hold the wording of that standard copied VERBATIM from the source text when the wording is printed there, otherwise "". Topic must be copied as written. Use "" for anything absent. Do not extract holidays or exam weeks unless they carry a topic.';
  const items = aiItems_(cfg, sys, task, chunk, 0);
  const normChunk = norm_(full);
  let added = 0, stdAdded = 0;
  if (isDskp) {
    const have = {}; readTable_('Curriculum').rows.forEach(function (c) { have[[c.Form, subj_(c.Subject), c.Type, c.Code].join('|')] = c; });
    const counters = {}; const out = [];
    items.forEach(function (it) {
      const code = codeOf_(it.code || it.text); const type = it.type === 'SK' || it.type === 'SP' ? it.type : (code.split('.').length >= 3 ? 'SP' : 'SK');
      const k = [reg.Form, subj_(reg.Subject), type, code].join('|'); if (!code) return;
      const verified = normChunk.indexOf(norm_(str_(it.text)).slice(0, 60)) >= 0 && normChunk.indexOf(code) >= 0 ? 'Y' : 'N';
      const ex = have[k];
      if (ex) {
        // official DSKP wording replaces wording that was only copied from an RPT
        if (ex._row && /^RPT wording/.test(str_(ex.SourceDoc)) && verified === 'Y') updateObject_('Curriculum', ex._row, { Text: str_(it.text), SourceDoc: reg.Name, Verified: 'Y' });
        return;
      }
      have[k] = 1;
      const ck = type; counters[ck] = (counters[ck] || 0) + 1;
      out.push({ CurrID: 'CURR-F' + reg.Form + '-' + subjCode_(reg.Subject) + '-' + type + '-' + pad_(countExisting_(String(reg.Form), subj_(reg.Subject), type) + counters[ck], 3), Form: reg.Form, Subject: subj_(reg.Subject), Type: type, Code: code, Text: str_(it.text), ParentSK: type === 'SP' ? code.split('.').slice(0, 2).join('.') : '', SourceDoc: reg.Name, Status: 'Pending', Verified: verified });
    });
    appendObjects_('Curriculum', out); added = out.length;
  } else {
    // 1) standards printed in the RPT: add the ones Curriculum does not have yet
    const sc = subjCode_(reg.Subject), allCur = {};
    readTable_('Curriculum').rows.forEach(function (c) { allCur[[c.Form, subj_(c.Subject), c.Type, c.Code].join('|')] = 1; });
    const cnt = { SK: countExisting_(String(reg.Form), subj_(reg.Subject), 'SK'), SP: countExisting_(String(reg.Form), subj_(reg.Subject), 'SP') };
    const newStd = [];
    items.forEach(function (it) {
      [['sk', 'SK'], ['sp', 'SP'], ['sk2', 'SK'], ['sp2', 'SP']].forEach(function (s) {
        const code = codeOf_(it[s[0]]), wording = str_(it[s[0] + 'Text']);
        if (!code || !wording) return;
        const k = [reg.Form, subj_(reg.Subject), s[1], code].join('|');
        if (allCur[k]) return; allCur[k] = 1;
        const ok = normChunk.indexOf(norm_(wording).slice(0, 50)) >= 0;
        cnt[s[1]]++;
        newStd.push({ CurrID: 'CURR-F' + reg.Form + '-' + sc + '-' + s[1] + '-' + pad_(cnt[s[1]], 3), Form: reg.Form, Subject: subj_(reg.Subject), Type: s[1], Code: code,
          Text: codeOf_(wording) === code ? wording : code + ' ' + wording, ParentSK: s[1] === 'SP' ? code.split('.').slice(0, 2).join('.') : '',
          SourceDoc: 'RPT wording: ' + reg.Name, Status: ok ? 'Approved' : 'Pending', Verified: ok ? 'Y' : 'N' });
      });
    });
    appendObjects_('Curriculum', newStd); stdAdded = newStd.length;
    // 2) the RPT rows themselves (ready to use; duplicates of an earlier upload are skipped)
    const map = currMap_(), t = readTable_('RPT'), seen = {}, ids = {};
    let n = 0;
    t.rows.forEach(function (x) {
      ids[x.RPTID] = 1;
      if (String(x.Year) === String(reg.Year) && String(x.Form) === String(reg.Form) && subj_(x.Subject) === subj_(reg.Subject)) { seen[norm_(x.Week) + '|' + norm_(x.Topic)] = 1; n++; }
    });
    const out = [];
    items.forEach(function (it) {
      if (!str_(it.topic)) return;
      const k = norm_(it.week) + '|' + norm_(it.topic); if (seen[k]) return; seen[k] = 1;
      let id; do { n++; id = 'RPT-' + reg.Year + '-F' + reg.Form + '-' + sc + '-' + pad_(n, 3); } while (ids[id]); ids[id] = 1;
      const o = { RPTID: id, Year: reg.Year, Form: reg.Form, Subject: subj_(reg.Subject), Class: '', Week: str_(it.week), Month: str_(it.month), LessonNo: '', Topic: str_(it.topic), SK: codeOf_(it.sk), SP: codeOf_(it.sp), SK2: codeOf_(it.sk2), SP2: codeOf_(it.sp2), DurationMin: '', Language: '', Status: 'Approved', SourceDoc: reg.Name, LessonID: '' };
      fillSk_(o); o.Verified = rptVerified_(o, map); out.push(o);
    });
    appendObjects_('RPT', out); added = out.length;
  }
  const last = idx + 1 >= chunks.length;
  updateObject_('Document_Register', reg._row, { Rows: (parseInt(reg.Rows, 10) || 0) + added, Status: last ? 'Extracted' : 'Extracting' });
  return { done: last, added: added, std: stdAdded, next: idx + 1, total: chunks.length };
}
function listDocuments() { me_(); return readTable_('Document_Register').rows.slice(-20).reverse().map(function (r) { delete r._row; return r; }); }

/* ============================== GENERATOR PICKER (catalog + manual topic) ============================== */

function withTokens_(cfg, n) {
  const c = {}; Object.keys(cfg).forEach(function (k) { c[k] = cfg[k]; });
  c.maxTokens = String(Math.max(parseInt(cfg.maxTokens, 10) || 4096, n));
  return c;
}
function codeKey_(c) { return String(c).split('.').map(function (x) { return pad_(parseInt(x, 10) || 0, 3); }).join('.'); }

/** Everything the Generator needs to let the teacher pick topics: approved RPT rows + readiness + existing lessons. */
function genCatalog(f) {
  me_(); f = f || {};
  const map = currMap_(), have = {};
  readLessons_().forEach(function (r) { have[r.LessonID] = 1; });
  const all = readTable_('RPT').rows.filter(function (r) {
    if (f.year && String(r.Year) !== String(f.year)) return false;
    if (f.form && String(r.Form) !== String(f.form)) return false;
    if (f.subject && subj_(r.Subject) !== subj_(f.subject)) return false;
    return true;
  });
  const pending = all.filter(function (r) { return r.Status !== 'Approved'; }).length;
  const rows = all.filter(function (r) { return r.Status === 'Approved'; }).map(function (r0, i) {
    const r = fillSk_(Object.assign({}, r0));
    const miss = [];
    [['SK', 'SK'], ['SP', 'SP'], ['SK2', 'SK'], ['SP2', 'SP']].forEach(function (s) {
      const v = str_(r[s[0]]);
      if (!v) { if (s[0] === 'SK' || s[0] === 'SP') miss.push(s[0] + ' is empty'); return; }
      if (!resolveStd_(map, r.Form, r.Subject, s[1], v)) miss.push(s[0] + ' ' + codeOf_(v) + ' is not approved in Curriculum');
    });
    return { RPTID: r.RPTID, Week: str_(r.Week), Month: str_(r.Month), Topic: r.Topic, SK: codeOf_(r.SK), SP: codeOf_(r.SP), SK2: codeOf_(r.SK2), SP2: codeOf_(r.SP2),
      existing: idList_(r.LessonID).filter(function (x) { return have[x]; }), missing: miss, _i: i };
  });
  rows.sort(function (a, b) {
    const x = parseFloat(a.Week), y = parseFloat(b.Week);
    if (isNaN(x) && isNaN(y)) return a._i - b._i; if (isNaN(x)) return 1; if (isNaN(y)) return -1;
    return (x - y) || (a._i - b._i);
  });
  rows.forEach(function (r) { delete r._i; });
  return { rows: rows, pending: pending };
}

/** Approved SK/SP for one form + subject (for the manual topic picker). */
function listStandards(form, subject) {
  me_();
  return readTable_('Curriculum').rows.filter(function (r) {
    return r.Status === 'Approved' && String(r.Form) === String(form) && subj_(r.Subject) === subj_(subject);
  }).map(function (r) { return { Type: r.Type, Code: String(r.Code), Text: r.Text, ParentSK: String(r.ParentSK || '') }; })
    .sort(function (a, b) { return codeKey_(a.Code) < codeKey_(b.Code) ? -1 : 1; });
}

/* ============================== AUTO-FILL MISSING SK / SP ============================== */

/**
 * Fill RPT rows that have no SP with approved Curriculum standards, least-used first.
 *  - occurrence = how many RPT rows of this form+subject(+year) already use that SP (as SP or SP2)
 *  - the SP with the lowest count is taken; ties are broken at random
 *  - if the row already has an SK, only SPs under that SK are considered
 *  - SK / SK2 are then derived from the SP codes. Rows that already have an SP are never changed.
 */
function autoFillRptStandards(f) {
  me_(); f = f || {};
  const cur = readTable_('Curriculum').rows, map = currMap_(), t = readTable_('RPT');
  // group the RPT rows by Form + Subject (limited by whichever filters were given; none = everything)
  const groups = {};
  t.rows.forEach(function (r) {
    if (f.year && String(r.Year) !== String(f.year)) return;
    if (f.form && String(r.Form).trim() !== String(f.form).trim()) return;
    if (f.subject && subj_(r.Subject) !== subj_(f.subject)) return;
    const k = String(r.Form).trim() + '|' + subj_(r.Subject);
    (groups[k] = groups[k] || []).push(r);
  });
  const keys = Object.keys(groups);
  if (!keys.length) throw new Error('No RPT rows match the current filters.');
  const out = { filled: 0, filled2: 0, skFixed: 0, noPool: 0, changes: [], noStandards: [] };
  keys.forEach(function (k) {
    const form = k.split('|')[0], subject = k.split('|')[1], rows = groups[k], sps = [], count = {};
    cur.forEach(function (r) {
      if (r.Status === 'Approved' && r.Type === 'SP' && String(r.Form).trim() === form && subj_(r.Subject) === subject) sps.push(String(r.Code));
    });
    if (!sps.length) { out.noStandards.push('Form ' + form + ' ' + subject); return; }
    sps.forEach(function (c) { count[c] = 0; });
    rows.forEach(function (r) { [r.SP, r.SP2].forEach(function (v) { const c = codeOf_(v); if (c && count[c] !== undefined) count[c]++; }); });
    rows.sort(function (a, b) { const x = parseFloat(a.Week), y = parseFloat(b.Week); return (isNaN(x) ? 1e9 : x) - (isNaN(y) ? 1e9 : y) || a._row - b._row; });
    rows.forEach(function (r) {
      const o = Object.assign({}, r); let assigned = false;
      if (!codeOf_(o.SP)) {
        const sk = codeOf_(o.SK);
        let pool = sk ? sps.filter(function (c) { return c.indexOf(sk + '.') === 0; }) : sps;
        if (!pool.length) pool = sps;
        let low = Infinity; pool.forEach(function (c) { if (count[c] < low) low = count[c]; });
        const best = pool.filter(function (c) { return count[c] === low; });
        if (!best.length) { out.noPool++; return; }
        o.SP = best[Math.floor(Math.random() * best.length)]; count[o.SP]++; assigned = true; out.filled++;
      }

      let assigned2 = false;
      if (!codeOf_(o.SP2) && codeOf_(o.SP)) {
        const sp1 = codeOf_(o.SP), sk1 = sp1.split('.').slice(0, 2).join('.');
        const others = sps.filter(function (c) { return c !== sp1; });
        let pool2 = others.filter(function (c) { return c.split('.').slice(0, 2).join('.') !== sk1; });
        if (!pool2.length) pool2 = others;
        if (pool2.length) {
          let low2 = Infinity; pool2.forEach(function (c) { if (count[c] < low2) low2 = count[c]; });
          const best2 = pool2.filter(function (c) { return count[c] === low2; });
          o.SP2 = best2[Math.floor(Math.random() * best2.length)]; count[o.SP2]++; assigned2 = true; out.filled2++;
        }
      }
      
      fillSk_(o);
      const skChanged = str_(o.SK) !== str_(r.SK) || str_(o.SK2) !== str_(r.SK2);
      if (!assigned && !assigned2 && !skChanged) return;
      if (skChanged) out.skFixed++;
      const patch = { SK: o.SK, SP: o.SP, SK2: o.SK2, SP2: o.SP2, Verified: rptVerified_(o, map) };
      if ((assigned || assigned2) && str_(r.SourceDoc).indexOf('SP auto-filled') < 0) patch.SourceDoc = str_(r.SourceDoc) + (str_(r.SourceDoc) ? ' | ' : '') + 'SP auto-filled';
      updateObject_('RPT', r._row, patch);
      if ((assigned || assigned2) && out.changes.length < 200) out.changes.push({ Week: str_(r.Week), Topic: r.Topic, SK: o.SK + (o.SK2 ? ' + ' + o.SK2 : ''), SP: o.SP + (o.SP2 ? ' + ' + o.SP2 : ''), Class: 'F' + form + ' ' + subject });
    });
  });
  if (out.noStandards.length === keys.length) throw new Error('No approved SP in Curriculum for ' + out.noStandards.join(', ') + '. Approve the standards in Curriculum first.');
  return out;
}

/* ============================== TOPIC LIST (sheet "Topic") ============================== */

/** Sub-topic suggestions: sheet Topic with columns Topic (exactly as in AppSheet), Form, Subject, SubTopic. Not a topic source. */
function topicSheet_() {
  const s = ss_(); let sh = s.getSheetByName('Topic');
  if (!sh) {
    sh = s.insertSheet('Topic');
    sh.getRange(1, 1, 1, 4).setValues([['Topic', 'Form', 'Subject', 'SubTopic']]).setFontWeight('bold').setBackground('#e8eefc');
    sh.getRange(1, 6).setValue('Sub-topic suggestions: put the AppSheet topic in column A and a sub-topic in column D. Topics themselves come from the Inspect button.');
    sh.setFrozenRows(1); sh.setColumnWidth(1, 320);
  }
  return sh;
}
/** Topics come from the AppSheet dropdown "Tema/Bidang/Tajuk", as read by the Inspect button (sheet AppSheet_Options).
 *  When the admin changes the topics in AppSheet, press Re-inspect and this list follows. The Topic sheet is no longer a topic source. */
function listTopics(form, subject) {
  me_();
  const sh = ss_().getSheetByName('AppSheet_Options');
  if (!sh || sh.getLastRow() < 2) return [];
  const seen = {}, out = [];
  sh.getRange(2, 1, sh.getLastRow() - 1, 5).getValues().forEach(function (r) {
    if (norm_(r[0]) !== 'tema/bidang/tajuk') return;
    const f = String(r[1]).trim(), s = str_(r[2]), topic = str_(r[4]);
    if (!topic || /^\[.*\]$/.test(topic) || seen[norm_(topic)]) return;
    if (f !== '*' && f !== '' && f !== String(form)) return;
    if (s !== '*' && s !== '' && subj_(s) !== subj_(subject)) return;
    seen[norm_(topic)] = 1; out.push(topic);
  });
  return out;
}

/** Teacher typed a topic and chose SK/SP: store it as an RPT row so the normal pipeline can use it. */
function listSubtopics(form, subject, topic) {
  me_();
  const sh = topicSheet_(), last = sh.getLastRow();
  if (last < 2 || !str_(topic)) return [];
  const lastCol = Math.max(3, sh.getLastColumn());
  const head = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return str_(h).toLowerCase().replace(/[^a-z]/g, ''); });
  const ti = Math.max(0, head.indexOf('topic')), fi = head.indexOf('form'), si = head.indexOf('subject');
  const bi = head.indexOf('subtopic');
  if (bi < 0) return [];
  const seen = {}, out = [];
  sh.getRange(2, 1, last - 1, lastCol).getValues().forEach(function (r) {
    if (norm_(str_(r[ti])) !== norm_(topic)) return;
    if (fi >= 0 && str_(r[fi]) !== '' && String(r[fi]).trim() !== String(form)) return;
    if (si >= 0 && str_(r[si]) !== '' && subj_(r[si]) !== subj_(subject)) return;
    const s = str_(r[bi]); if (!s || seen[norm_(s)]) return;
    seen[norm_(s)] = 1; out.push(s);
  });
  return out;
}
function createManualRpt_(p) {
  const m = p.manual || {};
  if (!str_(m.topic)) throw new Error('Choose a topic from your Topic list.');
  if (!listTopics(p.form, p.subject).some(function (t) { return norm_(t) === norm_(m.topic); })) throw new Error('The topic must be one of the AppSheet topics. Press Re-inspect on the AppSheet page to refresh the list.');
  const o = { Year: str_(p.year), Form: String(p.form), Subject: subj_(p.subject), Class: '', Week: str_(m.week), Month: '', LessonNo: '', Topic: str_(m.topic),
    SK: codeOf_(m.sk), SP: codeOf_(m.sp), SK2: codeOf_(m.sk2), SP2: codeOf_(m.sp2), DurationMin: '', Language: '', Status: 'Approved', SourceDoc: 'Generator (manual)', LessonID: '' };
  fillSk_(o);
  if (!o.SP) throw new Error('Choose an SP (learning standard).');
  if (!o.SK) throw new Error('Choose an SK.');
  if (rptVerified_(o) !== 'Y') throw new Error('The chosen SK/SP are not approved in Curriculum for this form and subject.');
  return saveRow('RPT', o);
}

/* ============================== DASHBOARD ============================== */

function getDashboard() {
  const u = me_();
  const meta = metaMap_(), lessons = readLessons_();
  const byForm = {}, bySubject = {}, byStatus = { Legacy: 0, Draft: 0, Approved: 0 };
  let total = 0;
  lessons.forEach(function (r) {
    const m = meta[r.LessonID]; if (u.role !== 'admin' && !canSee_(m, u)) return;
    const f = 'Form ' + String(r.LessonID).charAt(1), s = m ? m.Status : 'Legacy';
    byForm[f] = (byForm[f] || 0) + 1; bySubject[r.Subject] = (bySubject[r.Subject] || 0) + 1; byStatus[s] = (byStatus[s] || 0) + 1; total++;
  });
  const rpt = readTable_('RPT').rows, cur = readTable_('Curriculum').rows;
  const logs = readTable_('Generation_Log').rows.slice(-12).reverse().map(function (r) { return { Timestamp: r.Timestamp, RPTID: r.RPTID, LessonID: r.LessonID, Status: r.Status, Message: r.Message, Model: r.Model }; });
  const week = {}; rpt.forEach(function (r) { if (r.Status === 'Approved') { const k = 'W' + r.Week; week[k] = week[k] || { total: 0, done: 0 }; week[k].total++; if (r.LessonID) week[k].done++; } });
  return {
    total: total, byForm: byForm, bySubject: bySubject, byStatus: byStatus, schema: checkSchema(),
    rpt: { total: rpt.length, approved: rpt.filter(function (r) { return r.Status === 'Approved'; }).length, pending: rpt.filter(function (r) { return r.Status === 'Pending'; }).length, generated: rpt.filter(function (r) { return r.LessonID; }).length, unverified: rpt.filter(function (r) { return r.Verified === 'N'; }).length },
    curriculum: { total: cur.length, approved: cur.filter(function (r) { return r.Status === 'Approved'; }).length, pending: cur.filter(function (r) { return r.Status === 'Pending'; }).length },
    usageToday: usageToday_(), dailyLimit: parseInt(getConfig_().dailyLimit, 10), logs: logs, weeks: week
  };
}

/* ============================== EXPORT ============================== */

function exportLessons(filter, format) {
  me_();
  const ids = listLessons(filter).map(function (r) { return r.LessonID; });
  if (!ids.length) throw new Error('No lessons match the current filter.');
  const all = {}; readLessons_().forEach(function (r) { all[r.LessonID] = r; });
  const stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd-HHmm');
  const folder = driveFolder_();
  if (format === 'xlsx') {
    const s = SpreadsheetApp.create('RPH export ' + stamp);
    const sh = s.getSheets()[0]; sh.setName('Lessons');
    const rows = [LESSON_HEADERS].concat(ids.map(function (id) { return LESSON_HEADERS.map(function (h) { return all[id][h]; }); }));
    sh.getRange(1, 1, rows.length, 13).setValues(rows).setVerticalAlignment('top');
    sh.getRange(1, 1, 1, 13).setFontWeight('bold');
    sh.getRange(2, 9, rows.length - 1, 4).setWrap(true); sh.setColumnWidths(9, 1, 260); sh.setColumnWidths(10, 1, 260); sh.setColumnWidths(11, 1, 420); sh.setColumnWidths(12, 1, 260);
    SpreadsheetApp.flush();
    DriveApp.getFileById(s.getId()).moveTo(folder);
    return { count: ids.length, url: s.getUrl(), downloadUrl: 'https://docs.google.com/spreadsheets/d/' + s.getId() + '/export?format=xlsx' };
  }
  const esc = function (t) { return String(t === undefined || t === null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r?\n/g, '<br>'); };
  let html = '<html><body style="font-family:Arial;font-size:10pt">';
  ids.forEach(function (id, i) {
    const r = all[id];
    html += '<div style="' + (i ? 'page-break-before:always' : '') + '"><h2 style="margin:0">Rancangan Pengajaran Harian</h2><p style="margin:2px 0 8px">' + esc(id) + ' &nbsp;|&nbsp; Week ' + esc(r.Week) + ' &nbsp;|&nbsp; ' + esc(r.Subject) + ' &nbsp;|&nbsp; ' + esc(r.Language) + '</p>' +
      '<table border="1" cellpadding="5" cellspacing="0" style="border-collapse:collapse;width:100%">';
    [['Topic', r.Topic], ['SK', r.SK], ['SP', r.SP], ['SK2', r.SK2], ['SP2', r.SP2], ['Objective', r.Objective], ['Success Criteria', r.SuccessCriteria], ['Activities', r.Activities], ['Reflection', r.Reflection]].forEach(function (p) {
      if (str_(p[1])) html += '<tr><td style="width:18%;background:#eef;font-weight:bold;vertical-align:top">' + p[0] + '</td><td>' + esc(p[1]) + '</td></tr>';
    });
    html += '</table></div>';
  });
  html += '</body></html>';
  const pdf = Utilities.newBlob(html, 'text/html', 'x.html').getAs('application/pdf').setName('RPH ' + stamp + '.pdf');
  const f = folder.createFile(pdf);
  return { count: ids.length, url: f.getUrl(), downloadUrl: 'https://drive.google.com/uc?export=download&id=' + f.getId() };
}

/* ============================== BACKUP ============================== */

function backupNow() {
  const id = ss_().getId();
  const f = DriveApp.getFileById(id).makeCopy('BACKUP ' + ss_().getName() + ' ' + now_(), driveFolder_());
  PropertiesService.getScriptProperties().setProperty('LAST_BACKUP', String(Date.now()));
  return f.getUrl();
}
function autoBackup_() {
  const last = parseInt(PropertiesService.getScriptProperties().getProperty('LAST_BACKUP') || '0', 10);
  if (Date.now() - last > 24 * 3600 * 1000) { try { backupNow(); } catch (e) { /* non-fatal */ } }
}
function checkSchemaApi() { me_(); return checkSchema(); }
function debugAi() {
  const key = PropertiesService.getScriptProperties().getProperty('AI_API_KEY');
  const cfg = getConfig_();
  let t = Date.now();
  const list = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=100',
    { headers: { 'x-goog-api-key': key }, muteHttpExceptions: true });
  Logger.log('ListModels HTTP %s in %s ms', list.getResponseCode(), Date.now() - t);
  try {
    Logger.log(JSON.parse(list.getContentText()).models
      .filter(function (m) { return (m.supportedGenerationMethods || []).indexOf('generateContent') >= 0; })
      .map(function (m) { return m.name; }).join('\n'));
  } catch (e) { Logger.log(list.getContentText().slice(0, 500)); }
  t = Date.now();
  const req = aiRequest_(cfg, 'Reply with JSON only.', 'Return {"ok": true}');
  const r = UrlFetchApp.fetch(req.url, req);
  Logger.log('Generate HTTP %s in %s ms: %s', r.getResponseCode(), Date.now() - t, r.getContentText().slice(0, 600));
}