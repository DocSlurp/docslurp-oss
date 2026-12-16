"""Scorer v5 (docslurp-fidelity@v5.4-public): data-faithful table scoring, beside scorer v4.

v5 asks one question about a table: is the data an LLM will read from this output right? It finds rows in any
human-recognisable form (HTML tables with spans, Markdown pipe tables, tab-, semicolon- or space-separated rows,
`key: value` lines, plain "label 12 34" rows, JSON, record blocks, bullets; transposed), aligns them to the gold
table, and scores four components plus a unit diagnostic:

  tableKeys       share of gold keys (header labels, row labels, section labels) present in the predicted table
  tableValues     value accuracy, an F-measure over value cells: each gold value is matched inside its aligned row,
                  with graded credit for text and number differences (see `cell_credit`); unmatched predicted
                  values cost precision, so hallucinated or duplicated rows and values are not free
  tableAssoc      association, the same F-measure, but a value only counts when it sits at the mapped column of
                  its aligned row (graded by how surely it is that cell's reading), and only under its own row label
                  and column header (a value under another row's or column's key earns nothing)
  tableStructure  row and column alignment (coverage, order) and span fidelity: each gold span is checked where
                  its neighbours put it, an explicit span or a filled-down/repeated value is near-full credit, a
                  label given once is partial, and a predicted span that overwrites a different gold cell costs
  tableUnits      diagnostic, not in `tables`: unit handling for numeric cells that carry a unit or scale, counted
                  only on right values. A unit stated once in the header and repeated (or dropped) on the values is
                  correct; a wrong or missing unit with no header unit is an error. `None` when no unit is involved.

`tables` is the plain mean of the applicable keys, values, assoc and structure (`MEAN_COMPONENTS`). Every component is reported on its own beside it.
Prose, order, headings, math and hallucination are scorer v4's (`score_markdown`); since v5.4 `order` and `paragraphs` are
computed with page furniture (running headers, footers, page numbers) stripped from both sides (`furniture.py`). See METHOD.md for the scoring method.
"""
import html
import json
from math import isfinite
import re
import unicodedata
from collections import Counter
from difflib import SequenceMatcher
from functools import lru_cache

import scorer_v4 as V
import furniture as F

VERSION = 'docslurp-fidelity@v5.4-public'
TABLE_COMPONENTS = ['tableKeys', 'tableValues', 'tableAssoc', 'tableStructure', 'tableUnits']
MEAN_COMPONENTS = ['tableKeys', 'tableValues', 'tableAssoc', 'tableStructure']   # `tables`; tableUnits is a diagnostic

# ---------------------------------------------------------------- credit constants
COSMETIC = 0.99          # case, dash/underscore, quotes, whitespace, trailing punctuation, a reformatted date
OCR_CONFUSION = 0.5      # plausible letter/digit confusion in text (B/8, O/0, l/1, S/5, Z/2, G/6)
MEANING_PUNCT = 0.3      # punctuation that changes meaning (= vs -, / vs -, ± ...)
BANG = 0.1               # '!' read for 1/l/I, anywhere
BROKEN_NUMBER = 0.05     # a number made unparseable by a letter or symbol (1O4, 1!34)
SIGN_FLIP = 0.1          # right magnitude, wrong sign; also < vs > and + vs -
WRONG_NUMBER_MAX = 0.4   # ceiling for a wrong number; scaled down by relative error
REL_SCALE = 0.02         # credit = WRONG_NUMBER_MAX / (1 + relative_error / REL_SCALE)
ID_ERROR = 0.02          # a digit error in an identifier, a year or a date: wrong data, not a near miss
LEADING_ZEROS = 0.5      # an identifier with its leading zeros dropped (00123 -> 123)
UNIT_MISSING = 0.5       # value right, unit missing on one side and stated nowhere in the header context
UNIT_ERROR = 0.2         # value right, a different unit (12 kg vs 12 lb): wrong data
FUZZY_FLOOR = 0.8        # other text differences: credit 0.5 * similarity when similarity >= this, else 0
SMALL_DIGIT_ERROR = 0.1  # a digit error with credit >= this (relative error up to about 6%) is a misread of the right cell
KEY_MIN = 0.5            # a row or column key recalled below this misattributes the value (association 0)
NO_HEADER = 0.5          # association factor for a value whose predicted column has no header at all
KEY_FLOOR = 0.7          # ... above it, association is multiplied by KEY_FLOOR + (1 - KEY_FLOOR) * recall
WRONG_FILL = 0.1         # a mapped cell filled with a value credited below this is wrong data (costs occupancy)
SPAN_EXPLICIT, SPAN_FILLED, SPAN_ONCE, SPAN_DISPLACED = 1.0, 0.9, 0.75, 0.4

FLAG_NAMES = ['missing_table', 'missing_value', 'wrong_value', 'digit_error', 'sign_flip', 'broken_number', 'ocr_confusion',
              'id_error', 'unit_error', 'misplaced_value', 'row_key_wrong', 'col_key_wrong', 'missing_key', 'extra_value',
              'span_lost', 'span_overwrite', 'text_rows_used', 'record_rows_used', 'transposed', 'shared_table', 'codes_merged']

KV = object()   # marks a `key: value` row (such a block has no header row)
ZW = re.compile('[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff\x00]')
DASHES = '-\u2010\u2011\u2012\u2013\u2014\u2015\u2212_\ufe63\uff0d'
QUOTES = str.maketrans({'\u2019': "'", '\u2018': "'", '\u201c': '"', '\u201d': '"', '\u00b4': "'", '`': "'", '\u00ab': '"', '\u00bb': '"'})
MEANING = set('=+<>/\u00b1\u00d7*%#@&~^')
CONFUSABLE = str.maketrans({'b': '8', 'o': '0', 'q': '0', 'l': '1', 'i': '1', '|': '1', 's': '5', 'z': '2', 'g': '6'})
BANG_MAP = str.maketrans({'!': '1', 'l': '1', 'i': '1', '|': '1'})
NUM_RE = re.compile(r'\d[\d.,]*\d|\d')
DIGIT_GROUP_SPACE = re.compile(r'(?<=\d)[\u00a0\u202f\u2009 \'\u2019](?=\d{3}(?!\d))')
CURRENCY = '$\u20ac\u00a3\u00a5\u20b9\u20a9\u20bd'
CURRENCY_CODES = {'usd', 'eur', 'gbp', 'chf', 'jpy', 'cad', 'aud', 'inr', 'cny', 'us', 'ca', 'a', 'c', 'rs', 'rs.', 'r'}
# scale words; `mm` is millimetres, never "million" (v5.0 read it as a scale, so 5 mm = 5 cm scored 1.0)
SCALES = {'thousand': 1e3, 'thousands': 1e3, "'000": 1e3, '000s': 1e3, "'000s": 1e3, 'k': 1e3, 'million': 1e6, 'millions': 1e6,
          'mn': 1e6, 'mio': 1e6, 'billion': 1e9, 'billions': 1e9, 'bn': 1e9, 'trillion': 1e12, 'trillions': 1e12}
UNIT_ALIASES = {'percent': '%', 'pct': '%', 'per cent': '%', 'wk': 'week', 'wks': 'week', 'weeks': 'week', 'yr': 'year', 'yrs': 'year',
                'years': 'year', 'hr': 'hour', 'hrs': 'hour', 'hours': 'hour', 'h': 'hour', 'days': 'day', 'd': 'day', 'mins': 'min',
                'minutes': 'min', 'minute': 'min', 'secs': 's', 'sec': 's', 'seconds': 's', 'second': 's', 'usd': '$', 'us$': '$',
                'dollars': '$', 'dollar': '$', 'eur': '\u20ac', 'euro': '\u20ac', 'euros': '\u20ac', 'gbp': '\u00a3', 'kgs': 'kg',
                'kilograms': 'kg', 'kilogram': 'kg', 'grams': 'g', 'gram': 'g', 'lbs': 'lb', 'pounds': 'lb', 'months': 'month',
                'mo': 'month', 'mos': 'month', 'units': 'unit', 'pages': 'page', 'items': 'item', 'kilometres': 'km',
                'kilometers': 'km', 'metres': 'm', 'meters': 'm', 'metre': 'm', 'meter': 'm', 'millimetres': 'mm', 'millimeters': 'mm',
                'centimetres': 'cm', 'centimeters': 'cm', 'miles': 'mi', 'mile': 'mi', 'litres': 'l', 'liters': 'l', 'litre': 'l',
                'liter': 'l', 'pcs': 'unit', 'pc': 'unit', 'shares': 'share', 'persons': 'person', 'people': 'person'}
FOOTNOTE = re.compile(r'[\u00b9\u00b2\u00b3\u2070-\u2079*\u2020\u2021\u00a7]+(?=\s|$|\))|(?<=\S)\s*\((?:[a-z]|[ivx]{1,4})\)$')
EMPTY_MARKS = {'-', '--', '---', 'n/a', 'na', 'nil', 'none', '\u2014', '\u2013', '\u2012', '\u2212', '\u2015', 'n.a.', '\u2010'}
ID_HEADER = re.compile(r'\b(?:id|ids|no|nos|number|code|codes|cusip|isin|sedol|account|acct|ref|reference|invoice|zip|postal|postcode|'
                       r'phone|tel|fax|ssn|ein|tin|sku|serial|policy|claim|ticket|order|cik|naics|sic|ein|routing|iban|swift|#)\b\.?(?!\s*of\b)')
MONTHS = {m: i + 1 for i, ms in enumerate(['jan january', 'feb february', 'mar march', 'apr april', 'may', 'jun june', 'jul july',
                                          'aug august', 'sep sept september', 'oct october', 'nov november', 'dec december'])
          for m in ms.split()}
CODE_RE = re.compile(r'\(?(?:\d{1,3}[a-z]?|[a-z]|[ivx]{1,4})\)?[.:]?', re.I)   # a form line code: 1, 2a, (b), iv., 12.
SUP_NOTE = re.compile(re.escape(V.SUP) + r'(?:\d{1,2}|[a-z*\u2020\u2021\u00a7])' + re.escape(V.END) + r'(?=\s|$|\))')
LINE_CODE = re.compile(r'\d{1,3}[a-zA-Z]')   # `2a`: a line code, never "2 with unit a"


# ---------------------------------------------------------------- normalisation

@lru_cache(maxsize=1 << 18)
def clean(s):
    """Presentation cleanup shared by both sides: entities, footnote markers, NFKC, invisible characters, v4 script
    markers, Markdown escapes and emphasis."""
    s = html.unescape('' if s is None else str(s))
    if s.strip() not in EMPTY_MARKS and not re.search('10[\u207a\u207b]?[\u2070\u00b9\u00b2\u00b3\u2074-\u2079]', s):
        s = FOOTNOTE.sub('', s.strip())   # 1,236\u00b9 is 1,236 with a footnote, not 12361 (but 10\u207b\u2075 is a power)
    s = SUP_NOTE.sub('', s)   # v4's ^1 footnote
    s = unicodedata.normalize('NFKC', s)
    s = ZW.sub('', s).replace(V.SUP, '').replace(V.SUB, '').replace(V.END, '')
    s = re.sub(r'\\([\\`*_{}\[\]()#+\-.!|$%&<>~])', r'\1', s)
    s = re.sub(r'\*\*|__|~~', '', s)
    s = s.strip().strip('*').strip()
    return ' '.join(s.split())


@lru_cache(maxsize=1 << 18)
def is_empty_mark(s):
    """A dash, `n/a`, `nil`, `none`, a blank form field `( )` or `____`: a cell that states "no value", read like an
    empty cell."""
    t = clean(s).casefold()
    return t in EMPTY_MARKS or bool(t) and re.fullmatch(r'\(\s*\)|[_\s]{2,}|\.{2,}|\$?\s*\(\s*\)', t) is not None


