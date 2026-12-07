"""Google Sheet access for ERPH MAESTRO V2 (tabs: Settings, Timetable, Lessons, Curriculum,
AppSheet_Options, Inspect_Status, Change_Log).

Needs two environment variables (GitHub secrets):
  GSHEET_ID                    the long ID in the sheet URL
  GOOGLE_SERVICE_ACCOUNT_JSON  the whole service-account key file (the sheet must be shared with its e-mail)
"""
import json
import os
import re
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

MY_TZ = ZoneInfo("Asia/Kuala_Lumpur")
_book = None
_settings = None

REQUIRED = ["Date", "Start", "End", "Tingkatan", "Class", "Subject"]
SKIP_STATUSES = ("DONE", "NEEDS_REVIEW")


def now_text():
    return datetime.now(MY_TZ).strftime("%Y-%m-%d %H:%M:%S")


def enabled():
    return bool(os.getenv("GSHEET_ID") and os.getenv("GOOGLE_SERVICE_ACCOUNT_JSON"))


def spreadsheet():
    global _book
    if _book is None:
        import gspread
        creds = json.loads(os.environ["GOOGLE_SERVICE_ACCOUNT_JSON"])
        _book = gspread.service_account_from_dict(creds).open_by_key(os.environ["GSHEET_ID"])
    return _book


def setting(name, default=""):
    """One value from the Settings tab (column A = name, B = value). Falls back to `default` when the
    sheet is not reachable, so the bot still starts."""
    global _settings
    if _settings is None:
        _settings = {}
        if enabled():
            try:
                for row in spreadsheet().worksheet("Settings").get_all_values()[1:]:
                    if len(row) > 1 and row[0].strip():
                        _settings[row[0].strip()] = row[1].strip()
            except Exception as error:
                print(f"WARNING: could not read Settings ({error}); using defaults.", flush=True)
    return _settings.get(name) or default


def split_classes(value):
    """'UNGU, MERAH' / 'UNGU+MERAH' / 'UNGU' -> ['UNGU', 'MERAH']. Case is kept; matching is done later."""
    text = "" if value is None else str(value)
    return [part.strip() for part in re.split(r"[,;/+&\n]|‚|\band\b", text, flags=re.I) if part.strip()]


def as_date(raw, shown, order="DMY"):
    """A Sheets date serial is unambiguous. Text dates: yyyy-mm-dd, or d/m/yyyy read day-first unless
    the numbers prove month-first (or the Settings row says MDY). Returns yyyy-mm-dd or ''."""
    if isinstance(raw, (int, float)) and not isinstance(raw, bool) and raw > 0:
        return (datetime(1899, 12, 30) + timedelta(days=int(raw))).strftime("%Y-%m-%d")
    text = str(shown).strip()
    for fmt in ("%Y-%m-%d",):
        try:
            return datetime.strptime(text, fmt).strftime("%Y-%m-%d")
        except ValueError:
            pass
    parts = re.split(r"[/.\-]", text)
    if len(parts) == 3 and all(p.isdigit() for p in parts):
        a, b, year = int(parts[0]), int(parts[1]), int(parts[2])
        if year < 100:
            year += 2000
        if a > 12 and b <= 12:
            day, month = a, b
        elif b > 12 and a <= 12:
            day, month = b, a
        else:
            day, month = (a, b) if order.upper() != "MDY" else (b, a)
        try:
            return datetime(year, month, day).strftime("%Y-%m-%d")
        except ValueError:
            return ""
    return ""


def _col(header, name):
    low = [h.strip().lower() for h in header]
    return low.index(name.lower()) if name.lower() in low else None


# ---- data layer: the Timetable (one row per class slot) joined to the Lessons library, as the web app writes them ----
STATUS_COLS = ["Status", "ProcessedAt", "Message"]


def _read_tab(name):
    """(worksheet, header, formatted rows, raw rows) of one tab."""
    ws = spreadsheet().worksheet(name)
    shown = ws.get_all_values()
    raw = ws.get_all_values(value_render_option="UNFORMATTED_VALUE")
    header = [h.strip() for h in shown[0]] if shown else []
    return ws, header, shown[1:], raw[1:]


def _cell(header, values, name):
    i = _col(header, name)
    return values[i].strip() if i is not None and i < len(values) else ""


