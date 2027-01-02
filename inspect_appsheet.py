"""Re-inspect AppSheet: read every dropdown of the eRPH form and update the sheet.

READ ONLY. It opens an existing week, opens the "Catat eRPH Anda" form, reads dropdown lists and presses
Cancel. It never presses Save, so it cannot create or change any record in AppSheet.

On your computer (shows Chrome, asks you to sign in first):
    python inspect_appsheet.py --login
On GitHub: the workflow 'Re-inspect AppSheet' (uses the saved login; if it expired the sheet shows LOGIN REQUIRED).

Options:
    --forms 1,2,3,4,5   which Tingkatan to walk (default 1-5)
    --subject ENGLISH   subject to walk (default ENGLISH; Form 1 is mapped to ENGLISH 2027 automatically)
    --week M1           an academic week that already exists in the teacher profile (default: tries M1..M19)
    --dry-run           read and print, write nothing to the sheet
"""
import argparse
import os
import re
import sys
from datetime import datetime

import erph_bot as bot
import sheet_v2
from playwright.sync_api import sync_playwright

TESTIDS = {
    "Masa Mula": "Masa Mula-list-select",
    "Masa Tamat": "Masa Tamat-list-select",
    "Nama Kelas": "Nama Kelas-list-select",
    "Pilih Bahasa": "Pilih Bahasa-list-select",
    "Tingkatan": "TINGKATAN-list-select",
    "Tema/Bidang/Tajuk": "Tajuk-list-select",
    "SK": "SK-list-select",
    "SP": "SP-list-select",
}
UI_WORDS = {"done", "clear", "cancel", "select all", "search", "ok", "close", "save", "deselect all"}
CODE_RE = re.compile(r"^\s*(\d+(?:\.\d+)+)\s*(.*)$", re.S)


def read_dropdown(page, testid):
    """Open a dropdown, read every option (scrolls through long lists), close it. Selects nothing."""
    bot.close_popup(page)
    opener = page.get_by_test_id(bot.tid(page, testid)).first
    opener.wait_for(state="visible", timeout=10000)
    bot.click_fast(opener)
    bot.pause(page, 500)
    popup = bot.get_popup(page)
    root = popup if popup else page
    items = bot.collect_all_options(page, root)
    options = [i["raw"] for i in items if i["raw"].strip().lower() not in UI_WORDS]
    bot.close_popup(page)
    bot.pause(page, 300)
    return options


def _visible(page, testid, timeout=4000):
    try:
        page.get_by_test_id(bot.tid(page, testid)).first.wait_for(state="visible", timeout=timeout)
        return True
    except Exception:
        return False


def open_form(page, week):
    """Open the RPH form from one week. Looks for that week once (M1 unless --week is given); if the teacher
    profile has no such week yet, adds it exactly like the real bot does (an empty week entry), so the form can
    open. Nothing is saved from the RPH form itself: crawl() cancels it at the end."""
    bot.go_to_teacher_page(page)
    name = week or "M1"
    if bot.open_existing_week(page, name):
        return name
    bot.log(f"Week {name!r} does not exist yet; adding it so the form can be opened.")
    bot.click_add(page)
    bot.select_week_and_open_final_form(page, name)
    return name


def dump_ids(page, tag):
    """Write the data-testid values on screen (no field values) so a new form layout can be mapped."""
    try:
        ids = page.evaluate("Array.from(document.querySelectorAll('[data-testid]')).filter(e=>e.offsetParent).map(e=>e.getAttribute('data-testid'))")
        os.makedirs("artifacts", exist_ok=True)
        with open(f"artifacts/ids_{tag}.txt", "w", encoding="utf-8") as handle:
            handle.write("\n".join(sorted(set(ids))))
    except Exception:
        pass


