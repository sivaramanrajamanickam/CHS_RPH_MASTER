"""Offline tests of the bot's dropdown/time logic against a fake page (no browser, no network).
Run:  python test_bot_logic.py"""
import os
import sys

os.environ.pop("GEMINI_API_KEY", None)
os.environ.pop("OPENROUTER_API_KEY", None)
os.environ.pop("AI_API_KEY", None)
import erph_bot as b  # noqa: E402
import ai_cascade  # noqa: E402


class Btn:
    def __init__(self, page, text):
        self.page, self.text = page, text

    def inner_text(self, timeout=None): return self.text
    def scroll_into_view_if_needed(self, timeout=None): pass
    def click(self, timeout=None, force=False):
        self.page.selected[self.page.current] = self.text
        self.page.popup_open = False
    def is_visible(self): return True


class Buttons:
    def __init__(self, items): self.items = items
    def count(self): return len(self.items)
    def nth(self, i): return self.items[i]


class Hidden:
    def count(self): return 0
    def is_visible(self): return False
    @property
    def first(self): return self
    @property
    def last(self): return self


class Popup:
    def __init__(self, page): self.page = page
    def count(self): return 1 if self.page.popup_open else 0
    def is_visible(self): return self.page.popup_open
    @property
    def last(self): return self
    def locator(self, sel):
        if sel.startswith("input"):
            return Hidden()
        return Buttons([Btn(self.page, t) for t in self.page.visible_options()])
    def get_by_role(self, *a, **k): return Hidden()


class Field:
    def __init__(self, page, testid): self.page, self.testid = page, testid
    @property
    def first(self): return self
    def wait_for(self, state=None, timeout=None): pass
    def scroll_into_view_if_needed(self, timeout=None): pass
    def click(self, timeout=None, force=False):
        self.page.current, self.page.popup_open, self.page.offset = self.testid, True, 0
    def count(self): return 1
    def is_visible(self): return True
    def inner_text(self, timeout=None): return f"{self.testid} {self.page.selected.get(self.testid, '')}"


class Keyboard:
    def __init__(self, page): self.page = page
    def press(self, key): self.page.popup_open = False


class FakePage:
    WINDOW = 5     # the list shows only 5 options at a time, like a virtualised AppSheet list

    def __init__(self, options):
        self.options, self.offset, self.popup_open, self.current = options, 0, False, None
        self.selected, self.keyboard, self.popup = {}, Keyboard(self), Popup(self)

    def visible_options(self): return self.options[self.offset:self.offset + self.WINDOW]
    def get_by_test_id(self, testid): return Field(self, testid)
    def locator(self, sel): return self.popup if "dialog" in sel else Hidden()
    def wait_for_timeout(self, ms): pass
    def evaluate(self, js, mode):
        before = self.offset
        if mode == "top": self.offset = 0
        elif mode == "bottom": self.offset = max(0, len(self.options) - self.WINDOW)
        else: self.offset = min(max(0, len(self.options) - self.WINDOW), self.offset + self.WINDOW)
        return 1 if self.offset != before else 0


def run_pick(options, wanted, **kw):
    page, notes = FakePage(options), []
    b.pick_any_option(page, "Topic-list-select", wanted, "Topic", notes, context=kw.get("context", ""))
    return page.selected["Topic-list-select"], notes


TOPICS = [f"{i}. Filler topic number {i} about nothing" for i in range(1, 30)] + [
    "30. Take Care of Yourself", "31. Take Care of Others", "32. Life on Earth", "33. That's Entertainment"]


def test_finds_exact_even_when_off_screen():
    chosen, notes = run_pick(TOPICS, "That's Entertainment (Part 2/3)")
    assert chosen == "33. That's Entertainment", chosen
    assert not notes[0].startswith("["), notes          # sure match: no flag


def test_accent_case_numbering_do_not_matter():
    chosen, _ = run_pick(["1. Café Culture", "2. Cake Time", "3. Zebra"], "cafe  culture")
    assert chosen == "1. Café Culture"


def test_tie_is_flagged_not_silently_first():
    chosen, notes = run_pick(TOPICS, "Take Care")
    assert chosen.startswith(("30.", "31."))
    assert notes[0].startswith("[CHECK]"), notes


