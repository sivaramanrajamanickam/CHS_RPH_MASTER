"""Cheap pre-check for GitHub Actions: does any Lessons row still need the bot? Prints and exports pending=<n>.
On ANY error it reports pending=1, so a real run is never skipped by mistake."""
import os
import sys


def main():
    import sheet_v2
    if not sheet_v2.enabled():
        return 1
    return sheet_v2.count_pending()


if __name__ == "__main__":
    try:
        n = main()
    except Exception as error:
        print(f"Pre-check failed ({error}); assuming work exists.", file=sys.stderr)
        n = 1
    print(f"pending={n}")
    out = os.getenv("GITHUB_OUTPUT")
    if out:
        with open(out, "a", encoding="utf-8") as handle:
            handle.write(f"pending={n}\n")