@lru_cache(maxsize=1 << 18)
def cosmetic(s):
    """The form under which differences are nearly free: case, dash and underscore variants, quotes, whitespace,
    trailing . : ; , punctuation."""
    s = clean(s).casefold().translate(QUOTES)
    s = re.sub('[' + re.escape(DASHES) + ']', '-', s)
    s = re.sub(r'\s+', '', s)
    return re.sub(r'[.:;,]+$', '', s)


@lru_cache(maxsize=1 << 18)
def tnorm(s):
    """Like `cosmetic` but keeps word boundaries: the form tokenised for bags, recall and vocabularies."""
    s = clean(s).casefold().translate(QUOTES)
    return re.sub('[' + re.escape(DASHES) + ']', '-', s)


def unit_norm(u):
    u = ' '.join(u.casefold().replace('(', ' ').replace(')', ' ').split()).strip(' .,:;*')
    u = u.replace('in ', '', 1) if u.startswith('in ') else u
    return UNIT_ALIASES.get(u, u)


@lru_cache(maxsize=1 << 18)
def unit_tokens(text):
    """Normalised unit tokens of a unit or header text: currency symbols, %, and words through the alias list."""
    return {UNIT_ALIASES.get(t, t) for t in re.findall(r"[%$\u20ac\u00a3\u00a5\u20b9]|'000s?|[a-z]+", (text or '').casefold())}


@lru_cache(maxsize=1 << 18)
def split_unit(u):
    """(scale, base unit) of a normalised unit: `$ million` -> (1e6, '$'), `thousand` -> (1e3, '')."""
    toks = (u or '').split()
    scale, rest = 1.0, []
    for t in toks:
        if t in SCALES:
            scale *= SCALES[t]
        else:
            rest.append(t)
    return scale, unit_norm(' '.join(rest))


def detect_locale(cells):
    """'.' (dot decimal, comma thousands; the default) or ',' (comma decimal, dot thousands), from unambiguous
    evidence only: both separators in one number, a separator followed by other than three digits, or repeated groups."""
    dot = comma = 0
    for c in cells:
        for n in NUM_RE.findall(c or ''):
            if ',' in n and '.' in n:
                if n.rfind('.') > n.rfind(','):
                    dot += 1
                else:
                    comma += 1
            elif n.count(',') > 1:
                dot += 1
            elif n.count('.') > 1:
                comma += 1
            elif re.fullmatch(r'\d+,\d{1,2}|\d+,\d{4,}', n):
                comma += 1
            elif re.fullmatch(r'\d+\.\d{1,2}|\d+\.\d{4,}|0\.\d+', n):
                dot += 1
    return ',' if comma > dot else '.' if dot else None


def number_value(n, locale='.'):
    """The value of a digit string under one locale (v5.0 accepted any reading, so 78.875 = 78875 scored 1.0).
    Unambiguous forms read the same under both: `1,234.5` = `1.234,5`; a separator followed by other than three
    digits, or a leading `0`, is a decimal point. Only `d,ddd` / `d.ddd` depends on the locale."""
    dec, th = ('.', ',') if locale == '.' else (',', '.')
    try:
        if ',' in n and '.' in n:
            last = '.' if n.rfind('.') > n.rfind(',') else ','
            other = ',' if last == '.' else '.'
            return float(n.replace(other, '').replace(last, '.'))
        for sep in (',', '.'):
            if sep in n:
                parts = n.split(sep)
                if len(parts) > 2:
                    return float(n.replace(sep, ''))   # repeated groups (also Indian 12,34,567) are thousands
                head, tail = parts
                if len(tail) != 3 or head in ('0', '') or sep == dec:
                    return float(head + '.' + tail) if len(tail) != 3 or head in ('0', '') or sep == dec else None
                return float(head + tail)              # the locale's thousands separator
        return float(n)
    except ValueError:
        return None


def number_candidates(n, locale='.'):
    """Kept for callers of v5.0: the single reading of `n` under `locale`, as a set."""
    v = number_value(n, locale)
    return set() if v is None else {v}


@lru_cache(maxsize=1 << 18)
def parse_number(s, locale='.'):
    """A cell holding one number, with optional sign, currency, a short unit or scale. Returns (values, negative, unit)
    or None when the cell is not a single number (text, two numbers, a date, a line code, a broken number)."""
    t = clean(s)
    if not t or len(t) > 40:
        return None
    if LINE_CODE.fullmatch(t) and t[-1] not in 'kKMB':
        return None
    t = DIGIT_GROUP_SPACE.sub('', t)
    m = re.fullmatch(r'([-+\u2212]?\d+(?:\.\d+)?)\s*(?:[eE]([-+\u2212]?\d+)|[x\u00d7]\s*10\^?\(?([-+\u2212]?\d+)\)?)', t)
    if m:   # scientific notation: 1.2e-5, 1.2 x 10^-5 (NFKC turns a superscript exponent into digits)
        mantissa = m.group(1).replace('\u2212', '-')
        exponent = (m.group(2) or m.group(3)).replace('\u2212', '-')
        v = float(f'{mantissa}e{exponent}')
        if not isfinite(v) or (v == 0 and float(mantissa) != 0):
            return None
        return frozenset({abs(v)}), v < 0, ''
    found = NUM_RE.findall(t)
    if len(found) != 1:
        return None
    m = NUM_RE.search(t)
    before, after = t[:m.start()], t[m.end():]
    if re.search(r'[A-Za-z]$', before) or re.match(r'[A-Za-z]{1}\d', after) or re.search(r'[!|]', before + after):
        return None
    prefix = re.sub(r'[\s()\-\u2010\u2011\u2012\u2013\u2014\u2212\ufe63\uff0d+<>~\u2248' + re.escape(CURRENCY) + ']', '', before).casefold()
    if prefix and prefix not in CURRENCY_CODES:
        return None   # a code such as SO-12 or INV-2041, not a number
    minus = '[' + re.escape('-\u2010\u2011\u2012\u2013\u2014\u2212\ufe63\uff0d') + ']'
    neg = bool(re.search(minus + r'\s*[' + re.escape(CURRENCY) + r']?\s*$', before)) or ('(' in before and ')' in after) \
        or bool(re.match(minus + r'\s*$', after))   # trailing minus: 11-
    residue = re.sub(r'[()\-\u2010\u2011\u2012\u2013\u2014\u2212\ufe63\uff0d+\s]', ' ', before + ' ' + after)
    residue = ' '.join(residue.split())
    if len(re.findall(r'[^\W\d_]+', residue)) > 2 or len(residue) > 14:
        return None
    v = number_value(found[0], locale)
    if v is None:
        return None
    return frozenset({v}), neg, unit_norm(residue)


@lru_cache(maxsize=1 << 18)
def scale_of(text):
    t = ' ' + (text or '').casefold() + ' '
    for word, k in sorted(SCALES.items(), key=lambda kv: -len(kv[0])):
        if len(word) <= 2:
            if re.search(r'[\s($]' + re.escape(word) + r'[\s).,]', t):
                return k
        elif re.search(r'(?<![a-z])' + re.escape(word) + r'(?![a-z])', t):
            return k
    return 1.0


@lru_cache(maxsize=1 << 18)
def parse_date(s):
    """(year, month, day) of a cell that is one calendar date, or None. Numeric day/month order is read only when it
    is unambiguous (a part above 12, or day equal to month); ISO and written months always are."""
    t = clean(s).casefold().replace(',', ' ').replace('.', ' ')
    t = ' '.join(t.split())
    m = re.fullmatch(r'(\d{4})[-/ ](\d{1,2})[-/ ](\d{1,2})', t)
    if m:
        y, mo, d = map(int, m.groups())
        return (y, mo, d) if 1 <= mo <= 12 and 1 <= d <= 31 else None
    m = re.fullmatch(r'(\d{1,2})[-/ ](\d{1,2})[-/ ](\d{4})', t)
    if m:
        a, b, y = map(int, m.groups())
        if a == b or (a > 12 and b <= 12):
            return (y, b, a) if a <= 31 else None
        if b > 12 and a <= 12:
            return (y, a, b) if b <= 31 else None
        return None
    m = re.fullmatch(r'(\d{1,2})(?:st|nd|rd|th)? ([a-z]+) (\d{4})', t) or re.fullmatch(r'([a-z]+) (\d{1,2})(?:st|nd|rd|th)? (\d{4})', t)
    if m:
        a, b, y = m.groups()
        d, mon = (a, b) if a.isdigit() else (b, a)
        if mon in MONTHS:
            return int(y), MONTHS[mon], int(d)
    return None


@lru_cache(maxsize=1 << 18)
def is_id_context(ctx):
    return bool(ID_HEADER.search((ctx or '').casefold()))


def is_year(v, raw):
    return 1900 <= v <= 2100 and float(v).is_integer() and re.fullmatch(r'\d{4}', raw or '') is not None


# ---------------------------------------------------------------- cell credit

def _sides(ctx):
    """Header context as (gold side, predicted side); a plain string is shared by both."""
    return ctx if isinstance(ctx, tuple) else (ctx or '', ctx or '')


def _effective(num, side_ctx):
    """Readings of a parsed number with every scale applied: the unit's own scale, else the header's. A value whose
    scale comes only from the header also keeps its raw reading (a reader who writes 1,234,000,000 under "in millions"
    has applied the header)."""
    v = next(iter(num[0]))
    v = -v if num[1] else v
    us, _ = split_unit(num[2])
    if us != 1.0:
        return [v * us]
    hs = scale_of(side_ctx)
    return [v * hs, v] if hs != 1.0 else [v]


def numeric_credit(g, p, ctx='', ident=False):
    """(credit, kind) for two parsed numbers, after each side's scale (unit, else header). Equal values score 1; a
    sign flip 0.1; otherwise credit falls with the relative error, so a 1000x scale or a moved decimal point earns ~0.
    Identifiers and years have no near misses: any other value is ID_ERROR."""
    gc, pc = _sides(ctx)
    ge, pe = _effective(g, gc), _effective(p, pc)
    if not all(isfinite(value) for value in (*ge, *pe)):
        return 0.0, 'wrong'
    if ident:
        return (1.0, 'equal') if any(a == b for a in ge for b in pe) else (ID_ERROR, 'id_error')
    if any(abs(a - b) <= 1e-9 * max(1.0, abs(a)) for a in ge for b in pe):
        return 1.0, 'equal'
    if any(abs(a + b) <= 1e-9 * max(1.0, abs(a)) and a for a in ge for b in pe):
        return SIGN_FLIP, 'sign_flip'
    a, b = ge[0], pe[0]
    rel = abs(a - b) / max(abs(a), 1e-9)
    return WRONG_NUMBER_MAX / (1 + rel / REL_SCALE), 'digit_error'


def _skeleton(s):
    return re.sub(r'\d+(?:[.,]\d+)*', '#', s)


def token_credit(g, p, ident=False):
    """(credit, kind) for two single tokens of text."""
    if g == p:
        return 1.0, 'equal'
    cg, cp = cosmetic(g), cosmetic(p)
    if cg == cp:
        return COSMETIC, 'cosmetic'
    ng, np_ = parse_number(g), parse_number(p)
    if ng and np_:
        return numeric_credit(ng, np_, ident=ident)
    if '!' in cp + cg and len(cg) == len(cp) and cg.translate(BANG_MAP) == cp.translate(BANG_MAP):
        return BANG, 'broken_number' if ng else 'bang'
    if ng and not np_ and NUM_RE.search(cg) and cg.translate(CONFUSABLE) == cp.translate(CONFUSABLE):
        return BROKEN_NUMBER, 'broken_number'
    if not ng and len(cg) == len(cp) and cg.translate(CONFUSABLE) == cp.translate(CONFUSABLE):
        return OCR_CONFUSION, 'ocr_confusion'
    if {cg[:1], cp[:1]} in ({'<', '>'}, {'+', '-'}) and cg[1:] == cp[1:]:
        return SIGN_FLIP, 'sign_flip'
    if len(cg) == len(cp) and all(a == b or (a in MEANING or a == '-') and (b in MEANING or b == '-') for a, b in zip(cg, cp)):
        return MEANING_PUNCT, 'meaning_punct'
    if NUM_RE.search(cg) and _skeleton(cg) == _skeleton(cp) and NUM_RE.search(cp):
        if re.search('[a-z]', _skeleton(cg)) or ident:
            return ID_ERROR, 'id_error'   # a code or identifier (INV-2041): a digit error is wrong data
        gn, pn = NUM_RE.findall(cg), NUM_RE.findall(cp)
        cs = [numeric_credit(parse_number(a), parse_number(b))[0] for a, b in zip(gn, pn) if parse_number(a) and parse_number(b)]
        if len(cs) == len(gn):
            return min(cs), 'digit_error'   # a range or ratio (10-20 vs 10-30): its worst number
    r = SequenceMatcher(None, cg, cp, autojunk=False).ratio()
    return (0.5 * r, 'fuzzy') if r >= FUZZY_FLOOR else (0.0, 'wrong')


