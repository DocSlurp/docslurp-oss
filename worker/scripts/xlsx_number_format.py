#!/usr/bin/env python3
"""Spreadsheet cell values as the text a reader of the sheet sees.

A cell stores a number and a number format ("$#,##0.00", "0.0%", "dd/mm/yyyy"); the sheet shows "$14,947,182.54",
"5.5%", "26/07/2023". `display(value, code)` applies the format. It covers what business workbooks use: digit
placeholders, thousands separators, decimals, percent, scaling commas, currency and literal text, positive / negative /
zero sections, scientific notation and calendar dates and times. A format it does not cover (fractions, conditions,
elapsed time, digits interleaved with text) falls back to the plain value, never to a guess.

Pure string work on values openpyxl already read: nothing is evaluated, and each format code is compiled once.
"""
import datetime
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from functools import lru_cache

MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]
DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
MAX_CODE_CHARS = 255     # Excel's own limit for a format code; longer is hostile or broken
MAX_DECIMALS = 30
MAX_INTEGER_ZEROS = 64
# Locale ids Excel uses for "the system's long date" and "the system's time": no fixed pattern to follow.
SYSTEM_LOCALE_FORMATS = ("F800", "F400")


def plain(value):
    """The value with no format applied: what a General cell shows, without binary float noise."""
    if value is None:
        return ""
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if value != value or value in (float("inf"), float("-inf")):
            return str(value)
        if value.is_integer() and abs(value) < 1e15:
            return str(int(value))
        text = "%.15g" % value
        return repr(value) if "e" in text else text
    if isinstance(value, datetime.datetime):
        if (value.hour, value.minute, value.second, value.microsecond) == (0, 0, 0, 0):
            return value.date().isoformat()
        return value.replace(microsecond=0).isoformat(sep=" ")
    if isinstance(value, datetime.date):
        return value.isoformat()
    if isinstance(value, datetime.time):
        return value.replace(microsecond=0).isoformat()
    if isinstance(value, datetime.timedelta):
        seconds = int(round(value.total_seconds()))
        sign, seconds = ("-" if seconds < 0 else ""), abs(seconds)
        return f"{sign}{seconds // 3600}:{seconds % 3600 // 60:02d}:{seconds % 60:02d}"
    return str(value)


def split_sections(code):
    """The format's `;`-separated sections, quotes, escapes and brackets respected."""
    sections, current, index = [], [], 0
    while index < len(code):
        char = code[index]
        if char == '"':
            end = code.find('"', index + 1)
            end = len(code) - 1 if end < 0 else end
            current.append(code[index:end + 1])
            index = end + 1
            continue
        if char == "[":
            end = code.find("]", index + 1)
            end = len(code) - 1 if end < 0 else end
            current.append(code[index:end + 1])
            index = end + 1
            continue
        if char in "\\_*" and index + 1 < len(code):
            current.append(code[index:index + 2])
            index += 2
            continue
        if char == ";":
            sections.append("".join(current))
            current = []
        else:
            current.append(char)
        index += 1
    sections.append("".join(current))
    return sections


