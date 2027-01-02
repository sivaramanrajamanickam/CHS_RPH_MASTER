import json
import os
import random
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.request
from datetime import datetime, time as dtime
from pathlib import Path
from zoneinfo import ZoneInfo

import pandas as pd
from playwright.sync_api import sync_playwright, TimeoutError as PlaywrightTimeoutError

import ai_cascade
import textmatch
import sheet_v2

APP_URL = os.getenv("APP_URL") or sheet_v2.setting("AppSheet app URL", "https://www.appsheet.com/start/14c7516d-d904-4bac-bef1-4150528b5ff2?platform=mobile#appName=eRPHSM-APP2027-Auto-792122423&vss=H4sIAAAAAAAAA63PywrCMBAF0F8ps84XZCcitMYXtrgxLmIzhWCblCZVS8i_m_rAjSt1OXeYwx0PZ4WX3InyBHTv3xPDASh4DsXQIgfKYWq060zNgXBYieYR4naTJkm-nLOETYp0vcgYhwDhQF6UQwvUfy3Rv3UioCRqpyqF3ciOSOSeRFyPQAw-nEMg0PROHGu8fxTPQ4hZZcreotzFgr8Vs5meXVuh5dLIqFeithhurl09gpwBAAA=&view=eRPH%20%20SMJK%20KATHOLIK")
PROFILE_DIR = Path("profiles/erph_session").resolve()

# --- GitHub Actions / cloud settings ---------------------------------------
IS_CI = os.getenv("CI", "").lower() == "true"
AUTH_STATE = Path("auth.json")          # saved Google login (made by save_login.py)
ARTIFACT_DIR = Path("artifacts")        # failure screenshots, uploaded by the workflow
MY_TZ = ZoneInfo("Asia/Kuala_Lumpur")
# Optional AI matching (any provider with an OpenAI-compatible API). OFF unless AI_API_KEY, AI_MODEL
# and AI_BASE_URL are ALL provided from outside the code (GitHub secret/variables or environment).
# Text of the dropdown option a teacher picks later, e.g. "[Teacher to select]". Adjust to the exact wording.
PLACEHOLDER_RE = re.compile(r"teacher.*select|guru.*pilih|pilih.*guru", re.I)
STRONG_MATCH = 0.75   # word overlap that is trusted without asking AI
OK_MATCH = 0.50       # word overlap accepted when AI is unavailable
BOT_VERSION = "2026-12-07-v2"   # printed at the start of every run so you can tell which file is running
DEBUG_SCREENSHOTS = os.getenv("DEBUG_SCREENSHOTS", "").strip().lower() in ("1", "true", "yes")
MAX_FAIL_STREAK = 2   # stop the run after this many failed rows in a row (avoids piling up junk records)
SYNC_STALL_RESEND_MS = 30000   # if the unsynced count does not drop for this long, press Sync again


def _sync_wait_ms():
    try:
        return max(0, int(os.getenv("SYNC_WAIT_SECONDS") or 180)) * 1000
    except ValueError:
        return 180000


CI_EXTRA_SYNC_MS = _sync_wait_ms()      # max wait for sync before the browser closes on GitHub (nobody presses ENTER)

FIRST_RUN_LOGIN = False
DEBUG_MODE = False
HEADLESS = False

# Slow-site safety: on GitHub the site is often slower, so every timeout is stretched. Override with SLOW_FACTOR.
try:
    SLOW = max(1.0, float(os.getenv("SLOW_FACTOR") or (1.6 if IS_CI else 1.0)))
except ValueError:
    SLOW = 1.6 if IS_CI else 1.0
DEFAULT_TIMEOUT = int(20000 * SLOW)
NAV_TIMEOUT = int(45000 * SLOW)
ROW_RETRIES = 1        # extra attempts for a row that failed BEFORE Save was pressed (nothing was created yet)
ALLOW_GUESS = (os.getenv("ALLOW_GUESS") or sheet_v2.setting("Pick something when no option matches", "YES")).strip().lower() not in ("0", "false", "no")  # on: last resort is a flagged guess; NO = NEEDS_REVIEW instead

STATUS_DONE = "DONE"            # saved AND confirmed synced
STATUS_FAILED = "FAILED"        # nothing was created; retried automatically on the next run
STATUS_SAVED = "SAVED"          # Save pressed, sync not yet confirmed (becomes DONE or UNSYNCED at the end of the run)
STATUS_UNSYNCED = "UNSYNCED"    # saved on screen but AppSheet never confirmed the sync; retried on the next run
STATUS_REVIEW = "NEEDS_REVIEW"  # a human must look (no safe dropdown match, or Save outcome unknown); skipped until cleared


class NeedsReview(RuntimeError):
    """The bot refuses to guess. The row is left for the teacher instead of saving wrong data."""


class LoginRequired(RuntimeError):
    """Google/AppSheet login expired. Every row would fail, so the run stops at once."""


_UNUSED_REQUIRED_COLUMNS = [
    "SlotID",
    "Date",
    "Day",
    "StartTime",
    "EndTime",
    "Form",
    "ClassName",
    "SelectedLessonID",
]
TIMETABLE_STATUS_COLUMNS = ["Status", "ProcessedAt", "Message"]

LOGIN_REQUIRED_MESSAGE = (
    "Google login is required. Locally: set FIRST_RUN_LOGIN = True and run once. "
    "On GitHub: re-run save_login.py and update the AUTH_STATE_B64 secret."
)


def clean(value):
    if value is None:
        return ""
    try:
        if pd.isna(value):
            return ""
    except Exception:
        pass
    text = unicodedata.normalize("NFKC", str(value))
    text = text.replace("_x000D_", "\n")
    text = text.replace("\u00A0", " ")
    text = text.replace("\u200B", "")
    text = text.replace("\u200C", "")
    text = text.replace("\u200D", "")
    text = text.replace("\ufeff", "")
    return re.sub(r"\s+", " ", text).strip()


def clean_multiline(value):
    """Like clean(), but keeps line breaks and blank lines (for Objektif, Aktiviti PdPC, etc.)."""
    if value is None:
        return ""
    try:
        if pd.isna(value):
            return ""
    except Exception:
        pass
    text = unicodedata.normalize("NFKC", str(value))
    text = text.replace("_x000D_\n", "\n").replace("_x000D_", "\n")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    for invisible in ("\u200B", "\u200C", "\u200D", "\ufeff"):
        text = text.replace(invisible, "")
    lines = [re.sub(r"[ \t\u00A0]+", " ", line).strip() for line in text.split("\n")]
    text = "\n".join(lines)
    text = re.sub(r"\n{3,}", "\n\n", text)  # keep at most one blank line in a row
    return text.strip()


def log(message):
    print(message, flush=True)