def identifier_credit(gold, pred):
    def canonical(text):
        text = text.replace('\u2212', '-')
        # Allow conventional integer digit groups without rounding the identifier.
        if re.fullmatch(r'[+-]?\d{1,3}(?P<sep>[,.])\d{3}(?:(?P=sep)\d{3})*', text):
            text = text.replace(',', '').replace('.', '')
        return text

    g, p = canonical(gold), canonical(pred)
    if g == p:
        return 1.0, 'equal', None
    if g.isdecimal() and p.isdecimal() and g.lstrip('0') == p.lstrip('0'):
        return LEADING_ZEROS, 'id_error', None
    return ID_ERROR, 'id_error', None


def cell_credit(g, p, ctx='', locale='.'):
    """(credit, kind, unit_ok) for a gold cell against a predicted cell. `ctx` is the header context of the gold
    cell (its column headers, the header rows and its row labels) where a stated unit or scale lives: a string shared
    by both sides, or (gold side, predicted side). `locale` is the table's decimal separator. unit_ok is None when no
    unit is involved."""
    g, p = clean(g), clean(p)
    if is_empty_mark(g):
        g = ''
    if is_empty_mark(p):
        p = ''
    if not g:
        return (1.0 if not p else 0.0), 'equal', None
    if not p:
        return 0.0, 'missing', None
    gc, pc = _sides(ctx)
    ident = is_id_context(gc)
    gd, pd = parse_date(g), parse_date(p)
    if gd and pd:
        return (1.0 if g == p else COSMETIC, 'equal', None) if gd == pd else (ID_ERROR, 'id_error', None)
    ng = parse_number(g, locale)
    if ng:
        np_ = parse_number(p, locale)
        if np_:
            graw = NUM_RE.search(g).group(0) if NUM_RE.search(g) else ''
            praw = NUM_RE.search(p).group(0) if NUM_RE.search(p) else ''
            year = is_year(next(iter(ng[0])), graw) and is_year(next(iter(np_[0])), praw) and not ng[2] and not np_[2]
            gold_id = DIGIT_GROUP_SPACE.sub('', g)
            pred_id = DIGIT_GROUP_SPACE.sub('', p)
            lead0 = re.fullmatch(r'0\d+', gold_id) is not None
            if ident or ((year or lead0) and not ng[2] and not np_[2]):
                return identifier_credit(gold_id, pred_id)
            credit, kind = numeric_credit(ng, np_, ctx)
            gs, gu = split_unit(ng[2])
            ps, pu = split_unit(np_[2])
            if not ng[2] and not np_[2]:
                return credit, kind, None
            if gu == pu:
                return credit, kind, True
            if {gu, pu} in ({'<', '>'}, {'\u2264', '\u2265'}, {'<', '\u2265'}, {'>', '\u2264'}):
                return min(credit, SIGN_FLIP), 'sign_flip', None   # <5 vs >5 reverses the meaning
            if not gu or not pu:
                diff = gu or pu
                if unit_tokens(diff) <= unit_tokens(gc) | unit_tokens(pc):
                    return credit, kind, True   # the unit stated once in the header, and on (or off) the values
                return credit * UNIT_MISSING, kind, False
            return credit * UNIT_ERROR, kind, False
        if cosmetic(g) == cosmetic(p):
            return COSMETIC, 'cosmetic', None
        c, kind = token_credit(g.replace(' ', ''), p.replace(' ', ''))
        if kind in ('broken_number', 'bang'):
            return min(c, BROKEN_NUMBER if kind == 'broken_number' else BANG), 'broken_number', None
    if g == p:
        return 1.0, 'equal', None
    if cosmetic(g) == cosmetic(p):
        return COSMETIC, 'cosmetic', None
    gt, pt = g.split(), p.split()
    if len(gt) == 1 and len(pt) == 1:
        c, kind = token_credit(gt[0], pt[0], ident)
        return c, kind, None
    sm = SequenceMatcher(None, [cosmetic(x) for x in gt], [cosmetic(x) for x in pt], autojunk=False)
    total, np_eff, kinds = 0.0, 0, Counter()
    for op, i1, i2, j1, j2 in sm.get_opcodes():
        if op == 'equal':
            total += sum(1.0 if gt[i1 + k] == pt[j1 + k] else COSMETIC for k in range(i2 - i1)); np_eff += i2 - i1
        elif op == 'delete':
            pass
        elif op == 'insert':
            np_eff += j2 - j1
        elif cosmetic(''.join(gt[i1:i2])) == cosmetic(''.join(pt[j1:j2])):
            total += COSMETIC * (i2 - i1); np_eff += i2 - i1
        else:
            for k in range(min(i2 - i1, j2 - j1)):
                c, kind = token_credit(gt[i1 + k], pt[j1 + k], ident)
                total += c; kinds[kind] += 1
            np_eff += j2 - j1
    credit = 2 * total / (len(gt) + np_eff) if gt or np_eff else 1.0
    kind = 'ocr_confusion' if kinds['ocr_confusion'] else 'id_error' if kinds['id_error'] else 'wrong' if credit < 0.5 else 'partial'
    return min(credit, 1.0), kind, None


# ---------------------------------------------------------------- table model

class Table:
    """A table as the scorer sees it: the filled grid (a span's value in every cell it covers), the anchor of every
    cell, header rows, and how it was found (html, pipe, latex, text, record, json)."""

    def __init__(self, grid, anchors=None, header_rows=1, kind='pipe', stub_cols=None):
        grid = [list(r) if isinstance(r, (list, tuple)) else [r] for r in (grid or [])]
        width = max((len(r) for r in grid), default=0)
        self.grid = [[clean(c) for c in r] + [''] * (width - len(r)) for r in grid]
        self.n, self.w = len(self.grid), width
        self.anchor = anchors or {(r, c): (r, c) for r in range(self.n) for c in range(self.w)}
        try:
            header_rows = int(header_rows if header_rows is not None else 1)
        except (TypeError, ValueError):
            header_rows = 1
        self.header_rows = min(max(header_rows, 0), self.n)
        self.kind = kind
        self.rects = {}
        for (r, c), a in self.anchor.items():
            ar, ac, rr, cc = self.rects.get(a, (a[0], a[1], a[0], a[1]))
            self.rects[a] = (ar, ac, max(rr, r), max(cc, c))
        self.code_cols = set()
        self.stub = [c for c in stub_cols if isinstance(c, int) and 0 <= c < self.w] if stub_cols is not None else self._stub_cols()
        self._locale = None

    @classmethod
    def from_spans(cls, grid, spans, header_rows=1, kind='html', stub_cols=None):
        """Anchor grid (span text at its top-left cell) plus [row, col, rowspan, colspan] rectangles."""
        g = [[('' if c is None else str(c)) for c in (r if isinstance(r, (list, tuple)) else [r])] for r in (grid or [])]
        anchors = {}
        width = max((len(r) for r in g), default=0)
        for r in g:
            r.extend([''] * (width - len(r)))
        for sp in spans or []:
            try:
                r0, c0, rs, cs = (int(x) for x in sp)
            except (TypeError, ValueError):
                continue
            if not (0 <= r0 < len(g) and 0 <= c0 < width):
                continue
            for r in range(r0, min(r0 + max(rs, 1), len(g))):
                for c in range(c0, min(c0 + max(cs, 1), width)):
                    anchors[r, c] = (r0, c0)
                    g[r][c] = g[r0][c0]
        full = {(r, c): anchors.get((r, c), (r, c)) for r in range(len(g)) for c in range(width)}
        return cls(g, full, header_rows, kind, stub_cols)

    @classmethod
    def from_v4(cls, t, kind):
        """A v4 Doc table: filled grid plus the set of covered (non-anchor) positions."""
        grid, covered = t['grid'], t.get('spans') or set()
        anchors = {}
        for r, row in enumerate(grid):
            for c, _ in enumerate(row):
                if (r, c) not in covered:
                    anchors[r, c] = (r, c)
                    continue
                left = anchors.get((r, c - 1)) if c and grid[r][c - 1] == grid[r][c] else None
                up = anchors.get((r - 1, c)) if r and r - 1 < len(grid) and c < len(grid[r - 1]) and grid[r - 1][c] == grid[r][c] else None
                if left and up and left != up:
                    anchors[r, c] = up if up[1] == c else left
                else:
                    anchors[r, c] = left or up or (r, c)
        return cls(grid, anchors, t.get('header_rows', 1), kind)

    def origin(self, r, c):
        return self.anchor.get((r, c), (r, c)) == (r, c)

    def column(self, c):
        return [self.grid[r][c] for r in range(self.header_rows, self.n) if self.grid[r][c] and self.origin(r, c)]

    def _is_code_col(self, c):
        """A form's line-code column (1, 2a, 2b, 3 or a, b, c): short codes beside a column of text labels."""
        vals = self.column(c)
        if len(vals) < 2 or c + 1 >= self.w or not all(len(v) <= 5 and CODE_RE.fullmatch(v) for v in vals):
            return False
        nxt = self.column(c + 1)
        return bool(nxt) and sum(1 for v in nxt if parse_number(v)) / len(nxt) < 0.5

    def _stub_cols(self):
        """Row-label columns: the leading non-numeric columns of the data rows (at most 3, never every column), plus a
        line-code column in front of them (v5.0 read `2a` as 2 with unit `a`, so form code columns were values)."""
        stub = []
        numeric_any = False
        for c in range(self.w):
            vals = self.column(c)
            num = sum(1 for v in vals if parse_number(v)) / len(vals) if vals else 0.0
            numeric_any |= num >= 0.5
        c = 0
        while c < min(self.w - 1, 4) and len(stub) < 3:
            if self._is_code_col(c):
                stub.append(c); self.code_cols.add(c); c += 1
                continue
            vals = self.column(c)
            if vals and sum(1 for v in vals if parse_number(v)) / len(vals) >= 0.5:
                break
            stub.append(c)
            if not numeric_any:
                break
            c += 1
        return stub

    @property
    def locale(self):
        if self._locale is None:
            self._locale = detect_locale(self.grid[r][c] for r in range(self.n) for c in range(self.w)) or ''
        return self._locale or None

    def section_rows(self):
        """Data rows holding a single distinct non-empty value across several columns: group labels, keys."""
        out = set()
        for r in range(self.header_rows, self.n):
            vals = {v for v in self.grid[r] if v}
            if self.w > 2 and len(vals) == 1 and not parse_number(next(iter(vals))):
                if sum(1 for c in range(self.w) if self.grid[r][c]) == 1 or len({self.anchor[r, c] for c in range(self.w) if self.grid[r][c]}) == 1:
                    out.add(r)
        return out

    def is_key(self, r, c):
        return r < self.header_rows or c in self.stub or r in self._sections

    def prepare(self):
        self._sections = self.section_rows()
        return self

    def text(self):
        return ' '.join(self.grid[r][c] for r in range(self.n) for c in range(self.w) if self.grid[r][c] and self.origin(r, c))

    def transposed(self):
        """Rows as columns: a table written with its row labels across the top."""
        grid = [[self.grid[r][c] for r in range(self.n)] for c in range(self.w)]
        anchors = {(c, r): (a[1], a[0]) for (r, c), a in self.anchor.items()}
        return Table(grid, anchors, 1, self.kind)

    def merged_codes(self, c0):
        """This table with line-code column c0 joined into the label column after it (`2a` + `Separate loss` ->
        `2a Separate loss`), the form a reader writes when it merges them; the label column keeps its header."""
        grid = []
        for r in range(self.n):
            row = list(self.grid[r])
            code, label = row[c0], row[c0 + 1]
            row[c0 + 1] = label if r < self.header_rows and label else ' '.join(x for x in (code, label) if x)
            grid.append(row[:c0] + row[c0 + 1:])
        anchors = {}
        for (r, c), a in self.anchor.items():
            if c == c0:
                continue
            nc, na = (c - 1 if c > c0 else c), (a[1] - 1 if a[1] > c0 else a[1])
            anchors[r, nc] = (a[0], na)
        stub = sorted({(c - 1 if c > c0 else c) for c in self.stub if c != c0})
        return Table(grid, anchors, self.header_rows, self.kind, stub)