def tokens(section):
    """Section text as (kind, text) tokens: lit, digit (0 # ?), point, comma, percent, exp, date (y m d h s runs), ampm,
    text (@), general, or None when the section uses something not rendered here."""
    out, index = [], 0
    lower = section.lower()
    if lower.strip() == "general":
        return [("general", "")]
    while index < len(section):
        char = section[index]
        low = lower[index]
        if lower.startswith("general", index):
            out.append(("general", ""))
            index += 7
        elif char == '"':
            end = section.find('"', index + 1)
            if end < 0:
                return None
            out.append(("lit", section[index + 1:end]))
            index = end + 1
        elif char == "\\" and index + 1 < len(section):
            out.append(("lit", section[index + 1]))
            index += 2
        elif char == "_" and index + 1 < len(section):
            index += 2                      # a space as wide as the next character: alignment only
        elif char == "*" and index + 1 < len(section):
            index += 2                      # repeat-to-fill: alignment only
        elif char == "[":
            end = section.find("]", index + 1)
            if end < 0:
                return None
            inner = section[index + 1:end]
            if inner.startswith("$"):
                symbol, _, locale = inner[1:].partition("-")
                if locale.upper() in SYSTEM_LOCALE_FORMATS:
                    return None
                if symbol:
                    out.append(("lit", symbol))
            elif inner.lower() in ("h", "hh", "m", "mm", "s", "ss") or inner[:1] in "<>=":
                return None                 # elapsed time, conditional sections
            # anything else in brackets is a colour or a locale hint: no effect on the text
            index = end + 1
        elif char in "0#?":
            out.append(("digit", char))
            index += 1
        elif char == ".":
            out.append(("point", char))
            index += 1
        elif char == ",":
            out.append(("comma", char))
            index += 1
        elif char == "%":
            out.append(("percent", char))
            index += 1
        elif char == "@":
            out.append(("text", char))
            index += 1
        elif low == "e" and section[index + 1:index + 2] in ("+", "-"):
            out.append(("exp", section[index + 1]))
            index += 2
        elif lower.startswith("am/pm", index):
            out.append(("ampm", section[index:index + 5]))
            index += 5
        elif lower.startswith("a/p", index):
            out.append(("ampm", section[index:index + 3]))
            index += 3
        elif low in "ymdhs":
            end = index
            while end < len(section) and lower[end] == low:
                end += 1
            out.append(("date", low * (end - index)))
            index = end
        elif char == "/" and any(kind == "digit" for kind, _ in out):
            return None                     # fractions ("# ?/?")
        else:
            out.append(("lit", char))
            index += 1
    return out


@lru_cache(maxsize=4096)
def compiled(code):
    """(kind, sections) for a format code: kind is `general`, `date`, `number` or None (fall back to the plain value)."""
    if not isinstance(code, str) or not code or len(code) > MAX_CODE_CHARS:
        return None, ()
    parsed = [tokens(section) for section in split_sections(code)]
    if any(section is None for section in parsed):
        return None, ()
    first = parsed[0]
    if first == [("general", "")]:
        return "general", ()        # also "[Red]General", "General_)", "[$-409]General"
    if any(kind == "general" for section in parsed for kind, _ in section):
        return None, ()             # General next to literals or in a later section: the plain value
    if any(kind in ("date", "ampm") for kind, _ in first):
        if any(kind in ("digit", "exp", "percent", "text") for kind, _ in first):
            # a digit after seconds is fractional seconds; anything else mixes dates and numbers
            return None, ()
        return "date", (tuple(first),)
    numbers = []
    for section in parsed[:3]:
        spec = number_spec(section)
        if spec is None:
            return None, ()
        numbers.append(spec)
    return "number", tuple(numbers)


def number_spec(section):
    """A numeric section as (prefix, suffix, integer zeros, grouping, required decimals, allowed decimals, percents, scale,
    exponent sign and digits, has placeholders); None when literals sit between its digits (codes, phone numbers)."""
    if any(kind in ("date", "ampm", "general") for kind, _ in section):
        return None
    positions = [i for i, (kind, _) in enumerate(section) if kind in ("digit", "point", "exp")]
    percents = sum(1 for kind, _ in section if kind == "percent")
    literal = lambda items: "".join("%" if kind == "percent" else text for kind, text in items if kind in ("lit", "percent"))  # noqa: E731
    if not positions:
        return (literal(section), "", 0, False, 0, 0, percents, 0, None, 0, False)
    start, end = positions[0], positions[-1]
    mask = section[start:end + 1]
    if any(kind in ("lit", "text", "percent") for kind, _ in mask):
        return None
    scale = 0
    tail = section[end + 1:]
    while tail and tail[0][0] == "comma":
        scale += 1
        tail = tail[1:]
    if any(kind == "comma" for kind, _ in tail) or any(kind == "comma" for kind, _ in section[:start]):
        return None
    exponent, exponent_digits = None, 0
    kinds = [kind for kind, _ in mask]
    if "exp" in kinds:
        at = kinds.index("exp")
        exponent, exponent_digits = mask[at][1], sum(1 for kind, _ in mask[at + 1:] if kind == "digit")
        if not exponent_digits or any(kind != "digit" for kind, _ in mask[at + 1:]):
            return None
        mask, kinds = mask[:at], kinds[:at]
    if kinds.count("point") > 1:
        return None
    point = kinds.index("point") if "point" in kinds else len(mask)
    whole, fraction = mask[:point], mask[point + 1:]
    if any(kind == "comma" for kind, _ in fraction):
        return None
    # Commas right before the point scale by 1,000 each ("0,.0", "#,##0,.00"), as trailing ones do.
    while whole and whole[-1][0] == "comma" and point < len(mask):
        scale += 1
        whole = whole[:-1]
    if exponent is not None and sum(1 for kind, _ in whole if kind == "digit") > 1:
        return None                 # engineering notation ("##0.0E+0") groups the exponent in threes: not rendered here
    grouping = any(kind == "comma" for kind, _ in whole)
    zeros = sum(1 for kind, text in whole if kind == "digit" and text == "0")
    allowed = len(fraction)
    required = max((i + 1 for i, (_, text) in enumerate(fraction) if text == "0"), default=0)
    if allowed > MAX_DECIMALS or zeros > MAX_INTEGER_ZEROS:
        return None
    return (literal(section[:start]), literal(tail), zeros, grouping, required, allowed, percents, scale, exponent, exponent_digits, True)


