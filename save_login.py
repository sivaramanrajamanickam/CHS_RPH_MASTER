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

APP_URL = "https://www.appsheet.com/start/14c7516d-d904-4bac-bef1-4150528b5ff2?platform=mobile#appName=eRPHSM-APP2027-Auto-792122423&vss=H4sIAAAAAAAAA63PywrCMBAF0F8ps84XZCcitMYXtrgxLmIzhWCblCZVS8i_m_rAjSt1OXeYwx0PZ4WX3InyBHTv3xPDASh4DsXQIgfKYWq060zNgXBYieYR4naTJkm-nLOETYp0vcgYhwDhQF6UQwvUfy3Rv3UioCRqpyqF3ciOSOSeRFyPQAw-nEMg0PROHGu8fxTPQ4hZZcreotzFgr8Vs5meXVuh5dLIqFeithhurl09gpwBAAA=&view=eRPH%20%20SMJK%20KATHOLIK"
PROFILE_DIR = Path("profiles/erph_session").resolve()


def sign_in():
    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            user_data_dir=str(PROFILE_DIR), channel="chrome", headless=False,
            no_viewport=True,  # fit the window to the real screen so bottom buttons (Save / Next) are not cut off
            args=["--disable-blink-features=AutomationControlled", "--start-maximized",
                  "--disable-features=PasswordManagerOnboarding,PasswordLeakDetection,WebAuthenticationConditionalUI",
                  "--password-store=basic"],
            ignore_default_args=["--enable-automation"],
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