def test_ai_down_and_nothing_similar_still_picks_and_flags_guess():
    chosen, notes = run_pick(TOPICS, "Quantum chromodynamics of penguins")
    assert chosen in TOPICS
    assert notes[0].startswith("[GUESSED]"), notes


def test_blank_cell_still_picks_something():
    chosen, notes = run_pick(["A topic", "Another topic", "Third topic"], "")
    assert chosen in ["A topic", "Another topic", "Third topic"]
    assert notes[0].startswith("[GUESSED]")


def test_guessing_can_be_switched_off():
    old = b.ALLOW_GUESS
    b.ALLOW_GUESS = False
    try:
        run_pick(TOPICS, "Quantum chromodynamics of penguins")
        assert False, "should raise"
    except b.NeedsReview:
        pass
    finally:
        b.ALLOW_GUESS = old


def test_placeholder_preferred_over_random_when_present():
    opts = ["Teacher to select", "1. Alpha", "2. Beta"]
    chosen, notes = run_pick(opts, "completely unrelated words here")
    assert chosen == "Teacher to select" and notes[0].startswith("[CHECK]")


def test_ai_answer_is_used_when_available():
    ai = {"called": 0}

    def fake_ask(prompt, **kw):
        ai["called"] += 1
        assert "Natural Wonders" in prompt
        n = [ln for ln in prompt.split("\n") if "Life on Earth" in ln][0].split(".")[0]
        return n, "gemini:test-model"
    os.environ["GEMINI_API_KEY"] = "x"
    old_ask, old_enabled = ai_cascade.ask, ai_cascade.enabled
    ai_cascade.ask, ai_cascade.enabled = fake_ask, lambda: True
    try:
        b._AI_CACHE.clear()
        chosen, notes = run_pick(["4. Life on Earth", "5. Space", "6. Oceans"], "Natural Wonders (Part 1/3)")
    finally:
        ai_cascade.ask, ai_cascade.enabled = old_ask, old_enabled
        os.environ.pop("GEMINI_API_KEY", None)
    assert chosen == "4. Life on Earth" and "AI match via gemini:test-model" in notes[0] and ai["called"] == 1


def run_time(options, value, start=None, pick="first"):
    page = FakePage(options)
    b.select_time_option(page, "Masa Mula-list-select", value, start_time_value=start, pick=pick)
    return page.selected["Masa Mula-list-select"]


TIMES = ["6:00 AM", "6:40 AM", "7:00 AM", "7:40 AM", "8:20 AM", "9:00 AM", "9:40 AM", "10:20 AM", "10:40 AM",
         "11:20 AM", "12:00 PM", "12:40 PM", "1:20 PM", "2:00 PM", "2:40 PM", "17:40"]


def test_time_variants_all_select_the_same_option():
    for value in ["7:40", "7.40", "07:40", "7,40", "7h40", "７：４０", "7 40", "7.4", "740", 7.4]:
        assert run_time(TIMES, value) == "7:40 AM", value


def test_1_20_means_13_20_and_never_the_morning_or_17_40():
    for value in ["1.20", "1:20", "1:20 pm", "13:20", "1.2", 1.2, "1320"]:
        assert run_time(TIMES, value) == "1:20 PM", value
    assert run_time(TIMES, "5.40") == "17:40"          # 5.40 = 17:40 (afternoon rule)
    assert run_time(TIMES, "7.40") == "7:40 AM"        # NOT 17:40


def test_end_time_must_be_after_start_and_range_cells_work():
    assert run_time(TIMES, "7:40 - 8:20", pick="last") == "8:20 AM"
    try:
        run_time(TIMES, "7:40", start="8:20")
        assert False
    except b.NeedsReview as error:
        assert "not after" in str(error)


def test_missing_time_is_flagged_never_guessed():
    try:
        run_time(TIMES, "7:45")
        assert False
    except b.NeedsReview as error:
        assert "7:45" in str(error) and "7:40 AM" in str(error)


if __name__ == "__main__":
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_")]
    for t in tests:
        t()
        print("PASS", t.__name__)
    print(f"{len(tests)} tests passed")