def concat(tables):
    if len(tables) == 1:
        return tables[0]
    grid, anchors, off = [], {}, 0
    width = max(t.w for t in tables)
    for t in tables:
        for r in range(t.n):
            grid.append(t.grid[r] + [''] * (width - t.w))
            for c in range(width):
                a = t.anchor.get((r, c), (r, c))
                anchors[r + off, c] = (a[0] + off, a[1])
        off += t.n
    return Table(grid, anchors, tables[0].header_rows, tables[0].kind)


# ---------------------------------------------------------------- finding rows in text

def _numeric_token(t):
    return bool(NUM_RE.search(t)) and parse_number(t) is not None


def split_row(line):
    """Fields of one row-like line, 'SEP' for a pipe delimiter row, or None for a line that is not a row."""
    s = line.strip()
    if not s or s.startswith('```') or s.startswith('#'):
        return None
    s = re.sub(r'^(?:[-*+\u2022]\s+)', '', s).replace('**', '')
    if s.count('|') >= 2 or (s.startswith('|') and s.count('|') >= 1):
        body = s.strip()
        body = body[1:] if body.startswith('|') else body
        body = body[:-1] if body.endswith('|') else body
        fields = [f.strip() for f in body.split('|')]
        if fields and all(re.fullmatch(r':?-{2,}:?', f) for f in fields if f):
            return 'SEP'
        # a pipe row keeps its empty cells: `| 1 Income | | |` is a label with blank values, not prose
        return fields if len(fields) >= 2 and any(fields) else None
    elif '\t' in s:
        fields = [f.strip() for f in s.split('\t')]
    elif re.search(r'\S {2,}\S', s):
        fields = [f.strip() for f in re.split(r' {2,}', s)]
    elif s.count(';') >= 1 and all(0 < len(f.strip()) <= 60 for f in s.split(';')):
        fields = [f.strip() for f in s.split(';')]
    elif re.match(r'^[^:]{1,50}:\s+\S', s) and len(s.split(':', 1)[1]) <= 80 and not s.rstrip().endswith(':'):
        k, v = s.split(':', 1)
        fields = [k.strip(), v.strip(), KV]
    else:
        toks = s.split()
        if sum(_numeric_token(t) for t in toks) < 2:
            return None
        fields, buf = [], []
        for t in toks:
            if _numeric_token(t):
                if buf:
                    fields.append(' '.join(buf)); buf = []
                fields.append(t)
            else:
                buf.append(t)
        if buf:
            fields.append(' '.join(buf))
    while fields and not fields[-1]:
        fields.pop()
    return fields if sum(1 for f in fields if f and f is not KV) >= 2 else None


LATEX_ENV = re.compile(r'\\begin\{(tabular\*?|tabularx|longtable|array)\}')
LATEX_RULES = re.compile(r'\\(?:hline|toprule|midrule|bottomrule|endhead|endfirsthead|endfoot|endlastfoot|cline\{[^}]*\}|cmidrule(?:\([^)]*\))?\{[^}]*\})')


def _latex_arg(s, i):
    """The balanced {...} argument starting at s[i] == '{'; returns (content, index after it)."""
    depth, j = 0, i
    while j < len(s):
        if s[j] == '{':
            depth += 1
        elif s[j] == '}':
            depth -= 1
            if not depth:
                return s[i + 1:j], j + 1
        j += 1
    return s[i + 1:], len(s)


def latex_blocks(md):
    """(start, end, body) of each closed tabular-like environment; an unterminated \\begin is skipped in linear time
    (v5.0's lazy regex was quadratic on 3,000 unterminated environments)."""
    out, pos = [], 0
    md = md or ''
    while True:
        m = LATEX_ENV.search(md, pos)
        if not m:
            return out
        end_tag = '\\end{' + m.group(1) + '}'
        k = md.find(end_tag, m.end())
        if k < 0:
            pos = m.end()
            continue
        i = m.end()
        for _ in range(2):   # optional [pos] / {width} and the column spec
            while i < k and md[i] in ' \t\n':
                i += 1
            if i < k and md[i] == '[':
                j = md.find(']', i)
                i = j + 1 if 0 <= j < k else i
            if i < k and md[i] == '{':
                _, i = _latex_arg(md, i)
                if m.group(1) not in ('tabular*', 'tabularx'):
                    break
        out.append((m.start(), k + len(end_tag), md[i:k]))
        pos = k + len(end_tag)


def _latex_text(s):
    s = s.strip()
    for _ in range(4):
        s = re.sub(r'\\(?:textbf|textit|emph|text|mathrm|textrm|underline|textsc|mbox|makecell)\s*\{((?:[^{}]|\{[^{}]*\})*)\}', r'\1', s)
    s = re.sub(r'\\(?:newline|linebreak)\b|\\\\', ' ', s)
    s = re.sub(r'\\([%&$#_{}])', r'\1', s)
    s = re.sub(r'\$([^$]*)\$', r'\1', s)
    return ' '.join(s.replace('{', '').replace('}', '').split())


def latex_tables(md):
    """LaTeX tabular environments as tables; \\multicolumn and \\multirow become spans."""
    out = []
    for _, _, body in latex_blocks(md):
        body = LATEX_RULES.sub(' ', body)
        rows = [r for r in re.split(r'(?<!\\)\\\\(?:\[[^\]]*\])?', body) if r.strip()]
        occupied, anchor, pending = {}, {}, {}
        for r, row in enumerate(rows):
            c = 0
            for cell in re.split(r'(?<!\\)&', row):
                while (r, c) in occupied:
                    c += 1
                cell = cell.strip()
                rs = cs = 1
                mc = re.match(r'\\multicolumn\s*\{(\d+)\}\s*\{[^{}]*\}\s*', cell)
                if mc:
                    cs = int(mc.group(1)); cell = _latex_arg(cell, mc.end())[0].strip()
                mr = re.match(r'\\multirow\s*\{(-?\d+)\}\s*(?:\[[^\]]*\])?\s*\{[^{}]*\}\s*', cell)
                if mr:
                    rs = abs(int(mr.group(1))) or 1; cell = _latex_arg(cell, mr.end())[0].strip()
                text = _latex_text(cell)
                if not text and (r, c) in pending:
                    # LaTeX writes an empty cell under a \multirow; it belongs to the span above
                    src = pending[r, c]
                    for dc in range(src[2]):
                        occupied[r, c + dc] = occupied[src[0], src[1]]
                        anchor[r, c + dc] = src[:2]
                    c += src[2]
                    continue
                for dc in range(min(cs, 50)):
                    occupied[r, c + dc] = text
                    anchor[r, c + dc] = (r, c)
                for dr in range(1, min(rs, 200)):
                    pending[r + dr, c] = (r, c, min(cs, 50))
                c += cs
        if not occupied:
            continue
        n = max(r for r, _ in occupied) + 1
        w = max(c for _, c in occupied if any(occupied.get((r, c)) for r in range(n))) + 1 if any(occupied.values()) else 1
        grid = [[occupied.get((r, c), '') for c in range(w)] for r in range(n)]
        anchors = {(r, c): anchor.get((r, c), (r, c)) for r in range(n) for c in range(w)}
        out.append(Table(grid, anchors, 1, 'latex'))
    return out


def _strip_html_tables(md):
    """The text outside <table>...</table> (linear scan; an unclosed <table> keeps the rest)."""
    out, pos, low = [], 0, md.lower()
    while True:
        i = low.find('<table', pos)
        if i < 0:
            out.append(md[pos:]); return '\n\n'.join(out)
        j = low.find('</table>', i)
        if j < 0:
            out.append(md[pos:]); return '\n\n'.join(out)
        out.append(md[pos:i]); pos = j + len('</table>')


def _outside_tables(md):
    md = _strip_html_tables(md or '')
    parts, pos = [], 0
    for a, b, _ in latex_blocks(md):
        parts.append(md[pos:a]); pos = b
    parts.append(md[pos:])
    md = '\n\n'.join(parts)
    md = re.sub(r'<br\s*/?>', '\n', md, flags=re.I)
    return re.sub(r'</?[A-Za-z][^>]*>', ' ', md)


def text_tables(md):
    """Row-like blocks (two or more consecutive row lines) outside HTML and LaTeX tables."""
    md = _outside_tables(md)
    out, cur = [], []

    def flush():
        kv = bool(cur) and cur[0][-1] is KV
        for r in cur:
            if r and r[-1] is KV:
                r.pop()
        if len(cur) >= 2:
            width = max(len(r) for r in cur)
            grid = [r + [''] * (width - len(r)) for r in cur]
            first_numeric = any(_numeric_token(f) for f in grid[0])
            rest_numeric = any(_numeric_token(f) for r in grid[1:] for f in r)
            out.append(Table(grid, None, 1 if (not kv and not first_numeric and rest_numeric) else 0, 'text'))
        cur.clear()

    prev = ''
    for line in md.split('\n'):
        fields = split_row(line)
        if fields == 'SEP':
            continue
        if fields:
            if not cur and prev and len(prev.split()) == len(fields) and not any(_numeric_token(t) for t in prev.split()):
                cur.append(prev.split())   # a one-word-per-column header line above space-separated rows
            cur.append(fields)
        else:
            flush()
            prev = line.strip()
    flush()
    return out


# ---------------------------------------------------------------- record forms: JSON, record blocks, one record per line

def _jcell(v):
    if v is None:
        return ''
    if isinstance(v, bool):
        return 'true' if v else 'false'
    if isinstance(v, (int, float)):
        return repr(v) if isinstance(v, float) and not v.is_integer() else str(int(v)) if isinstance(v, float) else str(v)
    if isinstance(v, str):
        return v
    return json.dumps(v, ensure_ascii=False)


def _records_table(records, label_header=None, kind='record'):
    """A table from records [(label or None, [(key, value), ...]), ...]: one header row (the ordered union of keys),
    one row per record. None when fewer than two records share a key."""
    keys = []
    for _, kv in records:
        for k, _ in kv:
            if k not in keys:
                keys.append(k)
    if len(records) < 2 or not keys:
        return None
    common = Counter(k for _, kv in records for k in {k for k, _ in kv})
    if max(common.values()) < 2:
        return None
    has_label = any(lab is not None for lab, _ in records)
    head = ([label_header or ''] if has_label else []) + keys
    rows = [head]
    for lab, kv in records:
        d = dict(kv)
        rows.append(([lab or ''] if has_label else []) + [d.get(k, '') for k in keys])
    return Table(rows, None, 1, kind)


