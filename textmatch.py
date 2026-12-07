"""Pure-Python (no browser) helpers: time parsing and dropdown-option matching.

Kept separate from erph_bot.py so they can be tested offline with hundreds of messy inputs.

TIME
  parse_time() understands everything a teacher might type or Google Sheets might hand back:
  7:40  7.40  07:40  7,40  7;40  7h40  7-40(only inside ranges)  full-width ７：４０  non-breaking spaces  zero-width characters
  7.4 (a number cell that lost its trailing zero)  740 / 0740 / 1320  "1:20pm"  "1.20 p.m."  "1.20 petang"  "7:40:00"
  "7:40 - 8:20" (first or last time)  Excel fractions (0.3194)  Excel date+time serials  datetime/time/Timedelta cells.
  School rule: with no am/pm, hours 1-6 mean afternoon (1.20 = 13:20); 7-11 are morning; 12 is noon; 13-23 are 24h.

DROPDOWNS
  decide() ranks the options on screen and says HOW SURE it is (code / exact / high / medium / ambiguous / none).
  It never accepts a substring accident ("Unit 1" is NOT "Unit 10"), ignores list numbering ("4. Life on Earth"),
  accents, punctuation, case, plural 's', and tolerates small typos. Two equally good options are reported as
  ambiguous instead of silently taking the first.
"""
import difflib
import re
import unicodedata
from datetime import datetime, time as dtime, timedelta

# ----------------------------------------------------------------------------- text folding


def _nfkc(value):
    text = unicodedata.normalize("NFKC", "" if value is None else str(value))
    for invisible in ("​", "‌", "‍", "⁠", "﻿", "­", "‎", "‏"):
        text = text.replace(invisible, "")
    text = text.replace(" ", " ").replace(" ", " ").replace(" ", " ")
    return text


def fold(value):
    """Lower-case, accent-free, punctuation-light text used only for COMPARING (never typed into the app)."""
    text = _nfkc(value)
    text = "".join(c for c in unicodedata.normalize("NFD", text) if unicodedata.category(c) != "Mn")
    text = text.casefold()
    for old, new in (("&", " and "), ("–", "-"), ("—", "-"), ("’", "'"), ("‘", "'"),
                     ("“", '"'), ("”", '"'), ("_", " ")):
        text = text.replace(old, new)
    text = re.sub(r"[^\w\s.]", " ", text)
    return re.sub(r"\s+", " ", text).strip()


_CODE_RE = re.compile(r"\d+(?:\.\d+)+")


def std_code(value):
    match = _CODE_RE.search(_nfkc(value))
    return match.group(0) if match else ""


def strip_numbering(folded):
    """'4. life on earth' -> 'life on earth'; '1.1.1 listen' -> 'listen'. Only leading list numbers/codes."""
    folded = re.sub(r"^\d+(?:\.\d+)+\s*", "", folded)
    folded = re.sub(r"^\(?\d{1,3}\)?\s*[.)\-]?\s+(?=\D)", "", folded)
    return folded.strip()


def _stem(token):
    token = token.strip(".")
    if len(token) > 3 and token.endswith("s") and not token.endswith("ss"):
        return token[:-1]
    return token


def tokens(value):
    return [t for t in (_stem(x) for x in strip_numbering(fold(value)).split()) if t]


def similarity(a, b):
    """0..1. Symmetric: extra words in either text lower the score, small typos barely do."""
    ta, tb = tokens(a), tokens(b)
    if not ta or not tb:
        return 0.0
    unused = list(tb)
    credit = 0.0
    for token in ta:
        best_i, best = -1, 0.0
        for i, other in enumerate(unused):
            r = 1.0 if token == other else difflib.SequenceMatcher(None, token, other).ratio()
            if r > best:
                best_i, best = i, r
        if best >= 0.84 and best_i >= 0:
            credit += 1.0 if best == 1.0 else best
            unused.pop(best_i)
    dice = credit / ((len(ta) + len(tb)) / 2.0)
    seq = difflib.SequenceMatcher(None, " ".join(ta), " ".join(tb)).ratio()
    score = 0.6 * min(1.0, dice) + 0.4 * seq
    sa, sb = set(ta), set(tb)
    if (sa <= sb or sb <= sa) and len(sa & sb) >= 1:
        score = min(1.0, score + 0.08)   # one text fully contained (by whole words) in the other
    return round(score, 4)


