/**
 * Planner.gs  -  Weekly Planner API for the e-RPH web app
 *
 * Lets teachers view / edit the `Timetable` and `Guide` sheets from the app, so nobody
 * has to open the spreadsheet. Add this as a NEW file next to Code.gs (same project).
 *
 * Sheet contracts (never changed by this file)
 *  - Timetable A:H  = SlotID, Date, Day, StartTime, EndTime, Form, ClassName, SelectedLessonID
 *    Columns K:P are your helper tables (FIRST/NEXT, PERIOD/START/END) and are NEVER touched.
 *    Columns Q:S (Status, ProcessedAt, Message) are written by the e-RPH bot. They are located
 *    by header name; this file only CLEARS them when a slot is changed or re-queued, so the bot
 *    treats the slot as new again.
 *  - Guide     A:H  = same layout as Timetable (last week's slots).
 *    Columns I:J are your formulas (next lesson ID = +3, next date = +7); they are kept/restored.
 *  - Timetable_History is created on demand: a copy of the old Timetable before every
 *    "Apply next week", so nothing is ever lost.
 *
 * DATE RULE: the date the app uses is the date the sheet DISPLAYS (column B).
 * It is never derived by converting the cell's Date instant, because the spreadsheet time zone
 * and the script time zone may differ. Dates are written as 'yyyy-MM-dd' text and Sheets
 * parses them itself in its own zone.
 *
 * Helpers end with "_" so they are private (not callable from the browser).
 */

const PL_COLS = ['SlotID', 'Date', 'Day', 'StartTime', 'EndTime', 'Form', 'ClassName', 'SelectedLessonID'];
const PL_STATUS = ['Status', 'ProcessedAt', 'Message'];
const PL_HISTORY = 'Timetable_History';
const PL_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const PL_DATE_FMT = 'mm/dd/yyyy';

/* ---------- date / time helpers ---------- */

function plTz_() { return ss_().getSpreadsheetTimeZone() || Session.getScriptTimeZone() || 'Asia/Kuala_Lumpur'; }
function plToday_() { return Utilities.formatDate(new Date(), plTz_(), 'yyyy-MM-dd'); }

function plUtc_(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s));
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  // reject 2026-02-31 style dates that silently roll over
  return (d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3]) ? d : null;
}
function plFmtUtc_(d) { return d.getUTCFullYear() + '-' + pad_(d.getUTCMonth() + 1, 2) + '-' + pad_(d.getUTCDate(), 2); }
function plAddDays_(s, n) { const d = plUtc_(s); if (!d) return ''; d.setUTCDate(d.getUTCDate() + n); return plFmtUtc_(d); }
function plDay_(s) { const d = plUtc_(s); return d ? PL_DAYS[d.getUTCDay()] : ''; }

/** Displayed text -> 'yyyy-MM-dd'. Handles the sheet's mm/dd/yyyy and yyyy-mm-dd. '' if not recognised. */
function plShown_(s) {
  s = str_(s);
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (m) { const o = m[1] + '-' + pad_(m[2], 2) + '-' + pad_(m[3], 2); return plUtc_(o) ? o : ''; }
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);          // US order, matches mm"/"dd"/"yyyy
  if (m) { const o = m[3] + '-' + pad_(m[1], 2) + '-' + pad_(m[2], 2); return plUtc_(o) ? o : ''; }
  return '';
}

/** Any cell value -> 'yyyy-MM-dd' or ''. Text dates are read as yyyy-mm-dd or dd/mm/yyyy (Malaysian order). */
function plDateStr_(v) {
  if (v instanceof Date) return isNaN(v.getTime()) ? '' : Utilities.formatDate(v, plTz_(), 'yyyy-MM-dd');
  const s = str_(v);
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) { const o = m[1] + '-' + pad_(m[2], 2) + '-' + pad_(m[3], 2); return plUtc_(o) ? o : ''; }
  m = /^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})$/.exec(s);
  if (m) { const o = m[3] + '-' + pad_(m[2], 2) + '-' + pad_(m[1], 2); return plUtc_(o) ? o : ''; }
  return '';
}
/** 'yyyy-MM-dd' text, written as-is: Sheets parses it in its own time zone, so it displays the same date. */
function plDate_(s) { return s || ''; }

/**
 * Any time value -> 'H:MM' in the sheet's own style (12-hour clock, no AM/PM: 1:20 = 13:20).
 * Returns '' for blank and null for something that is not a time.
 * Accepts 9:00, 9.00, 09:00, 13:20, 1:20pm.
 */
