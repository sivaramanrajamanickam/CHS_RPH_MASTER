# CHS_RPH_MASTER

Fills the eRPH form in AppSheet from the Google Sheet **ERPH MAESTRO V2**, and can re-read the AppSheet
dropdowns whenever the admin changes them.

| File | What it does |
|---|---|
| `erph_bot.py` | Fills the form row by row (reads the **Lessons** tab, writes Status, Message, Match flags back) |
| `sheet_v2.py` | All reading and writing of the Google Sheet |
| `textmatch.py`, `ai_cascade.py` | Dropdown matching (exact, fuzzy, free AI, last resort flagged guess) and time parsing |
| `inspect_appsheet.py` | **Re-inspect**: read-only crawl of every dropdown; updates AppSheet_Options, Curriculum, Change_Log, Inspect_Status |
| `dskp_extract.py` | Reads SK and SP from a DSKP PDF you upload, into the Curriculum tab |
| `save_login.py` | One-time AppSheet sign-in on your computer |
| `apps_script/Code.gs` | The sheet menu **ERPH > Re-inspect AppSheet** |

## One-time setup
1. GitHub repo secrets: `GSHEET_ID`, `GOOGLE_SERVICE_ACCOUNT_JSON` (share the sheet with the service account e-mail as Editor),
   `AUTH_STATE_B64` (from `python save_login.py`), and optionally `GEMINI_API_KEY` / `OPENROUTER_API_KEY` (free keys).
2. Paste `apps_script/Code.gs` into the sheet (Extensions > Apps Script).
3. `pip install -r requirements.txt` and `python -m playwright install chrome` on your computer for the local commands.

## Everyday use
* Fill the **Timetable** for reference and the **Lessons** tab for each lesson, then run the workflow **Fill eRPH**.
* Status values: blank, SAVED, DONE, UNSYNCED, FAILED, NEEDS_REVIEW. Clear the Status cell to run a row again.
* Everything is free: GitHub Actions, Google Sheets, free AI tiers only.

## Re-inspect (after the admin changes a dropdown)
Menu **ERPH > Re-inspect AppSheet**. The request is picked up within 3 hours, or at once on your computer with
`python inspect_appsheet.py --login` (Chrome opens, you sign in, it reads everything). It never saves anything in
AppSheet. Changes are listed on **Change_Log**; options it could not read again are kept, not deleted.
It needs one existing week (for example M1) in the teacher profile to open the form.

## DSKP upload
`python dskp_extract.py my_dskp.pdf --form 2 --subject ENGLISH` previews the SK/SP found; add `--write` to save to **Curriculum**.
Always read the preview first.

## Tests
`python -m unittest test_v2` and `python test_bot_logic.py` and `python test_ai_cascade.py`

## Honest limits
The crawler and the multi-class selection have not yet run against live AppSheet; run `python inspect_appsheet.py --dry-run --login` first and check the output.

## The web app (apps_script_app/)

This is the full "Malaysia AI e-RPH" web app, ported to the ERPH MAESTRO V2 sheet: Dashboard, AI Lesson Generator,
Lesson Management, Teaching Materials, RPT Manager, Curriculum, Document Importer, Teachers/Settings, Weekly Planner,
plus a new **AppSheet** page with the **Re-inspect** and **Fill AppSheet now** buttons.

Files: `Code.gs`, `Planner.gs`, `Materials.gs`, `Inspect.gs`, `Index.html`.

Install (once):
1. Open the ERPH MAESTRO V2 sheet > Extensions > Apps Script.
2. Create the four .gs files and `Index.html` with the same names and paste the contents from this folder.
3. Services (+) > add **Drive API** (v3).
4. Run `setup` once and accept the permissions (only you can do this step).
5. Deploy > New deployment > Web app (execute as you; access as you choose).
6. Optional, for instant buttons: Project Settings > Script properties: `GITHUB_REPO` = `sivaramanrajamanickam/CHS_RPH_MASTER`, `GITHUB_TOKEN` = fine-grained token (this repo only, Actions read/write).

Data model shared by the app and the bot: Timetable (one row per slot, joined to Lessons by SelectedLessonID),
Lessons (library), Curriculum (SK/SP). The bot writes Status/ProcessedAt/Message back on Timetable.

Honest limits: the app code has been ported but not yet run end to end in the new project; the crawler needs one
existing week (keep M1); multi-class and "create missing week" paths are untested live.
