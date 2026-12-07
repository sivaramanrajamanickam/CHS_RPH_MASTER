import unittest
import sheet_v2
import dskp_extract
import inspect_appsheet


class SheetV2Tests(unittest.TestCase):
    def test_split_classes(self):
        self.assertEqual(sheet_v2.split_classes("UNGU, MERAH"), ["UNGU", "MERAH"])
        self.assertEqual(sheet_v2.split_classes("BIRU+HIJAU"), ["BIRU", "HIJAU"])
        self.assertEqual(sheet_v2.split_classes("kuning"), ["kuning"])
        self.assertEqual(sheet_v2.split_classes(""), [])

    def test_as_date(self):
        self.assertEqual(sheet_v2.as_date(46363, ""), "2026-12-07")
        self.assertEqual(sheet_v2.as_date("", "2026-12-07"), "2026-12-07")
        self.assertEqual(sheet_v2.as_date("", "25/12/2026"), "2026-12-25")
        self.assertEqual(sheet_v2.as_date("", "05/12/2026", "DMY"), "2026-12-05")
        self.assertEqual(sheet_v2.as_date("", "05/12/2026", "MDY"), "2026-05-12")
        self.assertEqual(sheet_v2.as_date("", "12/30/2026"), "2026-12-30")
        self.assertEqual(sheet_v2.as_date("", "garbage"), "")

    def test_build_job(self):
        header = ["Date", "Week", "Start", "End", "Tingkatan", "Class", "Subject", "Tema/Bidang/Tajuk", "SK", "SP",
                  "Objektif", "Kriteria Kejayaan", "Aktiviti PdPC", "Refleksi", "Language", "Status"]
        values = ["2026-12-07", "M5", "7.40 am", "8.20 am", "1", "UNGU", "ENGLISH", "Language Awareness", "1.1 x", "1.1.1 y",
                  "obj", "crit", "act", "ref", "", ""]
        slot, lesson = sheet_v2.build_job(header, values, values, 7)
        self.assertEqual(slot["SlotID"], "R7")
        self.assertEqual(slot["StartTime"], "7.40 am")
        self.assertEqual(slot["Date"], "2026-12-07")
        self.assertEqual(lesson["Week"], "M5")
        self.assertEqual(lesson["Language"], "BI")

    def test_diff_only_inside_scopes_read(self):
        old = [("SK", "1", "ENGLISH", "", "1.1 A"), ("SK", "1", "ENGLISH", "", "1.2 B"), ("SK", "2", "ENGLISH", "", "1.1 C")]
        new = [("SK", "1", "ENGLISH", "", "1.1 A"), ("SK", "1", "ENGLISH", "", "1.3 D")]
        scopes = {("SK", "1", "ENGLISH", "")}
        added, removed, merged = sheet_v2.diff_options(old, new, scopes)
        self.assertEqual(added, [("SK", "1", "ENGLISH", "", "1.3 D")])
        self.assertEqual(removed, [("SK", "1", "ENGLISH", "", "1.2 B")])
        self.assertIn(("SK", "2", "ENGLISH", "", "1.1 C"), merged)      # unread scope is kept, not "removed"

    def test_curriculum_rows_from_crawl(self):
        rows = [("SK", "1", "ENGLISH", "", "1.1 Understand meaning"),
                ("SP", "1", "ENGLISH", "1.1 Understand meaning", "1.1.1 Recognise sounds"),
                ("SP", "1", "ENGLISH", "1.1 Understand meaning", "1.1.2 Understand words")]
        out = inspect_appsheet.curriculum_rows(rows, "2026-12-07")
        self.assertEqual(len(out), 2)
        self.assertEqual(out[0][2:6], ["1.1", "Understand meaning", "1.1.1", "Recognise sounds"])


class DskpTests(unittest.TestCase):
    TEXT = """DOKUMEN STANDARD
Page 12
LISTENING SKILLS
Content Standard Learning Standard
1.1 Understand meaning in a variety of
familiar contexts
1.1.1 Recognise and reproduce target
language sounds A1
1.1.2 Understand with support short
simple phrases B1
1.2 Use appropriate listening strategies
1.2.1 Identify main ideas
Students need 1.5 hours a week
"""

    def test_parse(self):
        sks, sps = dskp_extract.parse_standards(self.TEXT)
        self.assertEqual([c for c, _ in sks], ["1.1", "1.2"])
        self.assertEqual(sks[0][1], "Understand meaning in a variety of familiar contexts")
        self.assertEqual([c for c, _, _ in sps], ["1.1.1", "1.1.2", "1.2.1"])
        self.assertEqual(sps[0][1], "Recognise and reproduce target language sounds")
        self.assertEqual(sps[0][2], "A1")
        self.assertEqual(sps[1][2], "B1")

    def test_rows_and_pdf(self):
        import os
        import tempfile
        from reportlab.pdfgen import canvas
        path = os.path.join(tempfile.mkdtemp(), "synthetic.pdf")
        c = canvas.Canvas(path)
        y = 800
        for line in self.TEXT.splitlines():
            c.drawString(50, y, line)
            y -= 16
        c.save()
        sks, sps = dskp_extract.parse_standards(dskp_extract.pdf_text(path))
        rows = dskp_extract.curriculum_rows(sks, sps, "1", "ENGLISH", "test", "2026-12-07")
        self.assertEqual(len(rows), 3)
        self.assertEqual(rows[0][2], "1.1")
        self.assertTrue(rows[0][3].startswith("Understand meaning"))


if __name__ == "__main__":
    unittest.main()