function plTime_(v) {
  if (v === '' || v === null || v === undefined) return '';
  let h, m;
  if (v instanceof Date) {
    h = parseInt(Utilities.formatDate(v, plTz_(), 'H'), 10); m = parseInt(Utilities.formatDate(v, plTz_(), 'm'), 10);
  } else if (typeof v === 'number') {
    const mins = Math.round((v % 1) * 1440); h = Math.floor(mins / 60); m = mins % 60;
  } else {
    const x = /^\s*(\d{1,2})\s*[:.hH]\s*(\d{2})\s*([ap])?\.?m?\.?\s*$/i.exec(String(v));
    if (!x) return null;
    h = +x[1]; m = +x[2];
    const ap = (x[3] || '').toLowerCase();
    if (ap === 'p' && h < 12) h += 12;
    if (ap === 'a' && h === 12) h = 0;
  }
  if (!(h >= 0 && h <= 23 && m >= 0 && m <= 59)) return null;
  return (h % 12 === 0 ? 12 : h % 12) + ':' + pad_(m, 2);
}
/** minutes since midnight; school hours before 7:00 are afternoon (1:20 = 13:20). NaN if not a time. */
function plMin_(t) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || ''));
  if (!m) return NaN;
  let h = +m[1]; if (h < 7) h += 12;
  return h * 60 + +m[2];
}
function plDurMin_(r) { const d = plMin_(r.EndTime) - plMin_(r.StartTime); return d > 0 ? d : 0; }

/** L1106 + 3 -> L1109, exactly like the Guide sheet formula. Returns '' if the number would leave that Form's range. */
function plBump_(id, n) {
  const m = /^([A-Za-z])(\d+)$/.exec(str_(id));
  if (!m) return str_(id);
  const w = Math.max(4, m[2].length);
  const out = m[1].toUpperCase() + pad_(parseInt(m[2], 10) + n, w);
  return (out.length === 1 + w && out.charAt(1) === m[2].charAt(0)) ? out : '';
}

/* ---------- sheet access ---------- */

function plWhich_(which) { if (which !== 'Timetable' && which !== 'Guide') throw new Error('Unknown sheet.'); return which; }

/** Finds the bot's Status / ProcessedAt / Message columns by header name (Timetable only). */
function plStatusCols_(sh) {
  const head = sh.getRange(1, 1, 1, sh.getMaxColumns()).getValues()[0].map(function (h) { return str_(h); });
  const o = {};
  for (let k = 0; k < PL_STATUS.length; k++) {
    const i = head.indexOf(PL_STATUS[k], 8);
    if (i < 0) return null;
    o[PL_STATUS[k]] = i + 1;
  }
  const cols = PL_STATUS.map(function (k) { return o[k]; });
  o.min = Math.min.apply(null, cols); o.max = Math.max.apply(null, cols);
  return o;
}

/** Reads A:H (and the bot status columns for Timetable). rows = clean objects; raw/stv = untouched cell values by sheet row. */
function plRead_(which) {
  plWhich_(which);
  const sh = sheet_(which);
  const n = Math.min(sh.getMaxRows() - 1, 1000);
  const t = { which: which, sh: sh, rows: [], raw: {}, stv: {}, st: null };
  if (n < 1) return t;
  const v = sh.getRange(2, 1, n, 8).getValues();
  const dsp = sh.getRange(2, 2, n, 1).getDisplayValues();   // the date exactly as the sheet shows it
  if (which === 'Timetable') t.st = plStatusCols_(sh);
  const sv = t.st ? sh.getRange(2, t.st.min, n, t.st.max - t.st.min + 1).getValues() : null;
  for (let i = 0; i < n; i++) {
    const r = v[i];
    if (r.every(function (c) { return str_(c) === ''; })) continue;
    const row = i + 2;
    const o = {
      _row: row, SlotID: str_(r[0]), Date: plShown_(dsp[i][0]) || plDateStr_(r[1]), Day: str_(r[2]),
      StartTime: plTime_(r[3]) || str_(r[3]), EndTime: plTime_(r[4]) || str_(r[4]),
      Form: str_(r[5]) === '' ? '' : (parseInt(r[5], 10) || str_(r[5])),
      ClassName: str_(r[6]), LessonID: str_(r[7]).toUpperCase()
    };
    o.Day = plDay_(o.Date) || o.Day;
    t.raw[row] = r;
    if (t.st) {
      const s = sv[i], b = t.st.min;
      o.Status = str_(clean_(s[t.st.Status - b])); o.ProcessedAt = str_(clean_(s[t.st.ProcessedAt - b])); o.Message = str_(clean_(s[t.st.Message - b]));
      t.stv[row] = [s[t.st.Status - b], s[t.st.ProcessedAt - b], s[t.st.Message - b]];
    }
    t.rows.push(o);
  }
  return t;
}