# ----------------------------------------------------------------------------- option decision


class Decision:
    def __init__(self, option, confidence, score, margin, candidates):
        self.option = option
        self.confidence = confidence    # code | exact | contains | high | medium | ambiguous | none
        self.score = score
        self.margin = margin
        self.candidates = candidates    # best first: [(score, option), ...]

    def __repr__(self):
        raw = self.option["raw"] if self.option else None
        return f"Decision({self.confidence}, {raw!r}, score={self.score:.2f}, margin={self.margin:.2f})"


def decide(expected, options):
    """options: list of dicts with at least 'raw'. Returns a Decision (see module docstring)."""
    if not options:
        return Decision(None, "none", 0.0, 0.0, [])
    expected_fold = strip_numbering(fold(expected))
    expected_code = std_code(expected)

    if expected_code:
        coded = [o for o in options if std_code(o["raw"]) == expected_code or fold(o["raw"]) == fold(expected_code)]
        if len(coded) == 1:
            return Decision(coded[0], "code", 1.0, 1.0, [(1.0, coded[0])])
        if len(coded) > 1:   # same code twice: let the words decide between them
            scored = sorted(((similarity(expected, o["raw"]), o) for o in coded), key=lambda x: -x[0])
            return Decision(scored[0][1], "code", scored[0][0], scored[0][0] - scored[1][0], scored)

    exact = [o for o in options if expected_fold and strip_numbering(fold(o["raw"])) == expected_fold]
    if exact:
        return Decision(exact[0], "exact", 1.0, 1.0, [(1.0, o) for o in exact])

    # Whole-word containment, only when it points to ONE option: "1" -> "Tingkatan 1" (but not "Tingkatan 12"),
    # "Natural Wonders" -> "5. Natural Wonders and More". Two candidates = ambiguous, never "first one wins".
    expected_tokens = set(tokens(expected))
    if expected_tokens:
        wider = [o for o in options if expected_tokens <= set(tokens(o["raw"]))]
        if len(wider) == 1:
            return Decision(wider[0], "contains", 0.9, 0.5, [(0.9, wider[0])])
        narrower = [o for o in options if len(tokens(o["raw"])) >= 2 and set(tokens(o["raw"])) <= expected_tokens]
        if not wider and len(narrower) == 1:
            return Decision(narrower[0], "contains", 0.88, 0.5, [(0.88, narrower[0])])

    scored = sorted(((similarity(expected, o["raw"]), o) for o in options), key=lambda x: -x[0])
    best_score, best = scored[0]
    second = scored[1][0] if len(scored) > 1 else 0.0
    margin = best_score - second
    if best_score >= 0.85 and margin >= 0.08:
        confidence = "high"
    elif best_score >= 0.60 and margin >= 0.15:
        confidence = "medium"
    elif best_score >= 0.35:
        confidence = "ambiguous"
    else:
        confidence = "none"
    return Decision(None if confidence == "none" else best, confidence, best_score, margin, scored[:6])


# ----------------------------------------------------------------------------- time parsing

_PM_WORDS = re.compile(r"\b(p\.?\s?m\.?|petang|ptg|malam|tengah\s*malam)\b")
_AM_WORDS = re.compile(r"\b(a\.?\s?m\.?|pagi)\b")
_TOKEN = re.compile(
    r"(?<![\d.:,;])(\d{1,2})\s*(?:([:.;,·∶h])|\bj\b)\s*(\d{1,2})(?::\d{2})?(?!\d)\s*(am|pm)?"
)