# A stored double carries 15 significant digits; a value within that of a rounding tie is the tie (2.675 is stored as
# 2.67499999999999982, and shows as 2.68). Nudging by less than the 16th digit rounds such values up, as the sheet does.
TIE_NUDGE = 1 + 2 ** -51
FAST_DECIMALS = 9


def rounded_digits(value, spec):
    """|value| after percent and scaling, rounded half up to the format's decimals: (digits before the point, after)."""
    allowed, percents, scale = spec[5], spec[6], spec[7]
    if isinstance(value, int) and not percents and not scale:
        return str(abs(value)), "0" * allowed
    if isinstance(value, float) and allowed <= FAST_DECIMALS:
        number = abs(value) * (100.0 ** percents) / (1000.0 ** scale)
        if number * 10 ** allowed < 1e11:
            whole, _, fraction = ("%.*f" % (allowed, number * TIE_NUDGE)).partition(".")
            return whole, fraction
    number = abs(Decimal(value) if isinstance(value, int) else Decimal(repr(value)))
    if percents:
        number *= Decimal(100) ** percents
    if scale:
        number /= Decimal(1000) ** scale
    whole, _, fraction = format(number.quantize(Decimal(1).scaleb(-allowed), rounding=ROUND_HALF_UP), "f").partition(".")
    return whole, fraction


def render_scientific(value, spec, negative_sign):
    prefix, suffix, zeros, _grouping, required, allowed, percents, scale, exponent, exponent_digits, _ = spec
    number = abs(Decimal(value) if isinstance(value, int) else Decimal(repr(value)))
    number = number * Decimal(100) ** percents / Decimal(1000) ** scale
    power = number.adjusted() if number else 0
    quantum = Decimal(1).scaleb(-allowed)
    number = number.scaleb(-power).quantize(quantum, rounding=ROUND_HALF_UP)
    if number >= 10:
        number, power = (number / 10).quantize(quantum, rounding=ROUND_HALF_UP), power + 1
    whole, _, fraction = format(number, "f").partition(".")
    if len(fraction) > required:
        fraction = fraction[:required] + fraction[required:].rstrip("0")
    text = whole.rjust(zeros, "0") + ("." + fraction if fraction else "")
    text += "E" + ("-" if power < 0 else ("+" if exponent == "+" else "")) + str(abs(power)).rjust(exponent_digits, "0")
    return ("-" if negative_sign else "") + prefix + text + suffix