function plClearStatus_(t, row) {
  if (!t.st) return;
  PL_STATUS.forEach(function (k) { t.sh.getRange(row, t.st[k]).clearContent(); });
}

/** Keeps the Guide's own formulas (I = next lesson ID +3, J = next date +7) on every used row. */
function plGuideFormulas_(sh, from, to) {
  const cnt = to - from + 1; if (cnt < 1) return;
  const fI = sh.getRange(from, 9, cnt, 1).getFormulas(), fJ = sh.getRange(from, 10, cnt, 1).getFormulas();
  const nI = [], nJ = [];
  for (let i = 0; i < cnt; i++) {
    const r = from + i;
    nI.push([fI[i][0] || '=IFERROR(LEFT(H' + r + ',1) & TEXT(MID(H' + r + ',2,99)+3,"0000"), H' + r + ')']);
    nJ.push([fJ[i][0] || '=B' + r + '+7']);
  }
  sh.getRange(from, 9, cnt, 1).setFormulas(nI);
  sh.getRange(from, 10, cnt, 1).setFormulas(nJ).setNumberFormat('mm-dd-yy');
}

/** Writes one slot into a sheet row. Clears the bot status when anything the bot cares about changed. */
function plPut_(t, row, c, cur) {
  const sh = t.sh;
  sh.getRange(row, 2).setNumberFormat(PL_DATE_FMT);          // date column is a real date, not text
  sh.getRange(row, 4, 1, 2).setNumberFormat('@');            // times stay TEXT, like the rest of the sheet
  sh.getRange(row, 1, 1, 8).setValues([[c.SlotID, plDate_(c.Date), c.Day, c.StartTime, c.EndTime, c.Form, c.ClassName, c.LessonID]]);
  if (t.which === 'Guide') plGuideFormulas_(sh, row, row);
  if (t.st) {
    const changed = !cur || ['Date', 'StartTime', 'EndTime', 'Form', 'ClassName', 'LessonID'].some(function (k) { return String(cur[k]) !== String(c[k]); });
    if (changed) plClearStatus_(t, row);
  }
}

/** Replaces the whole A:H block (and the bot status block) with `items` = [{vals:[8], status:[3]|null}]. */
function plWriteBlock_(which, items) {
  const sh = sheet_(which);
  const n = Math.min(sh.getMaxRows() - 1, 1000);
  if (items.length > n) throw new Error('Too many rows for the sheet (' + items.length + ').');
  const st = which === 'Timetable' ? plStatusCols_(sh) : null;
  sh.getRange(2, 1, n, 8).clearContent();
  if (st) PL_STATUS.forEach(function (k) { sh.getRange(2, st[k], n, 1).clearContent(); });
  if (!items.length) return;
  sh.getRange(2, 2, items.length, 1).setNumberFormat(PL_DATE_FMT);
  sh.getRange(2, 4, items.length, 2).setNumberFormat('@');
  sh.getRange(2, 1, items.length, 8).setValues(items.map(function (i) { return i.vals; }));
  if (st && items.some(function (i) { return i.status; })) {
    PL_STATUS.forEach(function (k, j) {
      sh.getRange(2, st[k], items.length, 1).setValues(items.map(function (i) { return [i.status ? i.status[j] : '']; }));
    });
  }
  if (which === 'Guide') plGuideFormulas_(sh, 2, 1 + items.length);
}

function plBackup_(t) {
  if (!t.rows.length) return;
  const s = ss_();
  let h = s.getSheetByName(PL_HISTORY);
  const head = ['SavedAt', 'SavedBy'].concat(PL_COLS, PL_STATUS);
  if (!h) {
    h = s.insertSheet(PL_HISTORY);
    h.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold').setBackground('#e8eefc');
    h.setFrozenRows(1);
  }
  const who = me_().email, ts = now_(), start = h.getLastRow() + 1;
  h.getRange(start, 4, t.rows.length, 1).setNumberFormat(PL_DATE_FMT);
  h.getRange(start, 6, t.rows.length, 2).setNumberFormat('@');
  h.getRange(start, 1, t.rows.length, head.length).setValues(t.rows.map(function (r) {
    return [ts, who, r.SlotID, plDate_(r.Date), r.Day, r.StartTime, r.EndTime, r.Form, r.ClassName, r.LessonID, r.Status || '', r.ProcessedAt || '', r.Message || ''];
  }));
}

/* ---------- validation ---------- */