def crawl(page, forms, subject, week):
    rows, scopes = [], set()
    fails = []

    def add(field, tingkatan, subj, parent, options):
        for opt in options:
            rows.append((field, tingkatan, subj, parent, opt))
        scopes.add((field, tingkatan, subj, parent))

    used = open_form(page, week)
    bot.log(f"Form opened from week {used!r}.")
    # The form layout (and the Tingkatan list) depends on the subject, so choose it before reading anything.
    try:
        bot.select_subject(page, bot.subject_for_form(subject, forms[0] if forms else "1"))
    except Exception as error:
        fails.append(f"Subject {subject!r}: {error}")
    for field in ("Masa Mula", "Masa Tamat", "Nama Kelas", "Pilih Bahasa"):
        try:
            add(field, "*", "*", "", read_dropdown(page, TESTIDS[field]))
        except Exception as error:
            fails.append(f"{field}: {error}")
    try:
        add("Tingkatan", "*", "*", "", read_dropdown(page, TESTIDS["Tingkatan"]))
    except Exception as error:
        fails.append(f"Tingkatan: {error}")

    for form in forms:
        try:
            bot.select_subject(page, bot.subject_for_form(subject, form))   # Form 1 = ENGLISH 2027, others = ENGLISH
            bot.select_list_option(page, TESTIDS["Tingkatan"], form)
            add("Tema/Bidang/Tajuk", form, subject, "", read_dropdown(page, TESTIDS["Tema/Bidang/Tajuk"]))
            sk_list = read_dropdown(page, TESTIDS["SK"])
            add("SK", form, subject, "", sk_list)
        except Exception as error:
            fails.append(f"Form {form}: {error}")
            dump_ids(page, f"form{form}")
            continue
        for sk in sk_list:
            try:
                bot.select_list_option(page, TESTIDS["SK"], sk)
                if not _visible(page, TESTIDS["SP"]):
                    add("SP", form, subject, sk, [])      # this SK has no learning standards (e.g. the grammar placeholder)
                    bot.log(f"No SP list for SK {sk[:50]!r}; recorded as empty.")
                    continue
                add("SP", form, subject, sk, read_dropdown(page, TESTIDS["SP"]))
            except Exception as error:
                fails.append(f"Form {form}, SK {sk[:40]!r}: {error}")
    try:
        bot.cancel_open_form(page)      # discard the form; nothing was saved
    except Exception:
        pass
    return rows, scopes, fails


def curriculum_rows(rows, today):
    """Dropdown options -> Curriculum rows in the web app's schema (Text keeps the code, as the dropdown shows it)."""
    out = []
    for field, form, subj, parent, opt in rows:
        if field not in ("SK", "SP"):
            continue
        m = CODE_RE.match(opt)
        if not m:
            continue                    # e.g. the grammar placeholder: no standard code, so no Curriculum row
        code = m.group(1)
        out.append({
            "Form": form, "Subject": subj, "Type": field, "Code": code, "Text": opt,
            "ParentSK": ".".join(code.split(".")[:2]) if field == "SP" else "",
            "SourceDoc": f"AppSheet dropdown, inspected {today}", "Status": "Approved", "Verified": "Y",
        })
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--login", action="store_true", help="open Chrome so you can sign in first (on your computer)")
    ap.add_argument("--forms", default="1,2,3,4,5")
    ap.add_argument("--subject", default="ENGLISH")
    ap.add_argument("--week", default="")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    forms = [f.strip() for f in args.forms.split(",") if f.strip()]
    write = sheet_v2.enabled() and not args.dry_run
    today = datetime.now(sheet_v2.MY_TZ).strftime("%Y-%m-%d")
    stamp = sheet_v2.now_text()

    if args.login and not bot.IS_CI:
        import save_login
        save_login.sign_in()
    if write:
        sheet_v2.set_status(started=stamp, result="RUNNING", finished="")

    try:
        with sync_playwright() as p:
            context = bot.launch_context(p)
            try:
                page = bot.get_working_page(context)
                bot.set_timeouts(page)
                rows, scopes, fails = crawl(page, forms, args.subject, args.week)
            finally:
                context.close()
    except bot.LoginRequired:
        print("LOGIN REQUIRED: the saved AppSheet session has expired. Run: python inspect_appsheet.py --login")
        if write:
            sheet_v2.set_status(result="LOGIN REQUIRED", finished=sheet_v2.now_text())
        return 2
    except Exception as error:
        print(f"INSPECTION FAILED: {error}")
        if write:
            sheet_v2.set_status(result="FAILED", finished=sheet_v2.now_text())
        return 1

    print(f"Read {len(rows)} options in {len(scopes)} lists; {len(fails)} problems.")
    for f in fails:
        print("  PROBLEM:", f)
    if not write:
        import json
        os.makedirs("artifacts", exist_ok=True)
        with open("artifacts/inspect_dump.json", "w", encoding="utf-8") as handle:
            json.dump({"options": rows, "problems": fails}, handle, ensure_ascii=False, indent=1)
        for r in rows:
            print("  ", r)
        print("Full result saved to artifacts/inspect_dump.json (download it from the run page).")
        return 0

    old = sheet_v2.read_options()
    added, removed, merged = sheet_v2.diff_options(old, rows, scopes)
    sheet_v2.write_options(merged, today)
    sheet_v2.log_changes(stamp, added, removed)
    sheet_v2.replace_curriculum_rows(
        curriculum_rows(rows, today), "AppSheet dropdown", {(f, args.subject.upper()) for f in forms})
    result = "OK WITH CHANGES" if (added or removed) else "OK"
    if fails:
        result = "OK WITH CHANGES" if (added or removed) else "OK"
    sheet_v2.set_status(
        result=result, finished=sheet_v2.now_text(), found=str(len(rows)),
        changes=f"{len(added)} added, {len(removed)} removed" + (f"; {len(fails)} lists could not be read" if fails else ""))
    print(f"Result: {result} ({len(added)} added, {len(removed)} removed).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