def normalize_for_match(value):
    text = clean(value).casefold()
    replacements = {
        "&": " and ",
        "–": "-",
        "—": "-",
        "’": "'",
        "‘": "'",
        "“": '"',
        "”": '"',
    }
    for old, new in replacements.items():
        text = text.replace(old, new)
    text = re.sub(r"[^\w\s.]", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def normalize_description_without_code(value):
    text = normalize_for_match(value)
    return re.sub(r"^\d+(?:\.\d+)+\s*", "", text).strip()


def extract_standard_code(value):
    match = re.search(r"\d+(?:\.\d+)+", clean(value))
    return match.group(0) if match else ""


def is_helper_option_text(value):
    text = normalize_for_match(value)
    if not text:
        return True
    return any(text.startswith(prefix) for prefix in (
        "use ", "add ", "create ", "search for ", "no match", "no matches"
    ))


def normalize_excel_date(value):
    if not clean(value):
        return ""
    for kwargs in ({"format": "mixed", "dayfirst": True}, {"dayfirst": True}):
        try:
            date_value = pd.to_datetime(value, errors="coerce", **kwargs)
            if pd.notna(date_value):
                return date_value.strftime("%Y-%m-%d")
        except Exception:
            pass
    return clean(value)


def visible_button_names(page, limit=25):
    """Names of the buttons currently on screen (for diagnosing a stuck step). Never raises."""
    names = []
    try:
        items = page.locator("button:visible, [role='button']:visible")
        for i in range(min(items.count(), 40)):
            item = items.nth(i)
            text = clean(item.inner_text(timeout=500) or item.get_attribute("aria-label") or "")
            if text:
                names.append(text[:40])
    except Exception:
        pass
    return names[:limit]


_STEP = {"n": 0}


def debug_step(page, name):
    """Numbered screenshot of the current screen. Only when debug is on, so normal runs keep exact timing."""
    if not DEBUG_SCREENSHOTS:
        return
    _STEP["n"] += 1
    save_screenshot(page, f"step_{_STEP['n']:02d}_{name}")


def page_header(page):
    """First few lines of text on screen (the app's title bar etc.), for the log. Never raises."""
    try:
        text = page.locator("body").inner_text(timeout=2000)
        lines = [clean(line) for line in text.split("\n") if clean(line)]
        return " | ".join(lines[:6])[:160]
    except Exception:
        return "?"


def read_sync_status(page):
    """Read AppSheet's own 'Sync status' panel, e.g. {'unsynced': 1, 'last': '9 minutes ago'}.
    When nothing is waiting, AppSheet shows 'Sync complete' and NO 'Unsynced changes' line: that means 0.
    While it is busy ('Syncing...') there is no count either, so None is returned and the caller keeps waiting."""
    try:
        text = page.locator("body").inner_text(timeout=3000)
    except Exception:
        return None
    last = re.search(r"Last sync:\s*([^\n]+)", text)
    last = last.group(1).strip() if last else "?"
    unsynced = re.search(r"Unsynced changes:\s*(\d+)", text)
    if unsynced:
        return {"unsynced": int(unsynced.group(1)), "last": last}
    if re.search(r"Sync complete", text, re.I):
        return {"unsynced": 0, "last": last}
    if "Sync status" in text and re.search(r"\bOnline\b", text) and last != "?" and not re.search(r"Syncing", text, re.I):
        # The newer app shows only 'Sync status | Online | Last sync: ...' when nothing is waiting.
        return {"unsynced": 0, "last": last}
    if re.search(r"Syncing", text, re.I):
        # AppSheet is busy right now and shows no count. This is NOT 'panel closed': do not press Sync again.
        return {"unsynced": None, "busy": True, "last": last}
    return None


def sync_panel_snapshot(page):
    """A few lines of the Sync status panel text, for the log when the status cannot be read. Never raises."""
    try:
        text = page.locator("body").inner_text(timeout=2000)
        lines = [clean(line) for line in text.split("\n") if clean(line)]
        if "Sync status" in lines:
            start = lines.index("Sync status")
            return " | ".join(lines[start:start + 6])[:200]
        return "panel not open; page starts: " + " | ".join(lines[:4])[:150]
    except Exception:
        return "?"


def sync_status_now(page):
    status = read_sync_status(page)
    if status is None and try_sync_now(page):  # panel closed: open it again and re-read
        pause(page, 1500)
        status = read_sync_status(page)
    return status


def wait_for_sync(page, max_ms):
    """Wait until AppSheet reports 0 unsynced changes (or max_ms passes). Replaces a blind final wait.
    While AppSheet says 'Syncing...' the bot only waits (pressing Sync again could restart or close it).
    If the unsynced count does not drop for SYNC_STALL_RESEND_MS and AppSheet is NOT busy, press Sync again.
    Returns True only when the count reached 0."""
    status = sync_status_now(page)
    log(f"Sync status: {status}")
    waited = 0
    last_count = status.get("unsynced") if status else None
    stalled_ms = 0
    next_report_ms = 30000
    while waited < max_ms:
        if status is not None and status.get("unsynced") == 0:
            log("All changes are synced.")
            return True
        step = min(5000, max_ms - waited)
        pause(page, step)
        waited += step
        status = sync_status_now(page)
        count = status.get("unsynced") if status else None
        busy = bool(status and status.get("busy"))
        if busy:
            stalled_ms = 0                      # AppSheet is working: just wait
        elif count is not None and count == last_count:
            stalled_ms += step
            if stalled_ms >= SYNC_STALL_RESEND_MS:
                log(f"Sync made no progress for {stalled_ms // 1000}s ({status}); pressing Sync again.")
                try_sync_now(page)
                stalled_ms = 0
        else:
            stalled_ms = 0
        if count is not None:
            last_count = count
        if waited >= next_report_ms:            # progress line every 30s, so the log shows what AppSheet says
            next_report_ms += 30000
            log(f"  ...still waiting ({waited // 1000}s): {status if status is not None else sync_panel_snapshot(page)}")
    log(f"Sync status after waiting {waited // 1000}s: {status}")
    if status is None:
        log(f"Last Sync panel text: {sync_panel_snapshot(page)}")
    unsynced_now = status.get("unsynced") if status else None
    if unsynced_now:
        log(f"WARNING: {unsynced_now} change(s) were still not synced when the run ended.")
    return unsynced_now == 0


def try_sync_now(page):
    """Best effort: press AppSheet's own Sync button if one is visible. Harmless if there is none."""
    try:
        button = page.get_by_role("button", name=re.compile(r"^\s*sync\b", re.I)).first
        if button.count() and button.is_visible():
            click_fast(button)
            log("Pressed Sync")
            return True
    except Exception:
        pass
    return False


def close_sync_panel(page):
    """AppSheet's 'Sync status' bottom sheet stays open after Sync is pressed and greys out / blocks the
    page behind it. Close it (Escape first, then a click on the grey area). Never raises."""
    try:
        sheet = page.get_by_text("Sync status", exact=True).first
        if not (sheet.count() and sheet.is_visible()):
            return
        page.keyboard.press("Escape")
        pause(page, 400)
        if sheet.is_visible():
            page.mouse.click(60, 200)   # the grey area outside the sheet
            pause(page, 400)
    except Exception:
        pass


def save_screenshot(page, name):
    try:
        ARTIFACT_DIR.mkdir(exist_ok=True)
        safe = re.sub(r"[^\w.-]", "_", name)
        page.screenshot(path=str(ARTIFACT_DIR / f"{safe}.png"), full_page=True)
    except Exception:
        pass


def now_seconds():
    return time.monotonic()


def pause(page, milliseconds):
    page.wait_for_timeout(milliseconds)


def update_timetable_status(slot_id, status, message=""):
    """Write the row result back to the Lessons tab (slot_id is the sheet row id, e.g. 'R5')."""
    slot_id = clean(slot_id)
    if not slot_id:
        return
    try:
        sheet_v2.push_status(slot_id, status, clean(message)[:500])
    except Exception as error:
        log(f"WARNING: could not write status to Google Sheet: {error}")
    log(f"Lessons updated: row={slot_id}, Status={status}")


def load_jobs():
    return sheet_v2.load_jobs(log=log, skip_statuses=(STATUS_DONE, STATUS_REVIEW))


def set_timeouts(page):
    page.set_default_timeout(DEFAULT_TIMEOUT)
    page.set_default_navigation_timeout(NAV_TIMEOUT)


def launch_context(playwright):
    if IS_CI:
        if not AUTH_STATE.exists():
            raise RuntimeError("auth.json is missing. Add the AUTH_STATE_B64 secret (see README).")
        browser = playwright.chromium.launch(
            channel="chrome",
            headless=HEADLESS,  # runs headed inside xvfb in the workflow
            args=["--no-first-run", "--disable-blink-features=AutomationControlled"],
        )
        return browser.new_context(
            storage_state=str(AUTH_STATE),
            viewport={"width": 1440, "height": 900},
            locale="en-MY",
            timezone_id="Asia/Kuala_Lumpur",
        )
    PROFILE_DIR.mkdir(parents=True, exist_ok=True)
    return playwright.chromium.launch_persistent_context(
        user_data_dir=str(PROFILE_DIR),
        channel="chrome",
        headless=HEADLESS,
        viewport={"width": 1440, "height": 900},
        args=[
            "--start-maximized",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-blink-features=AutomationControlled",
        ],
    )


def get_working_page(context):
    if context.pages:
        page = context.pages[0]
        page.bring_to_front()
        return page
    page = context.new_page()
    page.bring_to_front()
    return page


def get_popup(page):
    candidates = [
        page.locator("[role='dialog']:visible").last,
        page.locator("[data-testid='list-select-popup']:visible").last,
    ]
    for candidate in candidates:
        try:
            if candidate.count() and candidate.is_visible():
                return candidate
        except Exception:
            pass
    return None


def close_popup(page):
    try:
        page.keyboard.press("Escape")
        pause(page, 150)
    except Exception:
        pass


def wait_for_any_loading_to_finish(page, timeout=8000):
    selectors = [
        ".loading:visible",
        ".loader:visible",
        ".spinner:visible",
        "[role='progressbar']:visible",
        "[data-testid*='loading']:visible",
        "[data-testid*='spinner']:visible",
        ".appsheet-loading:visible",
        ".appsheet-spinner:visible",
    ]
    deadline = now_seconds() + timeout / 1000
    while now_seconds() < deadline:
        if not any(page.locator(selector).count() for selector in selectors):
            return
        pause(page, 200)


WEEK_FIELD_TESTIDS = ("MINGGU-list-select", "ID MINGGU-list-select")


def week_form_open(page):
    """True while a form that has the MINGGU (week) selector is on screen."""
    for testid in WEEK_FIELD_TESTIDS:
        field = page.get_by_test_id(tid(page, testid)).first
        try:
            if field.count() and field.is_visible():
                return True
        except Exception:
            pass
    return False


def wait_for_create_rph_form(page, timeout=15000):
    deadline = now_seconds() + timeout * SLOW / 1000
    while now_seconds() < deadline:
        if week_form_open(page):
            return True
        pause(page, 250)
    return False


def wait_for_week_form_closed(page, timeout=10000):
    deadline = now_seconds() + timeout * SLOW / 1000
    while now_seconds() < deadline:
        if not week_form_open(page):
            return True
        pause(page, 300)
    return False


def cancel_open_form(page):
    """Press Cancel on the form that is open (used if a save is refused, e.g. the week already exists)."""
    try:
        button = page.get_by_role("button", name="Cancel", exact=True).first
        if button.count() and button.is_visible():
            click_fast(button)
            pause(page, 800)
            return True
    except Exception:
        pass
    return False


def wait_after_save(page):
    try:
        page.wait_for_load_state("networkidle", timeout=10000)
    except Exception:
        pass
    wait_for_any_loading_to_finish(page, timeout=8000)
    pause(page, 800)


def scroll_to(locator):
    locator.scroll_into_view_if_needed(timeout=4000)


def click_fast(locator, timeout=5000):
    scroll_to(locator)
    try:
        locator.click(timeout=timeout)
    except Exception:
        locator.click(timeout=timeout, force=True)


def safe_dump(page, limit):
    """Page text for a failure report. The app profile card shows the sign-in field, so anything that looks like
    the password (and every line that follows the teacher name) is never written."""
    text = page.inner_text("body")
    secret = os.getenv("APPSHEET_USER_PASSWORD", "")
    if secret:
        text = text.replace(secret, "***")
    lines = text.splitlines()
    kept = [l if len(l) < 40 and not re.search(r"\d.*[#@!$%]|[#@!$%].*\d", l) else "***" for l in lines]
    return page.url.split("#")[0] + "\n\n" + "\n".join(kept)[:limit]


def click_my_erph(page):
    card = page.get_by_test_id("div-with-input-handling").filter(
        has=page.get_by_text("MY eRPH", exact=True), visible=True
    ).first
    try:
        card.wait_for(state="visible", timeout=15000)
    except Exception:
        if page.get_by_test_id("div-with-input-handling").filter(has=page.get_by_text(teacher_name_pattern()), visible=True).count():
            log("MY eRPH tile not shown; already on the teacher list")
            return
        try:
            os.makedirs("artifacts", exist_ok=True)
            with open("artifacts/my_erph_missing.txt", "w", encoding="utf-8") as handle:
                handle.write(safe_dump(page, 3000))
        except Exception:
            pass
        raise
    click_fast(card)
    pause(page, 1200)
    log("Opened MY eRPH")


def teacher_name_pattern():
    """Teacher name from the Settings tab, matched ignoring dots, spaces and slashes ('P.RAJAMANICKAM' = 'P RAJAMANICKAM')."""
    name = sheet_v2.setting("Teacher name", "SIVARAMAN P RAJAMANICKAM")
    # Some AppSheet apps show "SIVARAMAN A/L P RAJAMANICKAM", others "SIVARAMAN P RAJAMANICKAM": the
    # relationship words (A/L, A/P, BIN, BINTI) are not part of the match, so both spellings work.
    name = re.sub(r"\bA\s*/\s*[LP]\b|\bBIN\b|\bBINTI\b", " ", name, flags=re.I)
    tokens = [t for t in re.split(r"[\W_]+", name) if t]
    return re.compile(r"[\W_]*".join(re.escape(t) for t in tokens), re.I)


def click_teacher(page):
    card = page.get_by_test_id("div-with-input-handling").filter(
        has=page.get_by_text(teacher_name_pattern()), visible=True
    ).first
    try:
        card.wait_for(state="visible", timeout=15000)
    except Exception:
        # Leave evidence of what the page really showed, so a failed run can be diagnosed from the run page.
        try:
            os.makedirs("artifacts", exist_ok=True)
            with open("artifacts/teacher_card_missing.txt", "w", encoding="utf-8") as handle:
                handle.write(safe_dump(page, 4000))
        except Exception:
            pass
        raise
    click_fast(card)
    pause(page, 1500)
    log("Opened teacher profile")


def app_login(page):
    """The new app has its own sign-in (tile LOGIN PENGGUNA: type the app password, press Save). Without it the
    teacher profile list is empty ('DAFTAR GURU BARU - No items'). The password comes only from the secret
    APPSHEET_USER_PASSWORD (env var); it is never written to the sheet, a log or a screenshot."""
    password = os.getenv("APPSHEET_USER_PASSWORD", "")
    if not password:
        return
    tile = page.get_by_test_id("div-with-input-handling").filter(
        has=page.get_by_text("LOGIN PENGGUNA", exact=True), visible=True
    ).first
    tile.wait_for(state="visible", timeout=15000)
    click_fast(tile)
    pause(page, 1200)
    box = page.locator("input:visible, textarea:visible").first
    box.wait_for(state="visible", timeout=10000)
    box.fill(password, timeout=6000)
    button = page.get_by_test_id("footer-button-save").first
    button.wait_for(state="visible", timeout=10000)
    click_fast(button)
    pause(page, 3000)
    # Back to the app's home screen so MY eRPH is on screen whatever view Save returned to.
    page.goto(APP_URL, wait_until="domcontentloaded", timeout=NAV_TIMEOUT)
    try:
        page.wait_for_load_state("networkidle", timeout=10000)
    except Exception:
        pass
    log("App sign-in (LOGIN PENGGUNA) done")


def go_to_teacher_page(page):
    """Reload the app and open MY eRPH -> teacher profile (the screen that lists the weeks and has 'Add')."""
    page.goto(APP_URL, wait_until="domcontentloaded", timeout=NAV_TIMEOUT)
    try:
        page.wait_for_load_state("networkidle", timeout=10000)
    except Exception:
        pass
    if "accounts.google.com" in page.url.lower():
        save_screenshot(page, "login_required")
        raise LoginRequired(LOGIN_REQUIRED_MESSAGE)
    app_login(page)
    click_my_erph(page)
    click_teacher(page)


def click_add(page):
    """Press 'Add' on the teacher page. The teacher page is a long list (blank rows first, the M-weeks at
    the very bottom), so the Add button may only be on screen after scrolling. Try as-is, then the bottom,
    then the top."""
    button = page.get_by_role("button", name="Add", exact=True).first
    already_visible = False
    try:
        already_visible = button.count() > 0 and button.is_visible()
    except Exception:
        pass
    if not already_visible:
        for mode, wait_ms in (("bottom", 9000), ("top", 6000)):
            scroll_lists(page, mode)
            pause(page, 600)
            try:
                button.wait_for(state="visible", timeout=wait_ms)
                break
            except PlaywrightTimeoutError:
                continue
        else:
            save_screenshot(page, "add_button_missing")
            raise RuntimeError(
                f"The Add button was not found on the teacher page. Buttons on screen: {visible_button_names(page)}"
            )
    click_fast(button)
    if not wait_for_create_rph_form(page, timeout=15000):
        raise RuntimeError("Create RPH form did not appear after clicking Add.")
    log("Opened Create RPH form")


TEXTBOX_ALIASES = {
    "Objektif": ["Objektif", "Objective"],
    "Kriteria Kejayaan": ["Kriteria Kejayaan", "Success Criteria"],
    "Aktiviti PdPC": ["Aktiviti", "Activit"],
    "Refleksi": ["Refleksi", "Reflection"],
}
TEXTBOX_ORDER = {"Objektif": 0, "Kriteria Kejayaan": 1, "Aktiviti PdPC": 2, "Refleksi": 3}


def fill_textbox(page, label, value, multiline=False):
    value = clean_multiline(value) if multiline else clean(value)
    if not value:
        return
    names = TEXTBOX_ALIASES.get(label) if isinstance(label, str) else None
    box = page.get_by_role("textbox", name=re.compile("|".join(names), re.I) if names else label).first
    try:
        box.wait_for(state="visible", timeout=10000)
    except Exception:
        # New layouts label the boxes differently: fall back to the multi-line boxes in on-screen order.
        order = TEXTBOX_ORDER.get(label)
        areas = page.locator("textarea:visible")
        try:
            names_seen = page.evaluate("Array.from(document.querySelectorAll('textarea,input[type=text]')).filter(e=>e.offsetParent).map(e=>(e.getAttribute('aria-label')||e.name||e.id||'').slice(0,40))")
            log(f"Text boxes on screen: {names_seen}")
        except Exception:
            pass
        if order is None or areas.count() != 4:
            raise
        box = areas.nth(order)
        log(f"{label}: box found by position {order + 1}")
    scroll_to(box)
    box.fill(value, timeout=6000)
    log(f"Filled {label}")


def collect_visible_option_buttons(root):
    items = []
    buttons = root.locator("button:visible, [role='button']:visible")
    for index in range(buttons.count()):
        try:
            button = buttons.nth(index)
            raw = clean(button.inner_text())
            if not raw or is_helper_option_text(raw):
                continue
            items.append({
                "button": button,
                "raw": raw,
                "norm": normalize_for_match(raw),
                "code": extract_standard_code(raw),
                "desc": normalize_description_without_code(raw),
            })
        except Exception:
            pass
    return items


def collect_all_options(page, root, max_steps=30):
    """Every option of a dropdown, even when the list is longer than the screen (it scrolls through the list).
    The bot must see ALL options before deciding, otherwise the best match may sit just off-screen."""
    seen = {}
    try:
        scroll_lists(page, "top")
        pause(page, 200)
    except Exception:
        pass
    stagnant = 0
    for _ in range(max_steps):
        added = 0
        for item in collect_visible_option_buttons(root):
            if item["raw"] not in seen:
                seen[item["raw"]] = item
                added += 1
        moved = scroll_lists(page, "down")
        pause(page, 250)
        if not moved and not added:
            break
        stagnant = 0 if added else stagnant + 1
        if stagnant >= 3:
            break
    return list(seen.values())


def click_option_text(page, root, raw, max_steps=30):
    """Click the option whose text is exactly `raw`, scrolling to find it (buttons collected earlier may be stale)."""
    try:
        scroll_lists(page, "top")
        pause(page, 200)
    except Exception:
        pass
    for _ in range(max_steps):
        for item in collect_visible_option_buttons(root):
            if item["raw"] == raw:
                click_fast(item["button"], timeout=4000)
                return True
        if not scroll_lists(page, "down"):
            break
        pause(page, 250)
    return False


def verify_field_shows(page, testid, chosen_raw):
    """Read the field back after choosing. Returns '' when it looks right (or cannot be read), else a warning.
    A warning never fails the row; it is written to the Message column so a person can check."""
    try:
        shown = clean(page.get_by_test_id(tid(page, testid)).first.inner_text(timeout=1500))
    except Exception:
        return ""
    if not shown:
        return ""
    if textmatch.fold(chosen_raw) in textmatch.fold(shown) or textmatch.similarity(shown, chosen_raw) >= 0.6:
        return ""
    return f"VERIFY {testid}: field shows {shown[:60]!r}, expected {chosen_raw[:60]!r}"


def get_popup_search(root):
    candidates = [
        root.locator("input:visible").first,
        root.get_by_role("textbox").first,
    ]
    for search in candidates:
        try:
            if search.count() and search.is_visible():
                return search
        except Exception:
            pass
    return None


def search_popup(page, root, search_term, settle_ms=600):
    search = get_popup_search(root)
    if search is None:
        return False
    search.click(timeout=2500)
    search.fill(search_term, timeout=2500)
    pause(page, settle_ms)
    return True


def token_score(expected, actual):
    expected_tokens = set(normalize_for_match(expected).split())
    actual_tokens = set(normalize_for_match(actual).split())
    if not expected_tokens:
        return 0.0
    return len(expected_tokens & actual_tokens) / len(expected_tokens)


def choose_matching_option(root, expected_value, field_name, min_fuzzy=0.70):
    """Click an option only when we are SURE: same standard code, same text (ignoring list numbers, case, accents,
    punctuation), or a clearly-best near match. 'Unit 1' never matches 'Unit 10'; two equally good options are
    left for the AI/fallback logic instead of silently taking the first."""
    expected_raw = clean(expected_value)
    options = collect_visible_option_buttons(root)
    decision = textmatch.decide(expected_raw, options)
    sure = decision.confidence in ("code", "exact", "contains") or (
        decision.confidence == "high" and decision.score >= max(min_fuzzy, 0.85)
    )
    if sure and decision.option is not None:
        click_fast(decision.option["button"], timeout=4000)
        log(f"{field_name}: selected {decision.confidence} {decision.option['raw']!r} ({decision.score:.2f})")
        return True
    return False


# The app shows a different form layout for some subjects (for example "ENGLISH 2027" uses FORM / CLASS / TIME /
# TO / THEME / CONTENT STANDARD / LEARNING STANDARD instead of TINGKATAN / Nama Kelas / Masa Mula / Masa Tamat /
# Tajuk / SK / SP). The code uses one name per field; tid() picks whichever id is really on the screen.
TESTID_ALIASES = {
    "TINGKATAN-list-select": ["Tingkatan-list-select", "FORM-list-select"],
    "Nama Kelas-list-select": ["CLASS-list-select", "KELAS-list-select"],
    "Masa Mula-list-select": ["TIME-list-select", "MASA-list-select"],
    "Masa Tamat-list-select": ["TO-list-select", "HINGGA-list-select"],
    "Tajuk-list-select": ["Tema/Bidang/Tajuk-list-select", "THEME-list-select", "THEME / FIELDS/ TOPIC-list-select", "BIDANG/\nKEMAHIRAN-list-select"],
    "SK-list-select": ["CONTENT STANDARD-list-select", "STANDARD KANDUNGAN-list-select"],
    "SP-list-select": ["LEARNING STANDARD-list-select", "STANDARD PEMBELAJARAN-list-select"],
}


def tid(page, testid):
    """Return the id of this field that exists on the current form (the given one if none is found)."""
    for candidate in [testid] + TESTID_ALIASES.get(testid, []):
        try:
            if page.get_by_test_id(candidate).count():
                return candidate
        except Exception:
            pass
    return testid


def select_list_option(page, testid, value, must_confirm=False, allow_search=True):
    value = clean(value)
    if not value:
        return True

    close_popup(page)
    opener = page.get_by_test_id(tid(page, testid)).first
    opener.wait_for(state="visible", timeout=10000)
    click_fast(opener)
    pause(page, 400)
    popup = get_popup(page)
    root = popup if popup else page

    if choose_matching_option(root, value, testid):
        pause(page, 350)
        close_popup(page)
        return True

    if allow_search and search_popup(page, root, extract_standard_code(value) or value):
        popup = get_popup(page)
        root = popup if popup else page
        if choose_matching_option(root, value, testid):
            pause(page, 350)
            close_popup(page)
            return True

    visible_options = [item["raw"] for item in collect_visible_option_buttons(root)]
    close_popup(page)
    raise RuntimeError(
        f"Could not select {value!r} for {testid}. Visible options: {visible_options!r}"
    )


def is_english_subject(value):
    return "english" in normalize_for_match(value)


def is_ppki_english_option(value):
    normalized = normalize_for_match(value)
    return "english" in normalized and "ppki" in normalized


def select_english_subject(page):
    """Fast, safe subject selection: search ENG and never choose English PPKI."""
    testid = "SUBJEK-list-select"
    close_popup(page)
    opener = page.get_by_test_id(tid(page, testid)).first
    opener.wait_for(state="visible", timeout=10000)
    click_fast(opener)
    pause(page, 350)

    popup = get_popup(page)
    root = popup if popup else page
    if not search_popup(page, root, "ENG", settle_ms=700):
        close_popup(page)
        raise RuntimeError("The Subjek popup search box was not found.")

    popup = get_popup(page)
    root = popup if popup else page
    options = collect_visible_option_buttons(root)

    # Only select a general English option. English PPKI is permanently excluded.
    exact = [item for item in options if item["norm"] == "english"]
    starts_with = [
        item for item in options
        if item["norm"].startswith("english") and not is_ppki_english_option(item["raw"])
    ]
    contains = [
        item for item in options
        if "english" in item["norm"] and not is_ppki_english_option(item["raw"])
    ]

    for choices, rule in ((exact, "exact English"), (starts_with, "English non-PPKI"), (contains, "first English non-PPKI")):
        if choices:
            chosen = choices[0]
            click_fast(chosen["button"], timeout=4000)
            pause(page, 500)
            close_popup(page)
            log(f"Subject selected ({rule}): {chosen['raw']!r}")
            return True

    visible_options = [item["raw"] for item in options]
    close_popup(page)
    raise RuntimeError(
        "No safe English subject was found after searching 'ENG'. "
        f"Visible filtered results: {visible_options!r}"
    )


def subject_for_form(subject_value, form_value):
    """Form 1 uses the new "ENGLISH 2027" subject; Forms 2-5 keep the old-style "ENGLISH". Other subjects as given.
    Settings can override with "Form 1 subject" / "Other forms subject"."""
    subject = clean(subject_value)
    if not is_english_subject(subject) and normalize_for_match(subject) != "english 2027":
        return subject
    digits = re.search(r"\d", clean(form_value))
    if digits and digits.group(0) == "1":
        return sheet_v2.setting("Form 1 English subject", "ENGLISH 2027")
    return sheet_v2.setting("Other forms English subject", "ENGLISH")


def select_subject(page, subject_value):
    subject_value = clean(subject_value)
    if normalize_for_match(subject_value) == "english":
        return select_english_subject(page)
    return select_list_option(page, "SUBJEK-list-select", subject_value, allow_search=True)


def skill_group_from_sk(value):
    raw = clean(value)
    lead = re.match(r"\s*(\d+)", raw)
    if lead:
        return {
            "1": "listening",
            "2": "speaking",
            "3": "reading",
            "4": "writing",
            "5": "literature",
        }.get(lead.group(1))
    text = normalize_for_match(raw)
    if "listening" in text:
        return "listening"
    if "speaking" in text or "communicate" in text:
        return "speaking"
    if "reading" in text:
        return "reading"
    if "writing" in text or "print and digital media" in text:
        return "writing"
    if "literature" in text:
        return "literature"
    return None


def choose_topic_based_on_sk(root, sk_value):
    group = skill_group_from_sk(sk_value)
    priorities = {
        "listening": ["listening skills", "1 0", "1 1", "1 2", "1 3"],
        "speaking": ["speaking skills", "2 0", "2 1", "2 2", "2 3", "2 4"],
        "reading": ["reading skills", "3 0", "3 1", "3 2"],
        "writing": ["writing skills", "4 0", "4 1", "4 2"],
        "literature": ["literature in action", "5 0", "5 1", "5 2", "5 3"],
    }
    for needle in priorities.get(group, []):
        for item in collect_visible_option_buttons(root):
            if needle in item["norm"]:
                click_fast(item["button"], timeout=4000)
                log(f"Topic selected by SK fallback: {item['raw']!r}")
                return True
    return False


def select_topic_with_sk_fallback(page, topic_value, sk_value):
    topic_value = clean(topic_value)
    testid = "Tajuk-list-select"
    close_popup(page)
    opener = page.get_by_test_id(tid(page, testid)).first
    opener.wait_for(state="visible", timeout=10000)
    click_fast(opener)
    pause(page, 400)
    popup = get_popup(page)
    root = popup if popup else page

    if topic_value and choose_matching_option(root, topic_value, testid, min_fuzzy=0.60):
        close_popup(page)
        return True
    if topic_value and search_popup(page, root, extract_standard_code(topic_value) or topic_value):
        popup = get_popup(page)
        root = popup if popup else page
        if choose_matching_option(root, topic_value, testid, min_fuzzy=0.60):
            close_popup(page)
            return True
    if choose_topic_based_on_sk(root, sk_value):
        close_popup(page)
        return True
    visible = [item["raw"] for item in collect_visible_option_buttons(root)][:40]
    save_screenshot(page, "topic_failed")
    close_popup(page)
    raise RuntimeError(f"Could not select topic {topic_value!r}. Visible options: {visible!r}")


def select_sp(page, value, testid, field_name):
    value = clean(value)
    if not value:
        return True
    return select_list_option(page, testid, value, must_confirm=False, allow_search=True)


def parse_time(value, pick="first"):
    """Any time value -> (hour, minute) in 24h, or None. See textmatch.parse_time for everything it understands
    (7.40, 7:40, 7,40, 7h40, full-width digits, NBSP, 7.4, 1.20 = 13:20, 1:20pm, Excel fractions ...)."""
    return textmatch.parse_time(value, pick=pick, lenient=True)


def _time_forms(hour, minute):
    h12 = hour % 12 or 12
    forms = [f"{hour}:{minute:02d}", f"{hour:02d}:{minute:02d}", f"{hour}.{minute:02d}", f"{h12}:{minute:02d}", f"{h12}.{minute:02d}"]
    out = []
    for form in forms:
        if form not in out:
            out.append(form)
    return out


def _time_matches(page, root, requested_minutes, start_minutes):
    matches, seen = [], []
    for item in collect_all_options(page, root, max_steps=20):
        parsed = textmatch.parse_time(item["raw"], lenient=False)
        if parsed is None:
            continue
        seen.append(item["raw"])
        minutes = parsed[0] * 60 + parsed[1]
        if minutes == requested_minutes and (start_minutes is None or minutes > start_minutes):
            matches.append(item)
    return matches, seen


def select_time_option(page, testid, time_value, start_time_value=None, pick="first"):
    """Pick the dropdown entry that means exactly this time. Times are compared as numbers (7.40 == 7:40 == 07:40),
    never as text ('7.40' must not match '17.40'), and never guessed: if no entry matches the row is flagged
    NEEDS_REVIEW with the list of times the dropdown really offers."""
    requested = textmatch.parse_time(time_value, pick=pick, lenient=True)
    if requested is None:
        try:
            return select_list_option(page, testid, time_value, allow_search=True)
        except RuntimeError as error:
            raise NeedsReview(f"{testid}: cannot read {time_value!r} as a time. {error}")
    requested_minutes = requested[0] * 60 + requested[1]
    start = textmatch.parse_time(start_time_value, pick="first", lenient=True) if start_time_value is not None else None
    start_minutes = start[0] * 60 + start[1] if start else None

    close_popup(page)
    opener = page.get_by_test_id(tid(page, testid)).first
    opener.wait_for(state="visible", timeout=10000)
    click_fast(opener)
    pause(page, 400)
    popup = get_popup(page)
    root = popup if popup else page

    matches, seen = _time_matches(page, root, requested_minutes, start_minutes)
    if not matches:                       # the list may be filtered or lazy-loaded: type the time and look again
        for form in _time_forms(*requested):
            if search_popup(page, root, form, settle_ms=700):
                popup = get_popup(page)
                root = popup if popup else page
                matches, more = _time_matches(page, root, requested_minutes, start_minutes)
                seen = seen + [x for x in more if x not in seen]
                if matches:
                    break
    if matches:
        popup = get_popup(page)
        root = popup if popup else page
        if not click_option_text(page, root, matches[0]["raw"]):
            click_fast(matches[0]["button"], timeout=4000)
        pause(page, 300)
        close_popup(page)
        shown = clean(opener.inner_text(timeout=1500)) if opener.count() else ""
        shown_time = textmatch.parse_time(shown, lenient=False) if shown else None
        if shown_time is not None and shown_time != requested:
            log(f"WARNING {testid}: field now shows {shown!r}, expected {requested[0]:02d}:{requested[1]:02d}")
        log(f"{testid}: selected {matches[0]['raw']!r}")
        return True

    close_popup(page)
    if start_minutes is not None and requested_minutes <= start_minutes:
        raise NeedsReview(
            f"{testid}: EndTime {requested[0]:02d}:{requested[1]:02d} is not after StartTime "
            f"{start[0]:02d}:{start[1]:02d}. Check the Timetable row."
        )
    raise NeedsReview(
        f"{testid}: the dropdown has no time equal to {time_value!r} ({requested[0]:02d}:{requested[1]:02d}). "
        f"It offers: {seen[:25]!r}. Fix the time in the sheet, then clear Status."
    )


# ---------------------------------------------------------------------------
# Week list handling.
# The "week" is the ACADEMIC week written in the Lessons sheet (e.g. M12). It has nothing to do with the
# calendar date in the Timetable, so any date can be filed under any academic week.
# The teacher page lists every week and only draws the rows near the visible part. The list is sorted with
# BLANK rows first, so the M-weeks sit at the very bottom: the list must be scrolled (bottom first) before
# a week such as M43 or M12 can be found and clicked.
# ---------------------------------------------------------------------------
BUTTON_SELECTOR = "button:visible, [role='button']:visible"
ANY_WEEK_RE = re.compile(r"^\s*M\d+(?!\w)", re.I)

_SCROLL_JS = """
(mode) => {
  let moved = 0;
  for (const el of document.querySelectorAll('*')) {
    if (el.scrollHeight <= el.clientHeight + 20) continue;
    const overflow = getComputedStyle(el).overflowY;
    if (overflow !== 'auto' && overflow !== 'scroll') continue;
    const box = el.getBoundingClientRect();
    if (box.width < 50 || box.height < 50) continue;
    const before = el.scrollTop;
    el.scrollTop = mode === 'top' ? 0 : mode === 'bottom' ? el.scrollHeight : before + Math.max(300, el.clientHeight * 0.8);
    if (el.scrollTop !== before) moved++;
  }
  return moved;
}
"""


def normalize_week(value):
    """The app names weeks M1, M2 ... M41. Accept '12', '12.0', 'M12', 'm 12', 'Week 12' and return 'M12'."""
    text = clean(value)
    if not text:
        return ""
    match = re.fullmatch(r"(?:m|minggu|week|wk)?\s*0*(\d+)(?:\.0+)?", text, flags=re.I)
    if match:
        return f"M{int(match.group(1))}"
    return text


def week_pattern(week_value):
    """Matches a week button whose text STARTS with this week. 'M12' never matches 'M120' or 'M1'."""
    number = re.fullmatch(r"M(\d+)", normalize_week(week_value), flags=re.I)
    core = rf"M?{number.group(1)}" if number else re.escape(normalize_week(week_value))
    return re.compile(rf"^\s*{core}(?!\w)", re.I)


def week_buttons(page, pattern):
    return page.locator(BUTTON_SELECTOR).filter(has_text=pattern)


FORWARD_RE = re.compile(r"arrow|next|continue|open", re.I)   # exactly what the original bot pressed after saving
# Never press the 'Open File (LINK)' buttons inside the list, nor the MINGGU column header (that one only sorts).
SKIP_EXPAND_RE = re.compile(r"open file|^\s*MINGGU", re.I)


def expand_week_list(page):
    """The weeks list can stay hidden until an 'arrow' button is pressed. This is the same click the
    original bot made after saving (first button matching arrow|next|continue|open), except that the
    'Open File (LINK)' buttons and the MINGGU column header (a sort toggle) are never chosen."""
    try:
        button = page.get_by_role("button", name=FORWARD_RE).filter(has_not_text=SKIP_EXPAND_RE).first
        if button.count() and button.is_visible():
            label = clean(button.inner_text(timeout=1000) or button.get_attribute("aria-label") or "")
            click_fast(button)
            pause(page, 1200)
            log(f"Pressed {label!r} to show the week list")
            return True
    except Exception as error:
        log(f"Could not press the week-list arrow: {error}")
    return False


def week_names_summary(page):
    """How many week buttons exist in the page and which ones (for the log). Never raises."""
    try:
        texts = [clean(t)[:6] for t in week_buttons(page, ANY_WEEK_RE).all_inner_texts()]
    except Exception:
        texts = []
    if not texts:
        return "no week buttons in the page"
    return f"{len(texts)} week buttons in the page, from {texts[0]!r} to {texts[-1]!r}: {texts[:60]}"


def wait_for_week_list(page, timeout=12000):
    """Wait until at least one week button shows. A just-saved week can take a while to appear because
    AppSheet must sync first, so the wait is never shorter than WEEK_LIST_MIN_WAIT seconds (default 45),
    and Sync is pressed again every ~10 s (the panel is closed each time so it cannot cover the page).
    Returns True the moment a week button is visible, False only after the full wait."""
    try:
        floor = float(os.getenv("WEEK_LIST_MIN_WAIT") or 45)
    except ValueError:
        floor = 45.0
    total = max(timeout / 1000.0, floor) * (SLOW if SLOW > 1.0 else 1.0)
    start = now_seconds()
    deadline = start + total
    scrolled = False
    tried_expand = False
    last_sync = 0.0
    while now_seconds() < deadline:
        try:
            if week_buttons(page, ANY_WEEK_RE).count():
                return True
        except Exception:
            pass
        elapsed = now_seconds() - start
        if not scrolled and elapsed > 1.0:
            scrolled = True
            scroll_lists(page, "bottom")
            pause(page, 700)
            continue
        if not tried_expand and elapsed > 2.5:
            tried_expand = True
            expand_week_list(page)
            continue
        if tried_expand and elapsed > 6.0 and elapsed - last_sync >= 10.0:
            last_sync = elapsed       # the list can stay empty until AppSheet has synced the new week
            if try_sync_now(page):
                pause(page, 1500)
                close_sync_panel(page)
            scroll_lists(page, "bottom")
            pause(page, 700)
            continue
        pause(page, 300)
    return False


def scroll_lists(page, mode):
    """Scroll every scrollable panel on screen ('top', 'bottom' or 'down'). Returns how many actually moved."""
    try:
        return int(page.evaluate(_SCROLL_JS, mode) or 0)
    except Exception:
        return 0


def find_week_button(page, week_value, max_scrolls=40):
    """Return the visible button for this academic week, scrolling the list as needed. None if not found.
    Blank rows can fill the top of the list, so the very bottom is tried first, then the top, then a
    step-by-step scroll. The search only stops when the list truly stops moving."""
    pattern = week_pattern(week_value)
    matches = week_buttons(page, pattern)

    def current():
        try:
            if matches.count():
                button = matches.first
                if button.is_visible():
                    return button
        except Exception:
            pass
        return None

    found = current()
    if found is not None:
        return found

    for mode in ("bottom", "top"):
        scroll_lists(page, mode)
        pause(page, 700)
        found = current()
        if found is not None:
            return found

    last_signature, stagnant = None, 0
    for _ in range(max_scrolls):
        moved = scroll_lists(page, "down")
        if not moved:
            try:  # fallback for lists that only react to a real mouse wheel
                page.mouse.move(700, 600)
                page.mouse.wheel(0, 700)
            except Exception:
                pass
        pause(page, 450)
        found = current()
        if found is not None:
            return found
        try:
            texts = week_buttons(page, ANY_WEEK_RE).all_inner_texts()
        except Exception:
            texts = []
        signature = (len(texts), texts[0] if texts else "", texts[-1] if texts else "")
        if moved or signature != last_signature:   # still scrolling or changing = not at the end yet
            stagnant = 0
        else:
            stagnant += 1
        last_signature = signature
        if stagnant >= 4:  # the list stopped moving and changing: we reached the end
            break
    return None


def open_week_and_start_form(page, week_button, week_value):
    """Click the week, then 'Catat eRPH Anda' / 'Create RPH', and wait for the form."""
    try:
        clicked_name = clean(week_button.inner_text(timeout=1000))[:80]
    except Exception:
        clicked_name = "?"
    close_sync_panel(page)      # the greyed 'Sync status' sheet blocks clicks on the page behind it
    click_fast(week_button)
    pause(page, 900)
    log(f"Clicked week button {clicked_name!r}. Screen now starts: {page_header(page)}")
    debug_step(page, "week_page")

    create_button = page.get_by_role("button", name=re.compile(r"Catat eRPH Anda|Create RPH", re.I)).first
    try:
        try:
            create_button.wait_for(state="visible", timeout=6000)
        except PlaywrightTimeoutError:
            # First click did not open the week (panel or a slow sync in the way): close it and click once more.
            close_sync_panel(page)
            click_fast(week_button)
            pause(page, 1200)
            create_button.wait_for(state="visible", timeout=10000)
    except PlaywrightTimeoutError:
        save_screenshot(page, f"create_button_missing_{week_value}")
        raise RuntimeError(
            f"Opened week {week_value!r} but the Create RPH button was not found. "
            f"Buttons on screen: {visible_button_names(page)}"
        )
    click_fast(create_button)
    if not wait_for_create_rph_form(page, timeout=15000):
        raise RuntimeError(f"The RPH form did not appear for week {week_value!r}.")
    debug_step(page, "rph_form")


def select_week_and_open_final_form(page, week_value):
    """Add a new academic week, save it, then open that week and its RPH form."""
    week_value = normalize_week(week_value)
    if not week_value:
        raise RuntimeError("Week is blank in the Lessons sheet.")

    week_selector = None
    for testid in WEEK_FIELD_TESTIDS:
        candidate = page.get_by_test_id(tid(page, testid)).first
        try:
            if candidate.count() and candidate.is_visible():
                week_selector = candidate
                break
        except Exception:
            pass
    if week_selector is None:
        raise RuntimeError("MINGGU selector was not found.")

    click_fast(week_selector)
    pause(page, 350)
    popup = get_popup(page)
    if popup is None:
        raise RuntimeError("MINGGU popup was not found.")
    if not search_popup(page, popup, week_value, settle_ms=600):
        raise RuntimeError("MINGGU search box was not found.")

    popup = get_popup(page)
    root = popup if popup else page
    if not choose_matching_option(root, week_value, "MINGGU-list-select", min_fuzzy=1.0):
        visible = [item["raw"] for item in collect_visible_option_buttons(root)][:40]
        save_screenshot(page, f"week_{week_value}")
        close_popup(page)
        raise RuntimeError(f"Could not select week {week_value!r}. Visible options: {visible!r}")
    pause(page, 500)
    debug_step(page, "week_selected")

    save_btn = page.get_by_test_id("footer-button-save").first
    save_btn.wait_for(state="visible", timeout=10000)
    click_fast(save_btn)
    wait_after_save(page)
    debug_step(page, "after_week_save")

    # The week form must be gone before we look for the week button. If it is still open, the save was
    # refused (for example the week already exists), so cancel it and open the existing week instead.
    if not wait_for_week_form_closed(page, timeout=10000):
        log(f"The week form is still open after Save (week {week_value!r} may already exist); cancelling it.")
        save_screenshot(page, f"week_form_stuck_{week_value}")
        cancel_open_form(page)
        if not wait_for_week_form_closed(page, timeout=6000):
            raise RuntimeError(
                f"The week form stayed open after Save and could not be cancelled. "
                f"Buttons on screen: {visible_button_names(page)}"
            )

    wait_for_week_list(page, timeout=14000)
    log(f"After saving: {week_names_summary(page)}")
    debug_step(page, "week_list")

    week_button = find_week_button(page, week_value)
    if week_button is None:
        save_screenshot(page, f"week_button_missing_{week_value}")
        raise RuntimeError(
            f"After saving, week {week_value!r} was not found in the week list even after scrolling. "
            f"{week_names_summary(page)}. Buttons on screen: {visible_button_names(page)}"
        )

    open_week_and_start_form(page, week_button, week_value)


def open_existing_week(page, week_value):
    """If this academic week already has an entry (made by an earlier row or run), open it instead of
    adding the week again. Returns False, without touching anything, if the week is not in the list."""
    week_value = normalize_week(week_value)
    if not week_value:
        return False
    wait_for_week_list(page, timeout=8000)
    button = find_week_button(page, week_value, max_scrolls=40)
    if button is None:
        log(f"No existing {week_value!r} entry yet ({week_names_summary(page)}); it will be added.")
        return False
    open_week_and_start_form(page, button, week_value)
    log(f"Opened existing week {week_value!r}")
    return True


def click_save(page):
    button = page.get_by_test_id("footer-button-save").first
    button.wait_for(state="visible", timeout=10000)
    click_fast(button)
    wait_after_save(page)
    log("RPH saved")
    if DEBUG_SCREENSHOTS:  # off by default; shows what the app displays right after each save
        save_screenshot(page, f"saved_{int(time.time())}")


def start_next_rph(page):
    wait_after_save(page)
    candidates = [
        page.get_by_role("button", name=re.compile(r"Catat eRPH Anda", re.I)).first,
        page.get_by_role("button", name=re.compile(r"Create RPH", re.I)).first,
        page.get_by_role("button", name=re.compile(r"Tambah.*RPH|New.*RPH", re.I)).first,
        page.get_by_role("button", name="Add", exact=True).first,
    ]
    last_error = None
    for candidate in candidates:
        try:
            if candidate.count() == 0 or not candidate.is_visible():
                continue
            click_fast(candidate)
            if wait_for_create_rph_form(page, timeout=12000):
                log("Opened next Create RPH form")
                return
        except Exception as error:
            last_error = error
    raise RuntimeError(f"Could not start the next RPH. Last error: {last_error}")


_AI_CACHE = {}
_AI_LAST = {"model": ""}


def ai_status_line():
    if not ai_cascade.enabled():
        return ("AI matching: OFF (set GEMINI_API_KEY and/or OPENROUTER_API_KEY to turn it on; both have free tiers). "
                "The old AI_API_KEY + AI_MODEL + AI_BASE_URL trio still works too.")
    names = [f"{c['provider']}/{c['model']}" for c in ai_cascade.build_candidates()]
    shown = ", ".join(names[:4]) + (f" (+{len(names) - 4} more)" if len(names) > 4 else "")
    return f"AI matching: ON, automatic free-model cascade. Candidates: {shown or 'none found right now'}"


def ai_choose_option(field_name, wanted, context, option_texts):
    """Optional: ask a free language model which dropdown option fits best. The model is chosen and replaced
    automatically (see ai_cascade.py). Returns (index or None, short status text) for the log and Message column."""
    if not ai_cascade.enabled():
        return None, ""  # AI is off; nothing to report
    if not option_texts:
        return None, "AI not asked: no options"
    shown = [clean(text)[:200] for text in option_texts[:60]]
    cache_key = (field_name, clean(wanted).lower(), tuple(shown))
    if cache_key in _AI_CACHE:
        log(f"AI answer reused for {field_name} {wanted!r}")
        return _AI_CACHE[cache_key]
    numbered = "\n".join(f"{i}. {text}" for i, text in enumerate(shown, start=1))
    prompt = (
        "You are helping fill a Malaysian secondary-school lesson plan (eRPH, KSSM curriculum).\n"
        f"Field: {field_name}\n"
        f"What the teacher wrote: {wanted or '(blank)'}\n"
        f"Lesson context: {clean(context)[:800] or '(none)'}\n\n"
        f"Dropdown options:\n{numbered}\n\n"
        "Reply with ONLY the number of the option that means the same thing as the teacher's text "
        "(or, if the text is blank, the best fit for the lesson context). "
        "Reply NONE if no option is a genuinely good fit. Do not guess."
    )
    log(f"AI asked: {field_name} {wanted!r} against {len(shown)} options")
    try:
        answer, model = ai_cascade.ask(prompt, max_tokens=256, prefer="lite", log=log)
    except ai_cascade.AllModelsFailed as error:
        log(f"AI matching skipped for {field_name}: {error}")
        return None, f"AI unavailable: {str(error)[:60]}"
    _AI_LAST["model"] = model
    log(f"AI ({model}) replied for {field_name}: {answer[:60]!r}")
    if "NONE" in answer.upper():
        _AI_CACHE[cache_key] = (None, f"AI checked {len(shown)} options: no good fit")
        return _AI_CACHE[cache_key]
    match = re.search(r"\d+", answer)
    if not match:
        return None, f"AI reply unclear: {answer[:30]!r}"
    index = int(match.group(0)) - 1
    if 0 <= index < len(shown):
        _AI_CACHE[cache_key] = (index, "")
        return _AI_CACHE[cache_key]
    return None, "AI picked an invalid number"


def pick_any_option(page, testid, wanted, field_name, notes, context=""):
    """When the sure match fails or the cell is blank, decide in this order (each pick is recorded in the Message
    column with how sure it was):
      1) code / exact / high-confidence text match
      2) the AI's choice (free cascade), asked about a SHORT list of the most similar options when text is close
      3) a medium-confidence text match            -> flagged [CHECK]
      4) the 'teacher to select' placeholder       -> flagged [CHECK]
      5) last resort: the best-looking option, else a random one -> flagged [GUESSED] (ALLOW_GUESS=0 -> NEEDS_REVIEW)"""
    wanted = clean(wanted)
    close_popup(page)
    opener = page.get_by_test_id(tid(page, testid)).first
    opener.wait_for(state="visible", timeout=10000)
    click_fast(opener)
    pause(page, 400)
    popup = get_popup(page)
    root = popup if popup else page
    options = collect_all_options(page, root)
    if not options:
        close_popup(page)
        raise RuntimeError(f"{field_name}: the dropdown has no options to pick from.")

    placeholders = [item for item in options if PLACEHOLDER_RE.search(item["raw"])]
    real = [item for item in options if not PLACEHOLDER_RE.search(item["raw"])]

    # "Fact or Fiction (Part 2/3)" should match "Fact or Fiction": ignore the "(Part n/m)" label when scoring.
    wanted_scored = re.sub(r"\(\s*part\s*\d+\s*(?:/|of)\s*\d+\s*\)", "", wanted, flags=re.I).strip() or wanted
    decision = textmatch.decide(wanted_scored, real) if wanted_scored else textmatch.Decision(None, "none", 0.0, 0.0, [])
    confidence = decision.confidence

    chosen, how, flag, ai_status = None, "", "", ""
    if wanted_scored and confidence in ("code", "exact", "contains", "high") and decision.option is not None:
        chosen, how = decision.option, f"{confidence} match {decision.score:.0%}"
    if chosen is None and real:
        if wanted_scored and confidence == "medium":
            pool = [item for _score, item in decision.candidates[:6]]          # confirm among the close ones only
        elif wanted_scored:
            pool = [item for _score, item in textmatch_sorted(wanted_scored, real)]   # most similar first (AI sees 60)
        else:
            pool = real
        index, ai_status = ai_choose_option(field_name, wanted_scored, context, [item["raw"] for item in pool])
        if index is not None:
            chosen, how = pool[index], f"AI match via {_AI_LAST['model'] or 'model'}"
            if confidence == "medium" and decision.option is not None and pool[index] is not decision.option:
                flag = "CHECK"           # the AI and the text disagree: a person should look
    suffix = f"; {ai_status}" if ai_status else ""
    if chosen is None and confidence == "medium" and decision.option is not None:
        chosen, how, flag = decision.option, f"medium text match {decision.score:.0%}{suffix}", "CHECK"
    if chosen is None and confidence == "ambiguous" and decision.option is not None and decision.score >= 0.5:
        chosen, how, flag = decision.option, f"close call {decision.score:.0%} (runner-up {decision.score - decision.margin:.0%}){suffix}", "CHECK"
    if chosen is None and placeholders:
        chosen, how, flag = placeholders[0], f"no confident match, teacher to select{suffix}", "CHECK"
    if chosen is None:
        if not ALLOW_GUESS:
            close_popup(page)
            raise NeedsReview(
                f"{field_name}: no safe match for {wanted or '(empty)'!r}{suffix}. "
                "Nothing was saved for this slot; fix the cell, then clear Status to retry."
            )
        flag = "GUESSED"
        if decision.candidates and decision.candidates[0][0] >= 0.15:
            chosen, how = decision.candidates[0][1], f"best-looking option {decision.candidates[0][0]:.0%}{suffix}"
        else:
            chosen, how = random.choice(real or options), f"random pick, nothing similar{suffix}"

    popup = get_popup(page)
    root = popup if popup else page
    if not click_option_text(page, root, chosen["raw"]):
        click_fast(chosen["button"], timeout=4000)
    pause(page, 350)
    close_popup(page)
    warning = verify_field_shows(page, testid, chosen["raw"])
    note = f"{'[' + flag + '] ' if flag else ''}{field_name}: {wanted or '(empty)'!r} -> {chosen['raw']!r} ({how})"
    if warning:
        note += f" | {warning}"
        flag = flag or "CHECK"
    notes.append(note)
    log(f"AUTO-PICKED {note}")
    return True


def textmatch_sorted(expected, options):
    """[(score, option)] best first, for options that all have a 'raw' text."""
    return sorted(((textmatch.similarity(expected, o["raw"]), o) for o in options), key=lambda x: -x[0])


def select_with_fallback(page, testid, value, field_name, notes, optional=False, context=""):
    """Normal selection first; if the cell is empty or has no match, auto-pick from the dropdown.
    optional=True leaves an empty cell empty (used for SK2 / SP2)."""
    value = clean(value)
    if not value and optional:
        return True
    if value:
        try:
            return select_list_option(page, testid, value, allow_search=True)
        except Exception:
            log(f"{field_name}: no match for {value!r}; picking the closest option instead.")
    return pick_any_option(page, testid, value, field_name, notes, context)


def type_topic(page, topic_value):
    """Some forms (ENGLISH / ENGLISH 2027) let the teacher type the topic: type it in the THEME box and press
    the "Use '<text>'" row. An existing option that matches exactly is still chosen as before."""
    topic_value = clean(topic_value)
    if not topic_value:
        return False
    close_popup(page)
    opener = page.get_by_test_id(tid(page, "Tajuk-list-select")).first
    opener.wait_for(state="visible", timeout=10000)
    click_fast(opener)
    pause(page, 400)
    popup = get_popup(page)
    root = popup if popup else page
    if not search_popup(page, root, topic_value):
        close_popup(page)
        return False
    popup = get_popup(page)
    root = popup if popup else page
    if choose_matching_option(root, topic_value, "Topic", min_fuzzy=0.95):
        close_popup(page)
        return True
    use_row = root.get_by_text(re.compile(r"^\s*Use\s+['\u2018\u201c\"]", re.I)).first
    try:
        use_row.wait_for(state="visible", timeout=3000)
    except Exception:
        close_popup(page)
        return False
    click_fast(use_row, timeout=4000)
    log(f"Topic typed in: {topic_value!r}")
    close_popup(page)
    return True


def select_topic_with_fallback(page, topic_value, sk_value, notes, context=""):
    try:
        if type_topic(page, topic_value):
            return True
    except Exception as error:
        log(f"Topic typing did not work ({clean(str(error))[:100]}); trying the list instead.")
    try:
        return select_topic_with_sk_fallback(page, topic_value, sk_value)
    except Exception:
        log(f"Topic: no match for {clean(topic_value)!r}; picking the closest option instead.")
        return pick_any_option(page, "Tajuk-list-select", topic_value, "Topic", notes, context)


def fill_erph_form(page, timetable, lesson):
    notes = []  # records every value the bot had to choose on its own
    close_popup(page)
    log(f"Filling SlotID={clean(timetable.get('SlotID'))}")

    # The subject comes first: it decides the form layout and which Form / class / topic lists are offered.
    # Form 1 uses "ENGLISH 2027" (its own layout); Forms 2-5 use the old-style "ENGLISH".
    select_subject(page, subject_for_form(lesson.get("Subject", "English"), timetable.get("Form")))

    log(f"Tarikh to enter: {timetable.get('Date')} (academic week {clean(lesson.get('Week'))})")
    fill_textbox(page, re.compile(r"^(Tarikh|Date)\b", re.I), timetable.get("Date"))
    select_time_option(page, "Masa Mula-list-select", timetable.get("StartTime"))
    select_time_option(
        page,
        "Masa Tamat-list-select",
        timetable.get("EndTime"),
        start_time_value=timetable.get("StartTime"),
        pick="last",
    )
    select_list_option(page, "TINGKATAN-list-select", timetable.get("Form"))
    for class_name in sheet_v2.split_classes(timetable.get("ClassName")):
        select_list_option(page, "Nama Kelas-list-select", class_name)

    context = (
        f"Subject: {clean(lesson.get('Subject'))}. Form: {clean(timetable.get('Form'))}. "
        f"Topic: {clean(lesson.get('Topic'))}. SK: {clean(lesson.get('SK'))}. "
        f"Objective: {clean(lesson.get('Objective'))}. Activities: {clean(lesson.get('Activities'))[:500]}"
    )
    select_topic_with_fallback(page, lesson.get("Topic"), lesson.get("SK"), notes, context)

    # Topic, SK and SP are always filled (auto-picked if blank or unmatched).
    # SK2 and SP2 may stay empty; if they have a value that does not match, the closest is used.
    select_with_fallback(page, "SK-list-select", lesson.get("SK"), "SK", notes, context=context)
    select_with_fallback(page, "SP-list-select", lesson.get("SP"), "SP", notes, context=context)
    for second, label in (("SK2-list-select", "SK2"), ("SP2-list-select", "SP2")):
        # The newer form layouts have no second standard; only fill it where the field exists.
        if not page.get_by_test_id(tid(page, second)).count():
            continue
        select_with_fallback(page, second, lesson.get(label), label, notes, optional=True, context=context)

    fill_textbox(page, "Objektif", lesson.get("Objective"), multiline=True)
    fill_textbox(page, "Kriteria Kejayaan", lesson.get("SuccessCriteria"), multiline=True)
    fill_textbox(page, "Aktiviti PdPC", lesson.get("Activities"), multiline=True)
    fill_textbox(page, "Refleksi", lesson.get("Reflection"), multiline=True)

    language = clean(lesson.get("Language"))
    if language:
        select_list_option(page, "Pilih Bahasa-list-select", language)
    log("Form filled successfully")
    return notes


def with_retries(action, attempts=3, base_wait=4.0, what="step"):
    """Run `action`; on a transient error wait (4s, 8s, ...) and try again. Login/review errors are never retried."""
    last = None
    for number in range(1, attempts + 1):
        try:
            return action()
        except (NeedsReview, LoginRequired):
            raise
        except Exception as error:
            last = error
            if number < attempts:
                wait = base_wait * (2 ** (number - 1)) + random.uniform(0, 1.5)
                log(f"{what} failed ({clean(str(error))[:120]}); retry {number}/{attempts - 1} in {wait:.0f}s")
                time.sleep(wait)
    raise last


def write_step_summary(lines):
    """Show the result on the GitHub run page (free, no extra service)."""
    path = os.getenv("GITHUB_STEP_SUMMARY")
    if not path:
        return
    try:
        with open(path, "a", encoding="utf-8") as handle:
            handle.write("\n".join(lines) + "\n")
    except Exception:
        pass


def main():
    jobs = load_jobs()
    if not jobs:
        return
    failed = 0
    review = 0
    done_count = 0
    sync_failed = False
    login_lost = False
    saved_slots = []        # (slot_id, message): Save pressed, sync not yet confirmed
    log(f"Bot version {BOT_VERSION} | max sync wait {CI_EXTRA_SYNC_MS // 1000}s | slow factor {SLOW} | "
        f"debug screenshots {'ON' if DEBUG_SCREENSHOTS else 'OFF'}")
    log(ai_status_line())
    with sync_playwright() as playwright:
        context = None
        try:
            context = launch_context(playwright)
            page = get_working_page(context)
            set_timeouts(page)

            if FIRST_RUN_LOGIN:
                page.goto(APP_URL, wait_until="domcontentloaded", timeout=NAV_TIMEOUT)
                input("Log in manually in Chrome, then press ENTER here to close the test run...")
                return

            with_retries(lambda: go_to_teacher_page(page), what="Opening the teacher page")

            total = len(jobs)
            needs_full_start = True     # True = the next row must open its academic week from the teacher page
            current_week = None         # academic week whose RPH form we are currently working in
            at_teacher_page = True
            fail_streak = 0
            for index, (timetable, lesson) in enumerate(jobs, start=1):
                slot_id = clean(timetable.get("SlotID"))
                lesson_id = clean(timetable.get("SelectedLessonID"))
                week = normalize_week(lesson.get("Week"))
                log("=" * 72)
                log(f"PROCESSING {index}/{total}: SlotID={slot_id}, LessonID={lesson_id}, Week={week!r}")
                saved_clicked = False
                row_attempt = 0
                try:
                    while True:
                        saved_clicked = False
                        try:
                            # A different academic week needs its own entry, whatever the date is.
                            if not needs_full_start and week != current_week:
                                log(f"Academic week changes {current_week!r} -> {week!r}; returning to the teacher page.")
                                try_sync_now(page)
                                pause(page, 3000)
                                with_retries(lambda: go_to_teacher_page(page), what="Opening the teacher page")
                                at_teacher_page = True
                                needs_full_start = True

                            if needs_full_start:
                                if not at_teacher_page:
                                    with_retries(lambda: go_to_teacher_page(page), what="Opening the teacher page")
                                    at_teacher_page = True
                                if not open_existing_week(page, week):
                                    click_add(page)
                                    select_week_and_open_final_form(page, week)
                                at_teacher_page = False
                                needs_full_start = False
                                current_week = week
                            else:
                                start_next_rph(page)

                            notes = fill_erph_form(page, timetable, lesson)
                            if DEBUG_MODE:
                                input("Review the completed form, then press ENTER to save...")
                            saved_clicked = True      # from here on a failure is ambiguous: the record may exist
                            click_save(page)
                            break
                        except (NeedsReview, LoginRequired):
                            raise
                        except Exception as error:
                            if saved_clicked or row_attempt >= ROW_RETRIES:
                                raise
                            # Failed BEFORE Save: nothing was created, so a clean second attempt is safe.
                            row_attempt += 1
                            log(f"Row failed before Save ({clean(str(error))[:160]}); clean retry {row_attempt}/{ROW_RETRIES}.")
                            save_screenshot(page, f"retry_{slot_id}")
                            close_popup(page)
                            needs_full_start = True
                            current_week = None
                            at_teacher_page = False
                            time.sleep(5)
                            with_retries(lambda: go_to_teacher_page(page), what="Re-opening the teacher page")
                            at_teacher_page = True

                    done_message = "Submitted"
                    if any(n.startswith("[GUESSED]") for n in notes):
                        done_message = "Submitted - CHECK: contains GUESSED picks"
                    elif any(n.startswith("[CHECK]") or "VERIFY" in n for n in notes):
                        done_message = "Submitted - CHECK picks"
                    if notes:
                        done_message += " | AUTO-PICKED: " + " ; ".join(notes)
                    update_timetable_status(slot_id, STATUS_SAVED, done_message + " | waiting for sync")
                    saved_slots.append((slot_id, done_message))
                    done_count += 1
                    fail_streak = 0
                    pause(page, 800)
                except LoginRequired as error:
                    log(f"STOPPING: {error}")
                    login_lost = True
                    break
                except NeedsReview as error:
                    message = clean(str(error))
                    log(f"NEEDS REVIEW SlotID={slot_id}: {message}")
                    review += 1
                    save_screenshot(page, f"review_{slot_id}")
                    update_timetable_status(slot_id, STATUS_REVIEW, message)
                    close_popup(page)
                    cancel_open_form(page)
                    needs_full_start = True
                    current_week = None
                    at_teacher_page = False
                    try:
                        go_to_teacher_page(page)
                        at_teacher_page = True
                    except LoginRequired as login_error:
                        log(f"STOPPING: {login_error}")
                        login_lost = True
                        break
                    except Exception as recover_error:
                        log(f"Recovery after review did not complete: {recover_error}")
                    continue
                except Exception as error:
                    message = clean(str(error))
                    log(f"FAILED SlotID={slot_id}: {message}")
                    log(f"PAGE: {page_header(page)} | BUTTONS: {visible_button_names(page)}")
                    save_screenshot(page, f"failed_{slot_id}")
                    if saved_clicked:
                        # Save was pressed but the outcome is unknown. Re-running could create a duplicate,
                        # so a person checks first.
                        review += 1
                        update_timetable_status(
                            slot_id, STATUS_REVIEW,
                            "Save was pressed but the result is unclear; check eRPH, then clear Status to retry. " + message,
                        )
                    else:
                        failed += 1
                        fail_streak += 1
                        update_timetable_status(slot_id, STATUS_FAILED, message)
                    close_popup(page)
                    needs_full_start = True
                    current_week = None
                    at_teacher_page = False
                    try:  # go back to the teacher screen so the next row starts clean
                        go_to_teacher_page(page)
                        at_teacher_page = True
                    except LoginRequired as login_error:
                        log(f"STOPPING: {login_error}")
                        login_lost = True
                        break
                    except Exception as recover_error:
                        log(f"Recovery after failure did not complete: {recover_error}")
                    if fail_streak >= MAX_FAIL_STREAK:
                        log(f"STOPPING: {fail_streak} rows failed in a row. Remaining rows were left untouched.")
                        break
                    continue

            # Placed outside the 'for' loop: runs once all rows are processed
            log("=" * 72)
            if not saved_slots:
                log("No row was saved; skipping the final sync wait.")
            else:
                log(f"{len(saved_slots)} row(s) saved. Allowing 5s initial buffer for AppSheet sync...")
                pause(page, 5000)
                if IS_CI:
                    try_sync_now(page)
                    save_screenshot(page, "final_state")  # shows what the app looked like at the end
                    if CI_EXTRA_SYNC_MS > 0:               # SYNC_WAIT_SECONDS=0 skips this wait
                        synced = wait_for_sync(page, CI_EXTRA_SYNC_MS)
                        if not synced:
                            save_screenshot(page, "sync_failed_state")
                    else:
                        synced = True
                else:
                    input("Browser is kept open for syncing. Verify data, then press ENTER to close Chrome...")
                    synced = True
                # Only now are the rows really done. Until sync is confirmed they stay retryable.
                for slot_id, message in saved_slots:
                    if synced:
                        update_timetable_status(slot_id, STATUS_DONE, message + " | sync confirmed")
                    else:
                        update_timetable_status(
                            slot_id, STATUS_UNSYNCED,
                            "Saved on screen but AppSheet did not confirm sync; will be retried next run. "
                            "If unsure, check eRPH first. " + message,
                        )
                if not synced:
                    sync_failed = True
                    log("ERROR: AppSheet did not finish syncing. These rows are marked UNSYNCED and will be retried.")
            if failed:
                log(f"{failed} row(s) FAILED. See the Message column in Timetable.")
            if review:
                log(f"{review} row(s) need a person to look (NEEDS_REVIEW). See the Message column in Timetable.")
            log(ai_cascade.summary())
            write_step_summary([
                "### eRPH run",
                f"- Saved and confirmed: **{0 if sync_failed else len(saved_slots)}**",
                f"- Saved, sync unconfirmed (UNSYNCED, auto-retry): **{len(saved_slots) if sync_failed else 0}**",
                f"- Failed (auto-retry): **{failed}**",
                f"- Needs review (skipped until you clear Status): **{review}**",
                f"- {ai_cascade.summary()}",
                "- Login expired: **YES, re-run save_login.py**" if login_lost else "- Login: OK",
            ])
            if login_lost:
                sys.exit(2)
            if failed or sync_failed:
                sys.exit(1)

        except PlaywrightTimeoutError as error:
            log(f"PLAYWRIGHT TIMEOUT: {error}")
            raise
        finally:
            if context:
                context.close()


if __name__ == "__main__":
    main()