def _to_24h(hour, minute, suffix):
    if not (0 <= hour <= 24 and 0 <= minute <= 59):
        return None
    if hour == 24:
        hour = 0
    if suffix == "pm" and hour < 12:
        hour += 12
    elif suffix == "am" and hour == 12:
        hour = 0
    elif suffix is None and 1 <= hour <= 6:
        hour += 12           # school day: 1.20 means 13:20
    return hour, minute


def _from_text(text, pick, lenient):
    text = _nfkc(text).lower().strip()
    if not text:
        return None
    text = _PM_WORDS.sub(" pm ", text)
    text = _AM_WORDS.sub(" am ", text)
    found = []
    for m in _TOKEN.finditer(text):
        hour = int(m.group(1))
        sep = m.group(2)
        digits = m.group(3)
        minute = int(digits)
        if len(digits) == 1:
            if sep == ".":
                minute *= 10      # "7.4" is a number cell that dropped the zero of 7.40
            elif sep is not None:
                minute = int(digits)  # "7:4" -> 7:04 (rare)
        found.append(_to_24h(hour, minute, m.group(4)))
    found = [f for f in found if f]
    if found:
        return found[0] if pick == "first" else found[-1]
    if not lenient:
        return None
    hyphen = re.fullmatch(r"(\d{1,2})\s*-\s*([3-5]\d)\s*(am|pm)?", text)   # 7-40 (second part cannot be an hour)
    if hyphen:
        return _to_24h(int(hyphen.group(1)), int(hyphen.group(2)), hyphen.group(3))
    spaced = re.fullmatch(r"(\d{1,2})\s+(\d{2})\s*(am|pm)?", text)   # "7 40" (a space used as the separator)
    if spaced:
        return _to_24h(int(spaced.group(1)), int(spaced.group(2)), spaced.group(3))
    # bare digits: 740, 0740, 1320, or just an hour like 8 (only for the timetable cell, never for dropdown options)
    bare = re.fullmatch(r"(\d{1,4})\s*(am|pm)?", text)
    if bare:
        digits, suffix = bare.group(1), bare.group(2)
        if len(digits) <= 2:
            return _to_24h(int(digits), 0, suffix)
        return _to_24h(int(digits[:-2]), int(digits[-2:]), suffix)
    return None


def parse_time(value, pick="first", lenient=True):
    """Any time-like value -> (hour, minute) in 24h, or None.
    pick: which time to take when a cell holds a range ('7:40 - 8:20'): 'first' for StartTime, 'last' for EndTime.
    lenient: also accept bare digits ('740', '8'). Use lenient=False for dropdown option texts."""
    if value is None:
        return None
    if isinstance(value, datetime) or isinstance(value, dtime):
        # A teacher typing 1:20 into a Sheets time cell gets 01:20 (AM). The school rule still applies: no lessons at 1-6 am.
        return _to_24h(value.hour, value.minute, None)
    if isinstance(value, timedelta):
        hour, minute = divmod(int(round(value.total_seconds() / 60)) % 1440, 60)
        return _to_24h(hour, minute, None)
    if hasattr(value, "to_pytimedelta"):                       # pandas Timedelta
        return parse_time(value.to_pytimedelta(), pick, lenient)
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        if value != value:                                      # NaN
            return None
        if value >= 24:
            if value >= 100 and float(value).is_integer() and value <= 2400 and int(value) % 100 < 60:
                return _to_24h(int(value) // 100, int(value) % 100, None)      # 1320 -> 13:20
            frac = value - int(value)                           # Excel date+time serial: keep the time of day
            if frac > 0:
                hour, minute = divmod(int(round(frac * 1440)) % 1440, 60)
                return _to_24h(hour, minute, None)
            return None
        if value >= 1:                                          # typed 7.40 -> stored 7.4 (hours.minutes)
            hour = int(value + 1e-9)
            minute = int(round((value - hour) * 100))
            return _to_24h(hour, minute, None)
        hour, minute = divmod(int(round(value * 1440)) % 1440, 60)   # real time value: fraction of a day
        return _to_24h(hour, minute, None)
    return _from_text(value, pick, lenient)