def render_number(value, spec, negative_sign):
    prefix, suffix, zeros, grouping, required, allowed, _percents, _scale, exponent, _digits, placeholders = spec
    if not placeholders:
        return prefix + suffix
    if exponent is not None:
        return render_scientific(value, spec, negative_sign)
    whole, fraction = rounded_digits(value, spec)
    if len(fraction) > required:
        fraction = fraction[:required] + fraction[required:].rstrip("0")
    if whole == "0" and zeros == 0:
        whole = ""
    elif len(whole) < zeros:
        whole = whole.rjust(zeros, "0")
    if grouping and len(whole) > 3:
        head = len(whole) % 3
        whole = ",".join(([whole[:head]] if head else []) + [whole[i:i + 3] for i in range(head, len(whole), 3)])
    # Only `0` placeholders force a digit: `#` and `?` show nothing for a value that rounds to zero, and the zero section
    # of an accounting format ("-"??) shows its dash alone.
    text = whole + ("." + fraction if fraction else "")
    return ("-" if negative_sign else "") + prefix + text + suffix


def render_date(value, section):
    if isinstance(value, datetime.time):
        value = datetime.datetime.combine(datetime.date(1900, 1, 1), value)
    elif not isinstance(value, datetime.datetime):
        value = datetime.datetime.combine(value, datetime.time())
    twelve = any(kind == "ampm" for kind, _ in section)
    dates = [i for i, (kind, _) in enumerate(section) if kind == "date"]
    out = []
    for index, (kind, text) in enumerate(section):
        if kind == "lit":
            out.append(text)
        elif kind in ("point", "comma"):
            out.append(text)
        elif kind == "ampm":
            marker = text.split("/")[0 if value.hour < 12 else 1]
            out.append(marker)
        elif kind == "date":
            letter, width = text[0], len(text)
            if letter == "m":
                at = dates.index(index)
                before = section[dates[at - 1]][1][0] if at > 0 else ""
                after = section[dates[at + 1]][1][0] if at + 1 < len(dates) else ""
                if width <= 2 and (before == "h" or after == "s"):
                    out.append(f"{value.minute:0{width}d}")
                elif width == 1:
                    out.append(str(value.month))
                elif width == 2:
                    out.append(f"{value.month:02d}")
                elif width == 3:
                    out.append(MONTHS[value.month - 1][:3])
                elif width == 5:
                    out.append(MONTHS[value.month - 1][:1])
                else:
                    out.append(MONTHS[value.month - 1])
            elif letter == "y":
                out.append(f"{value.year % 100:02d}" if width <= 2 else f"{value.year:04d}")
            elif letter == "d":
                if width == 1:
                    out.append(str(value.day))
                elif width == 2:
                    out.append(f"{value.day:02d}")
                elif width == 3:
                    out.append(DAYS[value.weekday()][:3])
                else:
                    out.append(DAYS[value.weekday()])
            elif letter == "h":
                hour = (value.hour % 12 or 12) if twelve else value.hour
                out.append(f"{hour:0{min(width, 2)}d}")
            else:
                out.append(f"{value.second:0{min(width, 2)}d}")
    return "".join(out)


@lru_cache(maxsize=65536)
def shown_date(value, section):
    """Dates repeat down a column: each distinct one is rendered once."""
    return render_date(value, section)


def display(value, code):
    """The cell's displayed text. Never raises: a value or format it cannot render comes back as the plain value."""
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    try:
        # Format 14 ("mm-dd-yy" in the file) means "the reader's short date", which differs by country: ISO is unambiguous.
        if code == "General" or code == "mm-dd-yy" or isinstance(value, bool):
            return plain(value)
        kind, sections = compiled(code)
        if kind == "date":
            if isinstance(value, datetime.time) and any(kind == "date" and text[0] in "yd" for kind, text in sections[0]):
                return plain(value)     # a time of day has no calendar date to show
            if isinstance(value, (datetime.datetime, datetime.date, datetime.time)):
                return shown_date(value, sections[0])
            return plain(value)
        if kind != "number" or not isinstance(value, (int, float)):
            return plain(value)
        if isinstance(value, float) and (value != value or value in (float("inf"), float("-inf"))):
            return plain(value)
        if value == 0 and len(sections) >= 3:
            return render_number(value, sections[2], False)
        if value < 0 and len(sections) >= 2:
            return render_number(value, sections[1], False)
        return render_number(value, sections[0], value < 0)
    except (InvalidOperation, ArithmeticError, ValueError, IndexError, OverflowError):
        return plain(value)