def _json_tables_of(obj, depth=0):
    if depth > 3:
        return []
    if isinstance(obj, list) and len(obj) >= 2 and all(isinstance(x, dict) for x in obj):
        t = _records_table([(None, [(str(k), _jcell(v)) for k, v in x.items()]) for x in obj], kind='json')
        return [t] if t else []
    if isinstance(obj, list) and len(obj) >= 2 and all(isinstance(x, list) for x in obj):
        grid = [[_jcell(v) for v in x] for x in obj]
        return [Table(grid, None, 1 if all(isinstance(v, str) for v in obj[0]) else 0, 'json')]
    if isinstance(obj, dict):
        vals = list(obj.values())
        if len(vals) >= 2 and all(isinstance(v, dict) for v in vals):
            t = _records_table([(str(k), [(str(kk), _jcell(vv)) for kk, vv in v.items()]) for k, v in obj.items()], kind='json')
            return [t] if t else []
        out = []
        for v in vals:
            if isinstance(v, (list, dict)):
                out += _json_tables_of(v, depth + 1)
        return out
    return []


def json_tables(md):
    """JSON in the page (a fenced block, or a whole block that parses): arrays of objects, objects of objects and
    arrays of arrays become tables."""
    out = []
    blocks = [m.group(1) for m in re.finditer(r'```[a-zA-Z]*\s*\n([\s\S]*?)```', md or '')]
    if not blocks and (md or '').strip()[:1] in '[{':
        blocks = [md]
    for b in blocks:
        b = b.strip()
        if not b or b[0] not in '[{' or len(b) > 2_000_000:
            continue
        try:
            obj = json.loads(b)
        except ValueError:
            continue
        out += _json_tables_of(obj)
    return out


KV_LINE = re.compile(r'^\s*(?:[-*+\u2022]\s+)?(?:\*\*)?([^:|\t]{1,60}?)(?:\*\*)?\s*[:=]\s*(?:\*\*)?(.+?)(?:\*\*)?\s*$')


def _kv(line):
    m = KV_LINE.match(line)
    if not m or len(m.group(2)) > 120:
        return None
    return clean(m.group(1)), clean(m.group(2))


def _parts(rest):
    """`Supplier Bremen, Qty 1236, Change 15` -> [(Supplier, Bremen), (Qty, 1236), (Change, 15)]."""
    out = []
    for part in re.split(r'[,;]\s+', rest):
        part = part.strip().rstrip('.')
        if not part:
            continue
        m = re.match(r'^(.{1,40}?)\s*[:=]\s*(.+)$', part)
        if m:
            out.append((clean(m.group(1)), clean(m.group(2))))
            continue
        toks = part.split()
        if len(toks) < 2:
            return None
        if _numeric_token(toks[0]) and not _numeric_token(toks[-1]):
            out.append((clean(' '.join(toks[1:])), clean(toks[0])))   # `1236 units` -> (units, 1236)
        else:
            out.append((clean(' '.join(toks[:-1])), clean(toks[-1])))
    return out if len(out) >= 2 else None


def record_tables(md):
    """Records an LLM reads as rows: blocks of `key: value` lines (one record per block, an optional label line
    above), and one record per line (`- Bolts (Bremen): Qty 1236, Change 15`)."""
    text = _outside_tables(md)
    out = []
    # blocks separated by blank lines
    blocks = [[l for l in b.split('\n') if l.strip()] for b in re.split(r'\n\s*\n', text)]
    recs = []

    def flush():
        if len(recs) >= 2:
            t = _records_table(recs)
            if t:
                out.append(t)
        recs.clear()

    for b in blocks:
        lines = [l for l in b if not l.strip().startswith('```')]
        label = None
        if len(lines) >= 2 and not _kv(lines[0]) and len(lines[0].strip()) <= 60:
            label = clean(re.sub(r'^[#*\-\s]+|[:*\s]+$', '', lines[0]))
            lines = lines[1:]
        kvs = [_kv(l) for l in lines]
        if len(lines) >= 2 and all(kvs) and not any(_parts(v) for _, v in kvs):
            recs.append((label, kvs))
        else:
            flush()
    flush()
    # one record per line
    cur = []
    for line in text.split('\n') + ['']:
        kv = _kv(line)
        parts = _parts(kv[1]) if kv else None
        if kv and parts:
            label, extra = kv[0], []
            m = re.match(r'^(.*?)\s*\(([^()]{1,40})\)$', label)
            if m:
                label, extra = m.group(1), [('', m.group(2))]
            cur.append((label, extra + parts))
        elif line.strip() or not kv:
            if len(cur) >= 2:
                t = _records_table(cur)
                if t:
                    out.append(t)
            cur = []
    return out


# ---------------------------------------------------------------- alignment

def _bag_counter(t, r):
    return Counter(x for c in range(t.w) if t.grid[r][c] for x in V.tokens(tnorm(t.grid[r][c])))


def _f1c(a, b, na, nb):
    if not na and not nb:
        return 1.0
    if len(a) > len(b):
        a, b = b, a
    return 2 * sum(min(v, b[k]) for k, v in a.items() if k in b) / (na + nb)


def _align_rows(n, m, score, cands, thresh=0.3):
    """Monotone row alignment maximizing total similarity, over the candidate pairs only (others score 0); v4's
    align_rows on a sparse matrix."""
    S = {}
    for i, j in cands:
        s = score(i, j)
        if s >= thresh:
            S[i, j] = s
    dp = [[0.0] * (m + 1) for _ in range(n + 1)]
    for i in range(n):
        row, nxt = dp[i], dp[i + 1]
        for j in range(m):
            s = S.get((i, j), -1)
            best = row[j + 1] if row[j + 1] > nxt[j] else nxt[j]
            if s >= 0 and row[j] + s > best:
                best = row[j] + s
            nxt[j + 1] = best
    pairs, i, j = [], n, m
    while i and j:
        s = S.get((i - 1, j - 1), -1)
        if s >= 0 and abs(dp[i][j] - (dp[i - 1][j - 1] + s)) < 1e-9:
            pairs.append((i - 1, j - 1, s)); i -= 1; j -= 1
        elif dp[i][j] == dp[i - 1][j]:
            i -= 1
        else:
            j -= 1
    return list(reversed(pairs))


class _Sim:
    """V.sim with a cache: the alignment compares the same cell pairs many times."""

    def __init__(self):
        self.cache = {}

    def __call__(self, a, b):
        if a == b:
            return 1.0
        if not a or not b:
            return 0.0
        k = (a, b)
        v = self.cache.get(k)
        if v is None:
            v = self.cache[k] = SequenceMatcher(None, a, b, autojunk=False).ratio()
        return v


def _map_columns(gc, pc, rows, gw, pw, sim, sample=60):
    """v4's greedy one-to-one column mapping by summed cell similarity, over at most `sample` aligned rows (evenly
    spaced; the mapping of a long table is settled well before that)."""
    if len(rows) > sample:
        step = len(rows) / sample
        rows = [rows[int(k * step)] for k in range(sample)]
    S = [[0.0] * pw for _ in range(gw)]
    for i, j, _ in rows:
        for c in range(gw):
            g = gc[i][c]
            if not g:
                continue
            for d in range(pw):
                S[c][d] += sim(g, pc[j][d])
    cand = sorted(((S[c][d], c, d) for c in range(gw) for d in range(pw) if S[c][d] > 0), reverse=True)
    mapping, used = {}, set()
    for s, c, d in cand:
        if c not in mapping and d not in used:
            mapping[c] = d; used.add(d)
    return mapping


BAND = 3          # second-pass rows compared: bag F1 >= BAG_CAND, or within BAND rows of the first-pass path
BAG_CAND = 0.2