def load_jobs(log=print, skip_statuses=SKIP_STATUSES):
    """Pending Timetable slots joined to their lesson text. Returns [(slot, lesson)] as pandas Series."""
    import pandas as pd
    order = setting("Date order for text dates", "DMY")
    _ws, th, trows, traw = _read_tab("Timetable")
    _lw, lh, lrows, _lraw = _read_tab("Lessons")
    need = ["SlotID", "Date", "StartTime", "EndTime", "Form", "ClassName", "SelectedLessonID"]
    missing = [c for c in need if _col(th, c) is None]
    if missing:
        raise RuntimeError(f"The Timetable tab is missing columns: {', '.join(missing)}")
    if _col(lh, "LessonID") is None:
        raise RuntimeError("The Lessons tab must have a LessonID column.")
    lessons = {}
    for values in lrows:
        lid = _cell(lh, values, "LessonID").upper()
        if lid:
            lessons[lid] = {h: (values[i].strip() if i < len(values) else "") for i, h in enumerate(lh) if h}
    di = _col(th, "Date")
    jobs = []
    for index, values in enumerate(trows):
        if not any(v.strip() for v in values):
            continue
        slot_id = _cell(th, values, "SlotID")
        status = _cell(th, values, "Status").upper()
        lesson_id = _cell(th, values, "SelectedLessonID").upper()
        if status in skip_statuses:
            log(f"Skipping {status} SlotID={slot_id}" + (" (clear the Status cell to retry it)" if status == "NEEDS_REVIEW" else ""))
            continue
        if not lesson_id:
            log(f"Skipping SlotID={slot_id}: SelectedLessonID is blank")
            continue
        raw_row = traw[index] if index < len(traw) else []
        raw_date = raw_row[di] if di is not None and di < len(raw_row) else ""
        slot = {
            "SlotID": slot_id, "SelectedLessonID": lesson_id,
            "Date": as_date(raw_date, _cell(th, values, "Date"), order),
            "StartTime": _cell(th, values, "StartTime"), "EndTime": _cell(th, values, "EndTime"),
            "Form": _cell(th, values, "Form"), "ClassName": _cell(th, values, "ClassName"), "Status": status,
        }
        problems = [k for k in ("Date", "StartTime", "EndTime", "Form", "ClassName") if not slot[k]]
        if problems:
            push_status(slot_id, "FAILED", "Missing or unreadable: " + ", ".join(problems))
            log(f"SlotID={slot_id}: missing {problems}; marked FAILED.")
            continue
        lesson = lessons.get(lesson_id)
        if lesson is None:
            push_status(slot_id, "FAILED", f"LessonID {lesson_id!r} was not found in Lessons.")
            log(f"SlotID={slot_id}: LessonID {lesson_id!r} not found; marked FAILED.")
            continue
        lesson = dict(lesson)
        lesson["Language"] = lesson.get("Language") or setting("Default language (Pilih Bahasa)", "BI")
        jobs.append((pd.Series(slot), pd.Series(lesson)))
    if not jobs:
        log("No pending Timetable rows were found. Nothing to do.")
    return jobs


def count_pending():
    _ws, th, trows, _raw = _read_tab("Timetable")
    n = 0
    for values in trows:
        if not _cell(th, values, "SelectedLessonID"):
            continue
        if _cell(th, values, "Status").upper() not in SKIP_STATUSES:
            n += 1
    return n


def push_status(slot_id, status, message=""):
    import gspread
    ws = spreadsheet().worksheet("Timetable")
    header = [h.strip() for h in ws.row_values(1)]
    ids = [v.strip() for v in ws.col_values(_col(header, "SlotID") + 1)]
    if slot_id not in ids:
        raise RuntimeError(f"SlotID {slot_id!r} not found in the Timetable.")
    row = ids.index(slot_id) + 1
    cells = []
    for name, value in (("Status", status), ("ProcessedAt", now_text()), ("Message", message)):
        i = _col(header, name)
        if i is None:
            raise RuntimeError(f"The Timetable tab has no {name} column.")
        cells.append(gspread.Cell(row, i + 1, value))
    ws.update_cells(cells, value_input_option="RAW")


# ---- inspection results -------------------------------------------------------------------------
OPTION_HEADER = ["Field", "Tingkatan", "Subject", "Parent value", "Option (exact text in AppSheet)"]


def read_options():
    ws = spreadsheet().worksheet("AppSheet_Options")
    return [tuple(r[:5]) + ("",) * (5 - len(r[:5])) for r in ws.get_all_values()[1:] if any(c.strip() for c in r[:5])]