function plClean_(o) {
  const date = plDateStr_(o.Date);
  if (!date) throw new Error('Date is missing or not valid.');
  const st = plTime_(o.StartTime), en = plTime_(o.EndTime);
  if (!st) throw new Error('Start time is missing or not valid (example: 9:00).');
  if (!en) throw new Error('End time is missing or not valid (example: 10:20).');
  if (!(plMin_(en) > plMin_(st))) throw new Error('End time must be after the start time.');
  const form = parseInt(o.Form, 10);
  if (!(form >= 1 && form <= 5)) throw new Error('Choose a Form (1-5).');
  const cls = str_(o.ClassName).toUpperCase();
  if (!cls) throw new Error('Class name is required (example: UNGU).');
  const les = str_(o.LessonID !== undefined ? o.LessonID : o.SelectedLessonID).toUpperCase();
  if (les && !/^L\d{4,}$/.test(les)) throw new Error('Lesson ID must look like L1001.');
  if (les && les.charAt(1) !== String(form)) throw new Error(les + ' belongs to Form ' + les.charAt(1) + ', not Form ' + form + '.');
  return { SlotID: str_(o.SlotID), Date: date, Day: plDay_(date), StartTime: st, EndTime: en, Form: form, ClassName: cls, LessonID: les };
}

function plNextSlotId_(rows) {
  let max = 0;
  rows.forEach(function (r) { const m = /^S(\d+)$/i.exec(r.SlotID); if (m) max = Math.max(max, parseInt(m[1], 10)); });
  return 'S' + pad_(max + 1, 3);
}
function plFind_(t, ref) {
  const cur = t.rows.filter(function (r) { return r._row === parseInt(ref.row, 10); })[0];
  if (!cur || cur.SlotID !== str_(ref.SlotID)) throw new Error('This slot was changed in the spreadsheet meanwhile. Please reload the page.');
  return cur;
}

/* ---------- public API (called from the browser) ---------- */

function getPlanner() {
  const u = me_();
  const tt = plRead_('Timetable'), gd = plRead_('Guide');
  const meta = metaMap_();
  const lessons = [], known = [];
  readLessons_().forEach(function (r) {
    known.push(r.LessonID);
    const m = meta[r.LessonID];
    if (u.role !== 'admin' && !canSee_(m, u)) return;
    lessons.push({ id: r.LessonID, form: String(r.LessonID).charAt(1), subject: r.Subject, topic: r.Topic, week: r.Week || (m ? m.Week : ''), part: m ? m.Part : '', parts: m ? m.Parts : '', status: m ? m.Status : 'Legacy' });
  });
  lessons.sort(function (a, b) { return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; });
  const cls = {}, times = {};
  tt.rows.concat(gd.rows).forEach(function (r) { if (r.ClassName) cls[r.ClassName] = 1; if (r.StartTime) times[r.StartTime] = 1; if (r.EndTime) times[r.EndTime] = 1; });
  return {
    today: plToday_(), role: u.role, timetable: tt.rows, guide: gd.rows, lessons: lessons, known: known,
    classes: Object.keys(cls).sort(), times: Object.keys(times).sort(function (a, b) { return plMin_(a) - plMin_(b); }),
    hasStatus: !!tt.st
  };
}

function saveSlot(which, slot) {
  me_(); plWhich_(which);
  return withLock_(function () {
    const c = plClean_(slot);
    const t = plRead_(which);
    const row = parseInt(slot._row, 10) || 0;
    if (row) {
      const cur = plFind_(t, slot);
      c.SlotID = cur.SlotID;
      plPut_(t, row, c, cur);
    } else {
      c.SlotID = plNextSlotId_(t.rows);
      const at = (t.rows.length ? t.rows[t.rows.length - 1]._row : 1) + 1;
      if (at > t.sh.getMaxRows()) throw new Error('The ' + which + ' sheet is full.');
      plPut_(t, at, c, null);
    }
    return true;
  });
}

/** Quick change of the lesson from the drop-down (also resets the bot status when it changed). */
function setSlotLesson(which, ref, lessonId) {
  me_(); plWhich_(which);
  return withLock_(function () {
    const t = plRead_(which);
    const cur = plFind_(t, ref);
    const c = plClean_(Object.assign({}, cur, { LessonID: lessonId }));
    c.SlotID = cur.SlotID;
    plPut_(t, cur._row, c, cur);
    return true;
  });
}