def align(G, P):
    """Rows: monotone alignment on token bags, a second pass with the column mapping (on likely pairs only: shared
    tokens or near the first path), then a greedy pass that lets leftover rows pair out of order. Columns: greedy
    one-to-one mapping by summed cell similarity."""
    gb = [_bag_counter(G, i) for i in range(G.n)]
    pb = [_bag_counter(P, j) for j in range(P.n)]
    gn = [sum(c.values()) for c in gb]
    pn = [sum(c.values()) for c in pb]
    bag_cache = {}

    def bag(i, j):
        v = bag_cache.get((i, j))
        if v is None:
            v = bag_cache[i, j] = _f1c(gb[i], pb[j], gn[i], pn[j])
        return v

    # candidate pairs share at least one token (inverted index); empty rows pair with empty rows
    index = {}
    for j, c in enumerate(pb):
        for t in c:
            index.setdefault(t, []).append(j)
    if P.n > 40:   # a token on most rows (`Item`, `Total`, `-`) pairs everything with everything; it still counts in F1
        index = {t: js for t, js in index.items() if len(js) <= max(8, P.n // 4)}
    shared = set()
    for i, c in enumerate(gb):
        if not gn[i]:
            shared.update((i, j) for j in range(P.n) if not pn[j])
            continue
        for t in c:
            for j in index.get(t, ()):
                shared.add((i, j))
    gc = [[cosmetic(c) for c in r] for r in G.grid]
    pc = [[cosmetic(c) for c in r] for r in P.grid]
    sim = _Sim()
    rows = _align_rows(G.n, P.n, bag, shared)
    mapping = _map_columns(gc, pc, rows, G.w, P.w, sim)

    def mapped(i, j):
        vals, used = [], set()
        for c in range(G.w):
            g = gc[i][c]
            d = mapping.get(c)
            p = pc[j][d] if d is not None and d < P.w else ''
            if d is not None:
                used.add(d)
            if g or p:
                vals.append(sim(g, p))
        extra = sum(1 for d in range(P.w) if d not in used and pc[j][d])
        return sum(vals) / (len(vals) + extra) if vals or extra else 1.0

    path = {}
    for i, j, _ in rows:
        path[i] = j
    near = set()
    last = 0
    for i in range(G.n):
        j0 = path.get(i, last)
        last = j0 + 1 if i in path else last
        for j in range(max(0, j0 - BAND), min(P.n, j0 + BAND + 1)):
            near.add((i, j))
    cands = near | {ij for ij in shared if bag(*ij) >= BAG_CAND}
    sec = {}

    def second(i, j):
        v = sec.get((i, j))
        if v is None:
            v = sec[i, j] = max(mapped(i, j), 0.8 * bag(i, j))
        return v

    rows = _align_rows(G.n, P.n, second, cands)
    mapping = _map_columns(gc, pc, rows, G.w, P.w, sim)
    R = {i: j for i, j, _ in rows}
    used = set(R.values())
    left_g = [i for i in range(G.n) if i not in R and gn[i]]
    left_p = [j for j in range(P.n) if j not in used and pn[j]]
    if left_g and left_p:
        # leftover rows pair out of order: every leftover pair on a small table, else pairs that share a token
        lp = set(left_p)
        pairs = [(i, j) for i in left_g for j in left_p] if len(left_g) * len(left_p) <= 2500 else \
            sorted(ij for ij in shared if ij[1] in lp and ij[0] not in R)[:200000]
        left = sorted(((max(mapped(i, j), 0.8 * bag(i, j)), i, j) for i, j in pairs), reverse=True)
        for s, i, j in left:
            if s >= 0.5 and i not in R and j not in used:
                R[i] = j; used.add(j)
    return R, mapping


# ---------------------------------------------------------------- one table pair

def _fill_down(P, cols):
    """The predicted row labels a reader would infer: a blank label cell inherits the label above it."""
    out = [list(r) for r in P.grid]
    for c in cols:
        for r in range(P.header_rows + 1, P.n):
            if c < P.w and not out[r][c] and out[r - 1][c]:
                out[r][c] = out[r - 1][c]
    return out


def _fill_left(grid, rows):
    out = [list(r) for r in grid]
    for r in rows:
        if r is None or r >= len(out):
            continue
        for c in range(1, len(out[r])):
            if not out[r][c] and out[r][c - 1]:
                out[r][c] = out[r][c - 1]
    return out


def _recall(gold, pred):
    gt = [x for x in V.tokens(tnorm(gold)) if x.strip()]
    if not gt:
        return 1.0
    pt = Counter(x for x in V.tokens(tnorm(pred)))
    return sum((Counter(gt) & pt).values()) / len(gt)


MISREAD = ('sign_flip', 'broken_number', 'ocr_confusion', 'bang', 'meaning_punct', 'fuzzy')


def placement(credit, kind, g, p):
    """How surely a value matched at its mapped cell is the right cell read (association's value factor). A misread
    of the right cell (sign flip, OCR confusion, a small digit error) is a value error, placed in full; a number
    further off is graded by its credit (relative error), and partial or hedged text (`1236 or 1238`) by its credit."""
    if kind in ('equal', 'cosmetic') or kind in MISREAD:
        return 1.0
    if kind == 'digit_error':   # full up to ~6% relative error, none beyond ~38% (credit ID_ERROR)
        return min(1.0, max(0.0, (credit - ID_ERROR) / (SMALL_DIGIT_ERROR - ID_ERROR)))
    if kind == 'id_error':
        return 1.0 if SequenceMatcher(None, cosmetic(g), cosmetic(p), autojunk=False).ratio() >= 0.8 else 0.0
    return min(1.0, credit)


def _key_gate(x):
    """Association's factor for a row or column key recalled at x: below KEY_MIN the value is attributed to another
    row or column (0); above it a misread key (an OCR confusion in a label) still identifies the cell, at a small cost."""
    return KEY_FLOOR + (1 - KEY_FLOOR) * x if x >= KEY_MIN else 0.0


def score_pair(G, P, flags, exclude=None):
    """Sums for one gold table against its predicted table (None when nothing was predicted). `exclude` is
    (rows, cols) of P that belong to another gold table sharing P (a merged prediction); they are not extras here."""
    G.prepare()
    gold_keys = {}
    values = []
    for r in range(G.n):
        for c in range(G.w):
            v = G.grid[r][c]
            if not v or not G.origin(r, c) or is_empty_mark(v):
                continue
            if G.is_key(r, c):
                gold_keys.setdefault(cosmetic(v), v)
            else:
                values.append((r, c))
    spans = [(a, rect) for a, rect in G.rects.items() if (rect[2] > rect[0] or rect[3] > rect[1]) and G.grid[a[0]][a[1]]]
    out = {'goldCells': len(gold_keys) + len(values), 'goldValues': len(values), 'keyN': len(gold_keys), 'spanN': len(spans)}
    locale = G.locale or (P.locale if P is not None and P.n else None) or '.'
    if P is None or not P.n:
        flags['missing_table'].append(V.excerpt(G.text(), 60))
        unit_n = sum(1 for r, c in values if split_unit((parse_number(G.grid[r][c], locale) or (0, 0, ''))[2])[1])
        return {**out, 'keySum': 0.0, 'valueSum': 0.0, 'assocSum': 0.0, 'predValues': 0, 'grid': 0.0, 'spanSum': 0.0,
                'falseSpans': 0, 'unitSum': 0.0, 'unitN': unit_n}
    P.prepare()
    R, C = align(G, P)
    # a gold header row the prediction flattened into one header row (`Revenue / 2024`) maps onto that row
    if G.header_rows > 1:
        hs = [h for h in range(G.header_rows) if h in R]
        for h in range(G.header_rows):
            if h not in R and hs:
                R[h] = R[min(hs, key=lambda x: abs(x - h))]
    ex_rows, ex_cols = exclude or (set(), set())
    ex_rows, ex_cols = set(ex_rows) - set(R.values()), set(ex_cols) - set(C.values())
    # header context per gold column, each side
    data_at = {j for i, j in R.items() if i >= G.header_rows}
    pred_header_rows = sorted({R[h] for h in range(G.header_rows) if h in R} | (set(range(P.header_rows)) - data_at))
    pfill = _fill_left(P.grid, pred_header_rows)
    gfill = _fill_left(G.grid, range(G.header_rows))
    gold_head = ' '.join(G.grid[h][c] for h in range(G.header_rows) for c in range(G.w) if G.grid[h][c] and G.origin(h, c))
    pred_head = ' '.join(P.grid[h][d] for h in pred_header_rows for d in range(P.w) if P.grid[h][d] and d not in ex_cols)
    stub_pred_cols = sorted({C[c] for c in G.stub if c in C} | set(range(min(P.w, 1))))
    plabels = _fill_down(P, stub_pred_cols)
    # keys: present in the predicted table, graded; exact anywhere, fuzzy against the predicted key positions. A
    # predicted cell `2a Separate loss` holds both the code and the label; a flattened header path `Revenue / 2024`
    # holds every level.
    exact = set()
    for r in range(P.n):
        for c in range(P.w):
            v = P.grid[r][c]
            if not v:
                continue
            exact.add(cosmetic(v))
            m = re.match(r'^(\S{1,6})\s+(.+)$', v)
            if m and CODE_RE.fullmatch(m.group(1)):
                exact.update((cosmetic(m.group(1)), cosmetic(m.group(2))))
            if r in pred_header_rows and G.header_rows > 1:
                exact.update(cosmetic(x) for x in re.split(r'\s*(?:/|\||>|\u2013|\u2014| - |\n)\s*', v) if x)
    keyish = {P.grid[r][c] for r in range(P.n) for c in range(P.w) if P.grid[r][c]
              and (r in pred_header_rows or c in stub_pred_cols or r in P._sections or r < max(P.header_rows, 1))}
    head_cells = [P.grid[r][c] for r in pred_header_rows for c in range(P.w) if P.grid[r][c]]
    gold_head_keys = {cosmetic(G.grid[h][c]) for h in range(G.header_rows) for c in range(G.w) if G.grid[h][c]}
    key_sum = 0.0
    for k, raw in gold_keys.items():
        if k in exact:
            best = 1.0
        else:
            best = max((cell_credit(raw, p, '', locale)[0] for p in keyish), default=0.0)
            if G.header_rows > 1 and k in gold_head_keys and best < 1.0:
                best = max([best] + [1.0 for p in head_cells if _recall(raw, p) == 1.0])
        key_sum += best
        if best < 0.5:
            flags['missing_key'].append(V.excerpt(raw, 40))
    # values, row by row: one-to-one inside the aligned row, mapped position preferred
    value_sum = assoc_sum = unit_sum = 0.0
    unit_n = 0
    matched_pred = set()
    cell_credits = {}     # (r, c) -> credit of the gold cell at its mapped position, for occupancy
    by_row = {}
    value_cols = {c for _, c in values}   # with one value column the row label alone identifies a value
    # v5.2: a gold header row that reads the same over every value column (a caption: `in millions`, `Year Ended
    # December 31,`, `(in thousands, except percentages)`) names no column; a prediction that writes it above the table
    # or drops it still attributes each value correctly. Such rows leave the column-key path (tableKeys still counts them).
    # Only one cell spanning every value column, or the same text written in each, is a caption (a group header over
    # some of the columns is not).
    caption_rows = {h for h in range(G.header_rows) if len(value_cols) > 1 and G.grid[h][min(value_cols)]
                    and (len({G.anchor.get((h, c), (h, c)) for c in value_cols}) == 1
                         or (all(G.grid[h][c] for c in value_cols) and len({cosmetic(G.grid[h][c]) for c in value_cols}) == 1))}
    for r, c in values:
        by_row.setdefault(r, []).append(c)
    for r, cols in by_row.items():
        j = R.get(r)
        if j is None:
            for c in cols:
                flags['missing_value'].append(V.excerpt(G.grid[r][c], 30))
                if split_unit((parse_number(G.grid[r][c], locale) or (0, 0, ''))[2])[1]:
                    unit_n += 1
            continue
        row_keys = [G.grid[r][s] for s in G.stub if s < G.w and G.grid[r][s]]
        row_cos = {cosmetic(x) for x in plabels[j] if x}
        rk = sum(1.0 if cosmetic(k) in row_cos else max((max(_recall(k, x), cell_credit(k, x, '', locale)[0]) for x in plabels[j] if x), default=0.0)
                 for k in row_keys) / len(row_keys) if row_keys else 1.0
        if rk < KEY_MIN:
            flags['row_key_wrong'].append(V.excerpt(' / '.join(row_keys), 40) + ' -> ' + V.excerpt(' / '.join(x for x in P.grid[j] if x), 40))
        ctxs = {}
        gold_side_rest = ' '.join([gold_head] + row_keys)
        pred_side_rest = ' '.join([pred_head] + [P.grid[j][s] for s in stub_pred_cols if s < P.w])
        for c in cols:
            gkey = ' '.join(gfill[h][c] for h in range(G.header_rows) if gfill[h][c])
            d0 = C.get(c)
            pkey = ' '.join(pfill[h][d0] for h in pred_header_rows if d0 is not None and d0 < P.w and pfill[h][d0])
            ctxs[c] = (gkey, pkey, (gkey + ' ' + gold_side_rest, pkey + ' ' + pred_side_rest),
                       ' '.join(gfill[h][c] for h in range(G.header_rows) if gfill[h][c] and h not in caption_rows))
        got, used_d = {}, set()
        # a value read exactly at its mapped cell is settled without comparing it to the rest of the row
        rest = []
        for c in cols:
            d0 = C.get(c)
            if d0 is not None and d0 < P.w and P.grid[j][d0] and (j, d0) not in matched_pred and d0 not in used_d:
                credit, kind, unit_ok = cell_credit(G.grid[r][c], P.grid[j][d0], ctxs[c][2], locale)
                if credit >= 1.0:
                    got[c] = (1.0, d0, kind, unit_ok); used_d.add(d0)
                    continue
            rest.append(c)
        cand = []
        for c in rest:
            d0 = C.get(c)
            for d in range(P.w):
                p = P.grid[j][d]
                if not p or (j, d) in matched_pred or d in used_d or d in ex_cols:
                    continue
                if P.is_key(j, d) and d in stub_pred_cols and not parse_number(p, locale) and d != d0:
                    continue
                credit, kind, unit_ok = cell_credit(G.grid[r][c], p, ctxs[c][2], locale)
                if credit > 0:
                    cand.append((credit + (1e-6 if d == d0 else 0), c, d, kind, unit_ok))
        cand.sort(key=lambda x: (-x[0], x[1], x[2]))
        for credit, c, d, kind, unit_ok in cand:
            if c in got or d in used_d:
                continue
            got[c] = (min(credit, 1.0), d, kind, unit_ok); used_d.add(d)
        for c in cols:
            g = G.grid[r][c]
            credit, d, kind, unit_ok = got.get(c, (0.0, None, 'missing', None))
            gnum = parse_number(g, locale)
            if unit_ok is not None or (gnum and split_unit(gnum[2])[1]):
                unit_n += 1
                # units credit only on a value that is right (or nearly): a wrong number's unit is no help
                unit_sum += 1.0 if unit_ok and credit >= 0.3 else 0.0
                if unit_ok is False:
                    flags['unit_error'].append(f'{V.excerpt(g, 25)} -> {V.excerpt(P.grid[j][d], 25)}')
            value_sum += credit
            if d is not None:
                matched_pred.add((j, d))
                # a span copy of the matched cell counts with it
                for jj, dd in ((j, d + 1), (j + 1, d)):
                    if jj < P.n and dd < P.w and P.grid[jj][dd] == P.grid[j][d] and P.anchor.get((jj, dd)) == P.anchor.get((j, d)):
                        matched_pred.add((jj, dd))
            if d is None:
                flags['missing_value'].append(V.excerpt(g, 30))
            elif kind in ('digit_error', 'sign_flip', 'broken_number', 'ocr_confusion', 'id_error') or credit < 0.5:
                flags[kind if kind in flags else 'wrong_value'].append(f'{V.excerpt(g, 25)} -> {V.excerpt(P.grid[j][d], 25)}')
            at_mapped = d is not None and d == C.get(c)
            if at_mapped:
                cell_credits[r, c] = credit
            place = placement(credit, kind, g, P.grid[j][d]) if at_mapped else 0.0
            if d is not None and not at_mapped and credit >= 0.3:
                flags['misplaced_value'].append(f'{V.excerpt(g, 25)} (col {c} -> {d})')
            if not ctxs[c][0] or len(value_cols) <= 1:
                ck_f = 1.0
            elif not ctxs[c][1]:
                ck_f = NO_HEADER   # the prediction states no header for this column: unattributed, not misattributed
            else:
                # the whole header path, and its most specific level on its own: `Cash movement / Debit` read under
                # `Cash movement / Credit` shares the parent but names another column
                leaf = next((G.grid[h][c] for h in range(G.header_rows - 1, -1, -1) if G.grid[h][c]), '')
                path = max(_recall(ctxs[c][0], ctxs[c][1]), _recall(ctxs[c][3], ctxs[c][1]) if ctxs[c][3] else 0.0)
                ck = min(path, _recall(leaf, ctxs[c][1]) if leaf else 1.0)
                ck_f = _key_gate(ck)
                if at_mapped and place and ck < KEY_MIN:
                    flags['col_key_wrong'].append(f'{V.excerpt(g, 20)}: {V.excerpt(ctxs[c][0], 30)} -> {V.excerpt(ctxs[c][1], 30)}')
            # association: the value at its cell, under its own row label and its own column header. A value under
            # another column's header is misattributed (v5.0 charged that at most 30%).
            assoc_sum += place * _key_gate(rk) * ck_f
    # predicted value cells: every non-key origin cell; a repeat of its left or upper neighbour is a span copy, not extra
    pred_values = 0
    key_rows = set(pred_header_rows)
    for j in range(P.n):
        if j in ex_rows:
            continue
        for d in range(P.w):
            p = P.grid[j][d]
            if not p or d in ex_cols or is_empty_mark(p):
                continue
            if (j, d) in matched_pred:
                pred_values += P.origin(j, d) or not any((jj, dd) in matched_pred for jj, dd in ((j, d - 1), (j - 1, d)))
                continue
            if j in key_rows or d in stub_pred_cols or not P.origin(j, d) or j in P._sections:
                continue
            if (d and P.grid[j][d - 1] == p) or (j and P.grid[j - 1][d] == p):
                continue
            pred_values += 1
            flags['extra_value'].append(V.excerpt(p, 30))
    # structure: aligned rows and columns (F-measure), less inversions; occupancy counts a gold cell only as far as
    # its mapped predicted cell holds the right value, and a wrong value there costs more than a blank; spans
    # placed where their neighbours put them
    g_rows = sum(1 for r in range(G.n) if any(G.grid[r]))
    p_rows = sum(1 for r in range(P.n) if any(P.grid[r]) and r not in ex_rows)
    g_cols = [c for c in range(G.w) if any(G.grid[r][c] for r in range(G.n))]
    p_cols = sum(1 for d in range(P.w) if any(P.grid[r][d] for r in range(P.n)) and d not in ex_cols)
    kept = [c for c in g_cols if c in C]
    aligned_g = sum(1 for r in R if any(G.grid[r]))
    used_p = len({R[r] for r in R if any(G.grid[r])})
    rec, prec = (aligned_g / g_rows if g_rows else 1.0), (used_p / p_rows if p_rows else 1.0)
    row_f = 2 * rec * prec / (rec + prec) if rec + prec else 0.0
    col_f = 2 * len(kept) / (len(g_cols) + p_cols) if g_cols or p_cols else 1.0
    seq_r = [R[i] for i in sorted(R)]
    inv_r = sum(1 for a in range(len(seq_r)) for b in range(a + 1, len(seq_r)) if seq_r[a] > seq_r[b]) if len(seq_r) <= 600 else \
        sum(1 for a in range(1, len(seq_r)) if seq_r[a - 1] > seq_r[a])
    inv_c = sum(1 for a in range(len(kept)) for b in range(a + 1, len(kept)) if C[kept[a]] > C[kept[b]])
    pairs = len(seq_r) * (len(seq_r) - 1) / 2 + len(kept) * (len(kept) - 1) / 2
    gold_cells = [(r, c) for r in range(G.n) for c in range(G.w) if G.grid[r][c] and G.origin(r, c)]
    occ_sum, wrong_fill = 0.0, 0
    for r, c in gold_cells:
        if r not in R or c not in C or C[c] >= P.w:
            continue
        p = P.grid[R[r]][C[c]]
        if not p:
            continue
        if (r, c) in cell_credits:
            cr = cell_credits[r, c]
        else:
            cr = cell_credit(G.grid[r][c], p, '', locale)[0]
            if r < G.header_rows and G.header_rows > 1 and cr < 1.0:
                cr = max(cr, _recall(G.grid[r][c], p))
        occ_sum += cr
        wrong_fill += cr < WRONG_FILL
    occupied = occ_sum / (len(gold_cells) + wrong_fill) if gold_cells else 1.0
    grid_score = (row_f + col_f) / 2 * (1 - ((inv_r + inv_c) / pairs if pairs else 0)) * occupied
    span_sum = 0.0
    hit = lambda text, j, d: cell_credit(text, P.grid[j][d], '', locale)[0] >= 0.5 or (G.header_rows > 1 and _recall(text, P.grid[j][d]) == 1.0 and j in key_rows)
    for (ar, ac), (r0, c0, r1, c1) in spans:
        text = G.grid[ar][ac]
        cells = [(R.get(r), C.get(c)) for r in range(r0, r1 + 1) for c in range(c0, c1 + 1)]
        cells = [(j, d if d is None or d < P.w else None) for j, d in cells]
        if any(j is None or d is None for j, d in cells):
            mapped_cells = [(j, d) for j, d in cells if j is not None and d is not None]
            h = any(hit(text, j, d) for j, d in mapped_cells)
            span_sum += SPAN_DISPLACED if h else 0.0
            if not h:
                flags['span_lost'].append(V.excerpt(text, 40))
            continue
        a = cells[0]
        anchors = {P.anchor.get(x, x) for x in cells}
        at_anchor = hit(text, *a)
        filled = all(hit(text, j, d) for j, d in cells)
        if len(anchors) == 1 and filled:
            span_sum += SPAN_EXPLICIT
        elif filled:
            span_sum += SPAN_FILLED
        elif at_anchor:
            span_sum += SPAN_ONCE
        elif any(hit(text, j, d) for j, d in cells):
            span_sum += SPAN_DISPLACED
        else:
            flags['span_lost'].append(V.excerpt(text, 40))
    # predicted spans that cover a different, non-empty gold cell: a value overwritten by a merge
    Rinv = {}
    for i, j in R.items():
        Rinv.setdefault(j, i)
    Cinv = {d: c for c, d in C.items()}
    false_spans = 0
    for a, (r0, c0, r1, c1) in P.rects.items():
        if r1 == r0 and c1 == c0:
            continue
        ga = {G.anchor.get((Rinv[j], Cinv[d])) for j in range(r0, r1 + 1) for d in range(c0, c1 + 1)
              if j in Rinv and d in Cinv and G.grid[Rinv[j]][Cinv[d]]}
        if len(ga) > 1:
            false_spans += 1
            flags['span_overwrite'].append(V.excerpt(P.grid[a[0]][a[1]], 40))
    return {**out, 'keySum': key_sum, 'valueSum': value_sum, 'assocSum': assoc_sum, 'predValues': pred_values,
            'grid': grid_score, 'spanSum': span_sum, 'falseSpans': false_spans, 'unitSum': unit_sum, 'unitN': unit_n}


def pair_score(r):
    """The `tables` mean of one pair's sums: used to choose between alternative readings of a prediction."""
    parts = [r['keySum'] / r['keyN'] if r['keyN'] else None]
    denom = r['goldValues'] + r['predValues']
    if r['goldValues']:
        parts += [2 * r['valueSum'] / denom, 2 * r['assocSum'] / denom]
    sp = r['spanSum'] / (r['spanN'] + r['falseSpans']) if r['spanN'] + r['falseSpans'] else None
    st = r['grid'] if sp is None else (r['grid'] + sp) / 2
    if not r['goldValues'] and r['goldCells']:
        st *= r['goldCells'] / (r['goldCells'] + r['predValues'])
    parts.append(st)
    parts = [p for p in parts if p is not None]
    return sum(parts) / len(parts) if parts else 0.0


def _tokens_of(t):
    return V.tokens(tnorm(t.text()))


def _looks_transposed(G, P):
    """The prediction's first row holds the gold row labels and its first column the gold headers."""
    if G.header_rows < 1 or not G.stub or P.n < 2 or P.w < 2:
        return False
    head = ' '.join(G.grid[0][c] for c in range(G.w) if c not in G.stub)
    stub = ' '.join(G.grid[r][G.stub[0]] for r in range(G.header_rows, G.n))
    prow = ' '.join(P.grid[0])
    pcol = ' '.join(P.grid[r][0] for r in range(P.n))
    return _recall(stub, prow) > max(_recall(head, prow), 0.5) and _recall(head, pcol) > _recall(stub, pcol)


def _code_merged(G, P):
    """The line-code column of G when P writes each code inside its label (`2a Separate loss`), else None."""
    for c0 in sorted(G.code_cols):
        if c0 + 1 >= G.w:
            continue
        rows = [r for r in range(G.header_rows, G.n) if G.grid[r][c0] and G.grid[r][c0 + 1]]
        if len(rows) < 2:
            continue
        want = {cosmetic(G.grid[r][c0] + ' ' + G.grid[r][c0 + 1]) for r in rows}
        have = {cosmetic(P.grid[r][d]) for r in range(P.n) for d in range(min(P.w, c0 + 3))}
        if len(want & have) >= 0.5 * len(want):
            return c0
    return None


def _score_best(G, views, flags, exclude=None):
    """Score G against each candidate reading of the prediction (as written, transposed, as records); keep the best."""
    best = None
    for label, P in views:
        if P is None:
            continue
        G2 = G
        c0 = _code_merged(G, P) if G.code_cols else None
        if c0 is not None:
            G2 = G.merged_codes(c0)
        fl = {k: [] for k in FLAG_NAMES}
        r = score_pair(G2, P, fl, exclude)
        if c0 is not None:
            fl['codes_merged'].append(f'column {c0}')
        if isinstance(label, tuple):
            label, r['_view'] = None, label
        if label:
            fl[label].append(V.excerpt(P.text(), 50))
        s = pair_score(r)
        if best is None or s > best[0] + 1e-12:
            best = (s, r, fl)
        if s >= 1.0:
            break
    if best is None:
        return score_pair(G, None, flags)
    for k, v in best[2].items():
        flags[k] += v
    return best[1]


# ---------------------------------------------------------------- page level

def gold_tables_from_doc(doc):
    return [Table.from_v4(t, 'html' if t.get('spans') else 'pipe') for t in doc.tables if any(any(c for c in r) for r in t['grid'])]


def gold_tables_from_json(items):
    """Gold tables as data: [{grid, spans: [[row, col, rowspan, colspan]], headerRows, stubColumns?}]. `grid` is the
    anchor grid (a span's text in its top-left cell). This is how gold states rowspan/colspan structure and where
    each value sits relative to its neighbours. Malformed fields are coerced (cells to text, headerRows to 1)."""
    out = []
    for t in items or []:
        if not isinstance(t, dict):
            continue
        grid = t.get('grid') or t.get('rows') or []
        stub = t.get('stubColumns')
        out.append(Table.from_spans(grid, t.get('spans') or [], t.get('headerRows', 1), 'gold', stub if isinstance(stub, list) else None))
    return out


def page_vocabulary(text):
    """The tokens of a page's own text (e.g. its exact text layer), for `score_tables(page_vocab=...)`."""
    return {t for t in V.tokens(tnorm(re.sub(r'<[^>]+>', ' ', text or '')))}


def score_tables(gold_tables, pred_md, pred_doc=None, gold_vocab=None, page_vocab=None):
    """Page-level table components for gold Table objects against a predicted Markdown page. Returns (row, flags).

    `page_vocab` (v5.2): the tokens of the whole source page, for gold that annotates only some of a page's tables
    (FinTabNet, PubTables). A predicted table that matches no gold table is then charged only for words that are not
    on the page, so transcribing an unannotated table is not invention. When several predicted tables match one gold
    table, each alone is also tried beside their concatenation (a page of look-alike tables, one annotated); the ones
    left over are unmatched, and a left-over that repeats the chosen table's data is charged as duplicated values."""
    flags = {k: [] for k in FLAG_NAMES}
    gold_tables = [t for t in gold_tables if t.n and any(any(r) for r in t.grid)]
    if not gold_tables:
        return {k: None for k in ['tables'] + TABLE_COMPONENTS}, flags
    pred_doc = pred_doc or V.Doc(pred_md or '')
    real = [Table.from_v4(t, 'html' if t.get('spans') else 'pipe') for t in pred_doc.tables if any(any(c for c in r) for r in t['grid'])]
    real += [t for t in latex_tables(pred_md) if any(any(r) for r in t.grid)]
    text = text_tables(pred_md or '')
    recs = json_tables(pred_md or '') + record_tables(pred_md or '')
    gtok = [V.tokens(tnorm(t.text())) for t in gold_tables]
    gcount = [Counter(g) for g in gtok]

    def assign(cands):
        out = {}
        for j, t in enumerate(cands):
            pt = _tokens_of(t)
            best = max(((V.f1(g, pt), i) for i, g in enumerate(gtok)), default=(0, None))
            if best[0] >= 0.2:
                out.setdefault(best[1], []).append(j)
        return out

    ra, ta, ca = assign(real), assign(text), assign(recs)
    # a predicted table that holds most of a gold table no other prediction covers serves it too: two gold tables
    # merged into one prediction (side by side, or stacked) keep their data
    shared = {}
    for i in range(len(gold_tables)):
        if i in ra or not gtok[i]:
            continue
        best = None
        for j, t in enumerate(real):
            pc = Counter(_tokens_of(t))
            rec = sum((gcount[i] & pc).values()) / len(gtok[i])
            if rec >= 0.6 and (best is None or rec > best[0]):
                best = (rec, j)
        if best:
            shared[i] = best[1]
    users = {}
    for i, js in ra.items():
        for j in js:
            users.setdefault(j, set()).add(i)
    for i, j in shared.items():
        users.setdefault(j, set()).add(i)
    claims = {}
    for j, gs in users.items():
        if len(gs) > 1:
            for i in gs:
                R, C = align(gold_tables[i], real[j])
                claims[i, j] = (set(R.values()), set(C.values()))
    assigned_real = {j for v in ra.values() for j in v} | set(shared.values())
    duplicates = set()
    tot = Counter()
    struct_w = struct_sum = 0.0
    for i, G in enumerate(gold_tables):
        exclude = None
        if i in ra:
            P = concat([real[j] for j in sorted(ra[i])])
            views = [(None, P)]
            if len(ra[i]) > 1 and all(len(users.get(j, ())) == 1 for j in ra[i]):
                views += [(('single', j), real[j]) for j in sorted(ra[i])]
            if len(ra[i]) == 1 and len(users.get(ra[i][0], ())) > 1:
                j = ra[i][0]
                others = [claims[k, j] for k in users[j] if k != i]
                exclude = (set().union(*(o[0] for o in others)), set().union(*(o[1] for o in others)))
                flags['shared_table'].append(V.excerpt(P.text(), 50))
        elif i in shared:
            j = shared[i]
            P = real[j]
            views = [(None, P)]
            others = [claims[k, j] for k in users[j] if k != i]
            exclude = (set().union(*(o[0] for o in others)), set().union(*(o[1] for o in others))) if others else None
            flags['shared_table'].append(V.excerpt(P.text(), 50))
        else:
            views = []
            if i in ta:
                views.append(('text_rows_used', concat([text[j] for j in sorted(ta[i])])))
            if i in ca:
                views.append(('record_rows_used', concat([recs[j] for j in sorted(ca[i])])))
        for label, P in list(views):
            if _looks_transposed(G, P):
                views.append(('transposed', P.transposed()))
        r = _score_best(G, views, flags, exclude) if views else score_pair(G, None, flags)
        chosen = r.pop('_view', None)
        if isinstance(chosen, tuple) and chosen[0] == 'single':
            # the other look-alike tables go back to the unmatched pool; one that repeats this table's data is a duplicate
            for j in ra[i]:
                if j != chosen[1]:
                    assigned_real.discard(j)
                    if V.f1(_tokens_of(real[j]), _tokens_of(real[chosen[1]])) >= 0.8:
                        duplicates.add(j)
        for k in ('keySum', 'keyN', 'valueSum', 'assocSum', 'goldValues', 'predValues', 'unitSum', 'unitN', 'goldCells', 'spanN', 'spanSum', 'falseSpans'):
            tot[k] += r[k]
        span_part = (r['spanSum'] / (r['spanN'] + r['falseSpans'])) if r['spanN'] + r['falseSpans'] else None
        struct = r['grid'] if span_part is None else (r['grid'] + span_part) / 2
        struct_sum += struct * r['goldCells']; struct_w += r['goldCells']
    # predicted tables that match no gold table: invented cells (mostly words absent from the gold page) are extra values
    vocab = gold_vocab if gold_vocab is not None else set(t for g in gtok for t in g)
    if page_vocab:
        vocab = set(vocab) | set(page_vocab)
    for j, t in enumerate(real):
        if j in assigned_real:
            continue
        for r in range(t.n):
            for c in range(t.w):
                p = t.grid[r][c]
                if p and t.origin(r, c):
                    toks = [x for x in V.tokens(tnorm(p)) if V.is_word(x) or x.isdigit()]
                    if toks and (j in duplicates or sum(x not in vocab for x in toks) / len(toks) >= 0.5):
                        tot['predValues'] += 1
                        flags['extra_value'].append(V.excerpt(p, 30))
    structure = struct_sum / struct_w if struct_w else None
    if tot['goldValues']:
        denom = tot['goldValues'] + tot['predValues']
        values, assoc = 2 * tot['valueSum'] / denom, 2 * tot['assocSum'] / denom
    else:
        # gold with no value cells (a blank form): values and association do not apply; extras cost structure,
        # bounded, instead of turning both into 0 (v5.0 dropped `tables` by ~50 points for one stray cell)
        values = assoc = None
        if structure is not None and tot['goldCells']:
            structure *= tot['goldCells'] / (tot['goldCells'] + tot['predValues'])
    row = {
        'tableKeys': tot['keySum'] / tot['keyN'] if tot['keyN'] else None,
        'tableValues': values,
        'tableAssoc': assoc,
        'tableStructure': structure,
        'tableUnits': tot['unitSum'] / tot['unitN'] if tot['unitN'] else None,
        'tableGoldCells': int(tot['goldCells']), 'tableGoldValues': int(tot['goldValues']), 'tablePredValues': int(tot['predValues']),
        'tableSpans': int(tot['spanN']),
    }
    vals = [row[k] for k in MEAN_COMPONENTS if row[k] is not None]
    row['tables'] = sum(vals) / len(vals) if vals else None
    return row, flags


def score_markdown(gold_md, pred_md, gold_tables=None, page_vocab=None, furniture=None):
    """Scorer v4's page row with the table component replaced by v5's. `gold_tables` (JSON tables with spans,
    see gold_tables_from_json) overrides the tables parsed from the gold Markdown.

    v5.3: super/subscripts are scored as their plain text on both sides (scorer_v4.PLAIN_SCRIPTS), so a faithful
    C\u2081V\u2081 or Cu(NO\u2083)\u2082 equals a text layer's C1V1 or Cu(NO3)2, and LaTeX x^2 equals x\u00b2 and x2. A wrong
    character still differs.

    v5.4: `order` and `paragraphs` ignore page furniture (running headers, running footers, page numbers) on both
    sides, so an output that drops it and one that keeps it both earn full credit (`furniture.strip_pair`). The other
    components see the page as written. `furniture` is an optional set of signatures of lines that repeat at the edges
    of the document's pages (`furniture.repeated_edge_signatures(pages)`), for a caller that scores page by page."""
    token = V.PLAIN_SCRIPTS.set(True)
    try:
        return _score_markdown(gold_md, pred_md, gold_tables, page_vocab, furniture)
    finally:
        V.PLAIN_SCRIPTS.reset(token)


def order_and_paragraphs(gold_md, pred_md):
    """Scorer v4's `order` and `paragraphs` (and the gold prose block count that weights paragraphs)."""
    gold, pred = V.Doc(gold_md), V.Doc(pred_md)
    gseq = [t for piece in gold.sequence() for t in V.tokens(piece)]
    pseq = [t for piece in pred.sequence() for t in V.tokens(piece)]
    order = SequenceMatcher(None, gseq, pseq, autojunk=False).ratio() if gseq else None
    gb, pb = gold.prose_blocks(), pred.prose_blocks()
    paragraphs = (V.f1(V.anchors(gb), V.anchors(pb)) if pb else 0.0) if len(gb) > 1 else None
    return order, paragraphs, len(gb)


def _without_furniture(row, gold_md, pred_md, furniture):
    """v5.4: recompute order and paragraphs with page furniture stripped from both sides; keep the as-written values
    as diagnostics (`orderWithFurniture`, `paragraphsWithFurniture`)."""
    g, p, ng, np_ = F.strip_pair(gold_md, pred_md, furniture)
    row['orderWithFurniture'], row['paragraphsWithFurniture'] = row.get('order'), row.get('paragraphs')
    row['furnitureLines'] = {'gold': ng, 'pred': np_}
    if not ng and not np_:
        return
    order, paragraphs, blocks = order_and_paragraphs(g, p)
    row['order'], row['paragraphs'] = order, paragraphs
    w = dict(row.get('weights') or {})
    if paragraphs is None:
        w.pop('paragraphs', None)
    else:
        w['paragraphs'] = round(min(1.0, max(0, blocks - 1) / V.EVIDENCE_FULL['paragraphs']), 3)
    if order is None:
        w.pop('order', None)
    row['weights'] = w


def _score_markdown(gold_md, pred_md, gold_tables=None, page_vocab=None, furniture=None):
    row = V.score_markdown(gold_md, pred_md)
    _without_furniture(row, gold_md, pred_md, furniture)
    gold_doc, pred_doc = V.Doc(gold_md), V.Doc(pred_md)
    vocab = {t for piece in gold_doc.sequence() for t in V.tokens(tnorm(piece))}
    gts = gold_tables_from_json(gold_tables) if gold_tables is not None else gold_tables_from_doc(gold_doc)
    trow, tflags = score_tables(gts, pred_md, pred_doc, vocab, page_vocab)
    for k in ('tables', 'tableCell', 'tableStructure', 'tableHeaderOnce'):
        row['v4' + k[0].upper() + k[1:]] = row.pop(k, None)
    row.update(trow)
    row['judgeVersion'] = VERSION
    vals = [row[k] for k in V.QUALITY if row.get(k) is not None]
    row['qualityMean'] = sum(vals) / len(vals) if vals else None
    w = dict(row.get('weights') or {})
    if row['tables'] is not None:
        w['tables'] = round(min(1.0, row['tableGoldCells'] / V.EVIDENCE_FULL['tables']), 3)
    else:
        w.pop('tables', None)
    w = {k: v for k, v in w.items() if row.get(k) is not None}
    row['weights'] = w
    row['quality'] = sum(w[k] * row[k] for k in w) / sum(w.values()) if w and sum(w.values()) else None
    fl = dict(row.get('flags') or {})
    for k, v in tflags.items():
        if v:
            fl['v5_' + k] = {'count': len(v), 'examples': v[:5]}
    row['flags'] = fl
    return row
