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

    def test_load_jobs_joins_timetable_and_lessons(self):
        tt_head = ["SlotID", "Date", "Day", "StartTime", "EndTime", "Form", "ClassName", "SelectedLessonID", "Status", "ProcessedAt", "Message"]
        tt = [["S001", "12/07/2026", "Monday", "7:40", "8:20", "1", "UNGU", "L1001", "", "", ""],
              ["S002", "12/08/2026", "Tuesday", "9:00", "9:40", "1", "MERAH", "L1002", "DONE", "", ""],
              ["S003", "12/09/2026", "Wednesday", "9:00", "9:40", "1", "BIRU", "L9999", "", "", ""],
              ["S004", "12/10/2026", "Thursday", "", "9:40", "1", "BIRU", "L1001", "", "", ""]]
        raw = [r[:] for r in tt]
        raw[0][1], raw[1][1], raw[2][1], raw[3][1] = 46363, 46364, 46365, 46366
        ls_head = ["LessonID", "Week", "Subject", "Topic", "SK", "SP", "SK2", "SP2", "Objective", "SuccessCriteria", "Activities", "Reflection", "Language"]
        ls = [["L1001", "42", "ENGLISH", "Wild Weather", "3.1 x", "3.1.2 y", "", "", "obj", "crit", "act", "ref", ""]]
        tabs = {"Timetable": ([tt_head], tt, raw), "Lessons": ([ls_head], ls, ls)}
        calls = []
        orig = (sheet_v2._read_tab, sheet_v2.push_status, sheet_v2.setting)
        sheet_v2._read_tab = lambda name: (None, tabs[name][0][0], tabs[name][1], tabs[name][2])
        sheet_v2.push_status = lambda slot, status, msg="": calls.append((slot, status))
        sheet_v2.setting = lambda name, default="": default
        try:
            jobs = sheet_v2.load_jobs(log=lambda m: None)
            pending = sheet_v2.count_pending()
        finally:
            sheet_v2._read_tab, sheet_v2.push_status, sheet_v2.setting = orig
        self.assertEqual(len(jobs), 1)
        slot, lesson = jobs[0]
        self.assertEqual(slot["SlotID"], "S001")
        self.assertEqual(slot["Date"], "2026-12-07")
        self.assertEqual(slot["StartTime"], "7:40")
        self.assertEqual(lesson["Topic"], "Wild Weather")
        self.assertEqual(lesson["Language"], "BI")
        self.assertIn(("S003", "FAILED"), calls)       # lesson id not in the library
        self.assertIn(("S004", "FAILED"), calls)       # start time missing
        self.assertEqual(pending, 3)                    # S002 is DONE and skipped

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
        self.assertEqual([(o["Type"], o["Code"]) for o in out], [("SK", "1.1"), ("SP", "1.1.1"), ("SP", "1.1.2")])
        self.assertEqual(out[1]["ParentSK"], "1.1")
        self.assertEqual(out[1]["Text"], "1.1.1 Recognise sounds")
        placeholder = [("SK", "1", "ENGLISH", "", "This is grammar focused lesson")]
        self.assertEqual(inspect_appsheet.curriculum_rows(placeholder, "2026-12-07"), [])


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
        self.assertEqual([(r["Type"], r["Code"]) for r in rows], [("SK", "1.1"), ("SP", "1.1.1"), ("SP", "1.1.2"), ("SK", "1.2"), ("SP", "1.2.1")])
        self.assertEqual(len(rows), 5)
        self.assertTrue(rows[0]["Text"].startswith("1.1 Understand meaning"))


if __name__ == "__main__":
    unittest.main()
