"""Pre-check for the inspection workflow: did the sheet menu ask for a Re-inspect? Prints requested=0/1."""
import os
import sys


def main():
    import sheet_v2
    if not sheet_v2.enabled():
        return 0
    return 1 if sheet_v2.inspection_requested() else 0


if __name__ == "__main__":
    force = os.getenv("FORCE", "").lower() in ("1", "true", "yes")
    try:
        n = 1 if force else main()
    except Exception as error:
        print(f"Request check failed ({error}); not running.", file=sys.stderr)
        n = 0
    print(f"requested={n}")
    out = os.getenv("GITHUB_OUTPUT")
    if out:
        with open(out, "a", encoding="utf-8") as handle:
            handle.write(f"requested={n}\n")
