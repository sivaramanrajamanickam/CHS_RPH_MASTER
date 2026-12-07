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


def read_lessons():
    """Returns (worksheet, header, rows) where rows = list of (sheet_row_number, formatted_values, raw_values)."""
    ws = spreadsheet().worksheet("Lessons")
    shown = ws.get_all_values()
    raw = ws.get_all_values(value_render_option="UNFORMATTED_VALUE")
    header = [h.strip() for h in shown[0]] if shown else []
    rows = []
    for index, values in enumerate(shown[1:], start=2):
        raw_values = raw[index - 1] if index - 1 < len(raw) else []
        rows.append((index, values, raw_values))
    return ws, header, rows


def build_job(header, values, raw_values, row_number, order="DMY"):
    """One Lessons row -> (slot, lesson) dicts with the keys the bot's form-filling code expects."""
    def get(name):
        i = _col(header, name)
        return values[i].strip() if i is not None and i < len(values) else ""

    di = _col(header, "Date")
    raw_date = raw_values[di] if di is not None and di < len(raw_values) else ""
    date_text = as_date(raw_date, get("Date"), order)
    slot_id = f"R{row_number}"
    slot = {
        "SlotID": slot_id, "SelectedLessonID": slot_id, "Date": date_text,
        "StartTime": get("Start"), "EndTime": get("End"), "Form": get("Tingkatan"),
        "ClassName": get("Class"), "Status": get("Status").upper(),
    }
    lesson = {
        "Week": get("Week"), "Subject": get("Subject") or "ENGLISH", "Topic": get("Tema/Bidang/Tajuk"),
        "SK": get("SK"), "SP": get("SP"), "SK2": "", "SP2": "", "Objective": get("Objektif"),
        "SuccessCriteria": get("Kriteria Kejayaan"), "Activities": get("Aktiviti PdPC"),
        "Reflection": get("Refleksi"), "Language": get("Language") or setting("Default language (Pilih Bahasa)", "BI"),
    }
    return slot, lesson


def load_jobs(log=print, skip_statuses=SKIP_STATUSES):
    import pandas as pd
    order = setting("Date order for text dates", "DMY")
    ws, header, rows = read_lessons()
    missing = [c for c in REQUIRED if _col(header, c) is None]
    if missing:
        raise RuntimeError(f"The Lessons tab is missing columns: {', '.join(missing)}")
    jobs = []
    for row_number, values, raw_values in rows:
        if not any(v.strip() for v in values):
            continue
        slot, lesson = build_job(header, values, raw_values, row_number, order)
        if slot["Status"] in skip_statuses:
            log(f"Skipping {slot['Status']} Lessons row {row_number}"
                + (" (clear the Status cell to retry it)" if slot["Status"] == "NEEDS_REVIEW" else ""))
            continue
        needed = {"Date": "Date", "Start": "StartTime", "End": "EndTime", "Tingkatan": "Form", "Class": "ClassName"}
        problems = [name for name, key in needed.items() if not str(slot.get(key, "")).strip()]
        if problems:
            push_status(slot["SlotID"], "FAILED", "Missing or unreadable: " + ", ".join(problems))
            log(f"Lessons row {row_number}: missing {problems}; marked FAILED.")
            continue
        jobs.append((pd.Series(slot), pd.Series(lesson)))
    if not jobs:
        log("No pending Lessons rows were found. Nothing to do.")
    return jobs


def count_pending():
    ws, header, rows = read_lessons()
    n = 0
    for _, values, _raw in rows:
        if not any(v.strip() for v in values):
            continue
        i = _col(header, "Status")
        status = values[i].strip().upper() if i is not None and i < len(values) else ""
        if status not in SKIP_STATUSES:
            n += 1
    return n


def push_status(slot_id, status, message=""):
    import gspread
    ws = spreadsheet().worksheet("Lessons")
    header = [h.strip() for h in ws.row_values(1)]
    row = int(str(slot_id).lstrip("R"))
    flags = ""
    if "[GUESSED]" in message or "GUESSED" in message:
        flags = "GUESSED"
    elif "[CHECK]" in message or "VERIFY" in message or "CHECK picks" in message:
        flags = "CHECK"
    cells = []
    for name, value in (("Status", status), ("Message", message), ("Match flags", flags), ("Updated at", now_text())):
        i = _col(header, name)
        if i is not None:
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


CURRICULUM_HEADER = ["Tingkatan", "Subject", "SK code", "SK text", "SP code", "SP text", "CEFR level", "Source", "Extracted on"]


def replace_curriculum_rows(rows, source_prefix, scopes):
    """Replace Curriculum rows whose Source starts with `source_prefix` and whose (Tingkatan, Subject) is in
    `scopes`; keep everything else (for example rows from an uploaded DSKP)."""
    ws = spreadsheet().worksheet("Curriculum")
    existing = ws.get_all_values()[1:]
    keep = [r for r in existing if not ((r[0], r[1]) in scopes and len(r) > 7 and r[7].startswith(source_prefix))]
    out = keep + rows
    ws.batch_clear(["A2:I"])
    if out:
        ws.update(range_name="A2", values=out, value_input_option="RAW")
