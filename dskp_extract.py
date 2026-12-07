"""Extract Content Standards (SK) and Learning Standards (SP) from a DSKP / Standard Document PDF that YOU provide.

    python dskp_extract.py my_dskp.pdf --form 1 --subject ENGLISH            # preview in the terminal
    python dskp_extract.py my_dskp.pdf --form 1 --subject ENGLISH --write    # add to the Curriculum tab

Rules it follows (the usual DSKP numbering):
  * a line starting with a two-level code such as "1.1" is a Content Standard (SK)
  * a line starting with a three-level code such as "1.1.3" is a Learning Standard (SP)
  * text that wraps onto following lines is joined to the standard above it
  * headers, footers, page numbers and column titles are dropped
  * a CEFR level (A1, A2, B1, B2, C1) found next to a standard is kept when present
Always read the preview before writing: PDF layouts vary and no extractor is perfect.
"""
import argparse
import re
import sys
from datetime import datetime

SK_RE = re.compile(r"^(\d{1,2}\.\d{1,2})\s+(?=\S)(.*)$")
SP_RE = re.compile(r"^(\d{1,2}\.\d{1,2}\.\d{1,2})\s+(?=\S)(.*)$")
CEFR_RE = re.compile(r"\b(A1|A2|B1|B2|C1|C2)(?:\s*[-/]\s*(?:A1|A2|B1|B2|C1|C2))?\b")
NOISE_RE = re.compile(
    r"^(page\s*\d+|\d+\s*$|content standard|learning standard|standard kandungan|standard pembelajaran|"
    r"kementerian pendidikan|dokumen standard|dskp|kurikulum standard|\f)", re.I)


def pdf_text(path):
    from pypdf import PdfReader
    reader = PdfReader(path)
    return "\n".join((page.extract_text() or "") for page in reader.pages)


def parse_standards(text):
    """Return ([(sk_code, sk_text)], [(sp_code, sp_text, cefr)]) in document order, duplicates removed."""
    sks, sps = {}, {}
    current = None            # ("sk"|"sp", code)
    for raw in text.replace("–", "-").splitlines():
        line = re.sub(r"[ \t ]+", " ", raw).strip()
        if not line:
            continue
        m = SP_RE.match(line)
        if m:
            code, body = m.group(1), m.group(2).strip()
            if code not in sps:
                sps[code] = [body, ""]
            current = ("sp", code)
            continue
        m = SK_RE.match(line)
        if m and not re.match(r"^\d+\.\d+\.\d", line):
            code, body = m.group(1), m.group(2).strip()
            # a decimal such as "1.5 hours" is not a standard: real SK text starts with a capital letter
            if body[:1].isupper() or body[:1] in "\"'(":
                if code not in sks:
                    sks[code] = body
                current = ("sk", code)
                continue
        if NOISE_RE.match(line):
            current = None if NOISE_RE.match(line) and not line.isdigit() else current
            continue
        if current:
            kind, code = current
            if kind == "sk":
                sks[code] = (sks[code] + " " + line).strip()
            else:
                sps[code][0] = (sps[code][0] + " " + line).strip()
    out_sp = []
    for code, (body, _c) in sps.items():
        cefr = CEFR_RE.search(body)
        if cefr:
            body = (body[:cefr.start()] + body[cefr.end():]).strip(" ,;-")
        out_sp.append((code, body, cefr.group(0) if cefr else ""))
    return list(sks.items()), out_sp


def curriculum_rows(sks, sps, form, subject, source, today):
    """Rows in the web app's Curriculum schema. Text keeps the code in front, like the AppSheet dropdown."""
    rows = []
    for code, text in sks:
        rows.append({"Form": form, "Subject": subject, "Type": "SK", "Code": code, "Text": f"{code} {text}",
                     "ParentSK": "", "SourceDoc": source, "Status": "Approved", "Verified": "N", "_cefr": ""})
    for code, text, cefr in sps:
        rows.append({"Form": form, "Subject": subject, "Type": "SP", "Code": code, "Text": f"{code} {text}",
                     "ParentSK": ".".join(code.split(".")[:2]), "SourceDoc": source, "Status": "Approved",
                     "Verified": "N", "_cefr": cefr})
    return sorted(rows, key=lambda r: [int(x) for x in r["Code"].split(".")])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("pdf")
    ap.add_argument("--form", required=True, help="Tingkatan, e.g. 1")
    ap.add_argument("--subject", default="ENGLISH")
    ap.add_argument("--write", action="store_true", help="add the rows to the Curriculum tab")
    args = ap.parse_args()
    sks, sps = parse_standards(pdf_text(args.pdf))
    today = datetime.now().strftime("%Y-%m-%d")
    source = f"Uploaded DSKP: {args.pdf.split('/')[-1]}"
    rows = curriculum_rows(sks, sps, args.form, args.subject, source, today)
    print(f"Found {len(sks)} content standards and {len(sps)} learning standards.")
    for r in rows[:40]:
        print(f"  {r['Type']} {r['Text'][:90]}")
    if len(rows) > 40:
        print(f"  ... {len(rows) - 40} more")
    if not rows:
        print("Nothing recognised. Check that the PDF has selectable text (not a scan).")
        return 1
    if args.write:
        import sheet_v2
        for r in rows:
            r.pop("_cefr", None)
        sheet_v2.replace_curriculum_rows(rows, "Uploaded DSKP", {(args.form, args.subject.upper())})
        print("Written to the Curriculum tab (rows from an earlier upload for this form and subject were replaced).")
    else:
        print("Preview only. Add --write to save it to the sheet.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