function deleteSlots(which, refs) {
  me_(); plWhich_(which);
  return withLock_(function () {
    const t = plRead_(which);
    const kill = {};
    (refs || []).forEach(function (r) { kill[plFind_(t, r)._row] = 1; });
    const keep = t.rows.filter(function (r) { return !kill[r._row]; });
    // rewrite the block so there are no blank gaps (rows are never deleted: K:P helper tables stay in place)
    plWriteBlock_(which, keep.map(function (r) { return { vals: t.raw[r._row], status: t.st ? t.stv[r._row] : null }; }));
    return Object.keys(kill).length;
  });
}

/** Clears the bot Status / ProcessedAt / Message so the slot is processed again. */
function requeueSlots(refs) {
  me_();
  return withLock_(function () {
    const t = plRead_('Timetable');
    if (!t.st) throw new Error('No Status columns found on the Timetable sheet.');
    let n = 0;
    (refs || []).forEach(function (r) { plClearStatus_(t, plFind_(t, r)._row); n++; });
    return n;
  });
}

/**
 * Preview of next week: date + 7 days x weeks, lesson ID + step x weeks (default +3, same as the Guide sheet).
 * Nothing is written. The teacher can adjust every lesson before applying.
 */
function planNextWeek(source, weeks, step) {
  me_();
  source = source === 'Guide' ? 'Guide' : 'Timetable';
  weeks = Math.max(1, Math.min(12, parseInt(weeks, 10) || 1));
  step = parseInt(step, 10); step = isNaN(step) ? 3 : Math.max(0, Math.min(9, step));
  const t = plRead_(source);
  if (!t.rows.length) throw new Error('The ' + source + ' sheet has no slots to copy.');
  return t.rows.map(function (r) {
    if (!plDateStr_(r.Date)) throw new Error('Slot ' + (r.SlotID || ('row ' + r._row)) + ' has no valid date.');
    return {
      SlotID: r.SlotID, Date: plAddDays_(r.Date, 7 * weeks), StartTime: r.StartTime, EndTime: r.EndTime,
      Form: r.Form, ClassName: r.ClassName, PrevLessonID: r.LessonID, LessonID: plBump_(r.LessonID, step * weeks)
    };
  });
}

/**
 * Applies the planned week: backs up the old Timetable, replaces Timetable A:H with the new week
 * (bot status left empty = new), and makes the Guide hold the same week so the next cycle continues from it.
 */
function applyWeek(rows, opts) {
  const u = me_(); opts = opts || {};
  if (!rows || !rows.length) throw new Error('Nothing to apply.');
  return withLock_(function () {
    const clean = rows.map(function (r, i) {
      try { return plClean_(r); } catch (e) { throw new Error('Row ' + (i + 1) + ': ' + e.message); }
    });
    clean.sort(function (a, b) { return (a.Date < b.Date ? -1 : a.Date > b.Date ? 1 : 0) || (plMin_(a.StartTime) - plMin_(b.StartTime)); });
    clean.forEach(function (c, i) { c.SlotID = 'S' + pad_(i + 1, 3); });
    const cur = plRead_('Timetable');
    plBackup_(cur);
    const items = clean.map(function (c) { return { vals: [c.SlotID, plDate_(c.Date), c.Day, c.StartTime, c.EndTime, c.Form, c.ClassName, c.LessonID], status: null }; });
    plWriteBlock_('Timetable', items);
    if (opts.updateGuide !== false) plWriteBlock_('Guide', items);
    log_([{ Timestamp: now_(), User: u.email, Status: 'TIMETABLE', Message: 'Applied ' + clean.length + ' slot(s) ' + clean[0].Date + ' to ' + clean[clean.length - 1].Date + '; ' + cur.rows.length + ' old slot(s) saved to ' + PL_HISTORY }]);
    return { count: clean.length, from: clean[0].Date, to: clean[clean.length - 1].Date, backedUp: cur.rows.length };
  });
}

function debugPlannerDates() {
  Logger.log('Spreadsheet TZ: [%s] | Script TZ: [%s]', ss_().getSpreadsheetTimeZone(), Session.getScriptTimeZone());
  ['Timetable', 'Guide'].forEach(function (name) {
    const sh = sheet_(name);
    const raw = sh.getRange(2, 2, 3, 1).getValues();
    const disp = sh.getRange(2, 2, 3, 1).getDisplayValues();
    const fmt = sh.getRange(2, 2, 3, 1).getNumberFormats();
    for (let i = 0; i < 3; i++) {
      Logger.log('%s B%s | raw=%s | shown=%s | format=%s | app reads=%s',
        name, i + 2, raw[i][0], disp[i][0], fmt[i][0], plShown_(disp[i][0]) || plDateStr_(raw[i][0]));
    }
  });
}