def diff_options(old, new, scopes_read):
    """Compare the old and new option rows, but only inside scopes the crawl read completely, so a failed
    read never makes options look deleted. Returns (added, removed, merged_rows)."""
    def scope(row):
        return (row[0], row[1], row[2], row[3])
    old_set, new_set = set(old), set(new)
    added = sorted(new_set - old_set)
    removed = sorted(r for r in old_set - new_set if scope(r) in scopes_read)
    kept_unread = [r for r in old if scope(r) not in scopes_read]
    merged = list(new) + [r for r in kept_unread if r not in new_set]
    return added, removed, merged


def write_options(merged, today):
    ws = spreadsheet().worksheet("AppSheet_Options")
    data = [list(r)[:5] for r in merged]
    ws.batch_clear(["A2:E", "G2:G"])
    if data:
        ws.update(range_name="A2", values=data, value_input_option="RAW")
        ws.update(range_name="G2", values=[[today]] * len(data), value_input_option="RAW")


def log_changes(inspection, added, removed):
    if not (added or removed):
        return
    ws = spreadsheet().worksheet("Change_Log")
    stamp = now_text()
    rows = [[stamp, inspection, r[0], r[1], r[2], "ADDED", r[4]] for r in added]
    rows += [[stamp, inspection, r[0], r[1], r[2], "REMOVED", r[4]] for r in removed]
    ws.append_rows(rows, value_input_option="RAW")


def set_status(**items):
    """Update rows of Inspect_Status by label, e.g. set_status(Result='RUNNING')."""
    ws = spreadsheet().worksheet("Inspect_Status")
    labels = {
        "started": "Last inspection started", "finished": "Last inspection finished", "result": "Result",
        "found": "Options found", "changes": "Changes since previous inspection",
    }
    names = [r[0].strip() if r else "" for r in ws.get_all_values()]
    for key, value in items.items():
        label = labels[key]
        if label in names:
            ws.update_cell(names.index(label) + 1, 2, value)


def read_status_value(label):
    ws = spreadsheet().worksheet("Inspect_Status")
    for row in ws.get_all_values():
        if row and row[0].strip() == label:
            return row[1].strip() if len(row) > 1 else ""
    return ""


def inspection_requested():
    """True when 'Re-inspect requested' is newer than 'Last inspection started'."""
    asked = read_status_value("Re-inspect requested")
    started = read_status_value("Last inspection started")
    return bool(asked) and (not started or asked > started)


CURR_COLS = ["CurrID", "Form", "Subject", "Type", "Code", "Text", "ParentSK", "SourceDoc", "Status", "Verified"]
SUBJECT_CODES = {"ENGLISH": "ENG", "BAHASA MELAYU": "BM", "MATEMATIK": "MAT", "SAINS": "SCI"}


def replace_curriculum_rows(rows, source_prefix, scopes):
    """Replace the Curriculum rows (the web app's schema) whose SourceDoc starts with `source_prefix` and whose
    (Form, Subject) is in `scopes`; everything else is kept. `rows` are dicts without CurrID: IDs are assigned here."""
    ws = spreadsheet().worksheet("Curriculum")
    values = ws.get_all_values()
    header = [h.strip() for h in values[0]] if values else CURR_COLS
    if header[:len(CURR_COLS)] != CURR_COLS:
        raise RuntimeError("The Curriculum tab does not have the expected columns: " + ", ".join(CURR_COLS))
    existing = [dict(zip(header, r + [""] * (len(header) - len(r)))) for r in values[1:] if any(c.strip() for c in r)]
    keep = [r for r in existing if not ((r["Form"], r["Subject"].strip().upper()) in scopes and r["SourceDoc"].startswith(source_prefix))]
    counters = {}
    for r in keep:
        m = re.match(r"^(CURR-F\d-[A-Z]+-(?:SK|SP))-(\d+)$", r["CurrID"])
        if m:
            counters[m.group(1)] = max(counters.get(m.group(1), 0), int(m.group(2)))
    out = list(keep)
    for r in rows:
        prefix = f"CURR-F{r['Form']}-{SUBJECT_CODES.get(r['Subject'].upper(), r['Subject'][:3].upper())}-{r['Type']}"
        counters[prefix] = counters.get(prefix, 0) + 1
        out.append(dict(r, CurrID=f"{prefix}-{counters[prefix]:03d}"))
    ws.batch_clear(["A2:J"])
    if out:
        ws.update(range_name="A2", values=[[o.get(c, "") for c in CURR_COLS] for o in out], value_input_option="RAW")
