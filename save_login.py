"""Sign in to AppSheet once on YOUR computer. Writes auth.json (used locally) and auth.b64 (paste into the
GitHub secret AUTH_STATE_B64 so GitHub runs can use the same login).

    python save_login.py

Run it again whenever the sheet shows LOGIN REQUIRED.
"""
import base64
import gzip
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

import sheet_v2

APP_URL = sheet_v2.setting("AppSheet app URL", "https://www.appsheet.com/start/4b240be1-4ccd-4180-bc86-cdb4d57d6871")
PROFILE_DIR = Path("profiles/erph_session").resolve()


def sign_in():
    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            user_data_dir=str(PROFILE_DIR), channel="chrome", headless=False,
            viewport={"width": 1440, "height": 900},
            args=["--disable-blink-features=AutomationControlled"],
        )
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        page.goto(APP_URL)
        print("A Chrome window opened. Sign in to AppSheet with your school Google account.")
        input("When you can see the MY eRPH screen, press ENTER here...")
        ctx.storage_state(path="auth.json")
        ctx.close()
    packed = base64.b64encode(gzip.compress(Path("auth.json").read_bytes())).decode()
    Path("auth.b64").write_text(packed)
    print(f"Saved auth.json and auth.b64 ({len(packed)} chars; GitHub secrets allow 48,000).")
    return packed


if __name__ == "__main__":
    sign_in()
    sys.exit(0)
