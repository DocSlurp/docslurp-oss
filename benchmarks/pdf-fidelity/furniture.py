"""Page furniture (scorer v5.4): running headers, running footers and page numbers, for `order` and `paragraphs`.

An extraction may drop page furniture on purpose, and a silver reference built from a PDF text layer keeps it. v5.4
strips furniture from **both** sides before the reading-order and paragraph components, so an output that omits it and
an output that keeps it both earn full credit. Every other component (content, headings, tables, math, hallucination)
still sees the page as written.

The detector is conservative: a false negative costs a few points of order, a false positive strips body text. It only
looks at the outermost non-empty lines of a page (at most `MAX_EDGE` from each end, peeled from the edge inwards: a line
counts only when every line between it and the edge was furniture too), and a line is furniture when it is

  - a bare page number (`12`, `xiv`, `Page 12`, `p. 12`, `Page 3 of 9`, `- 12 -`, never `0`) as the outermost line;
  - a chapter-style running header;
  - a short title and page number on one line, separated by a layout gap (two spaces or a tab), as in
    `MVIDIA Shipping Handbook      17`;
  - a line matching a recognized signature on the other side, or a signature that repeats at the page edges
    across the document.

Body text survives: `Table 2.13`, `Example 3.22`, `(c)`, a sentence, a table row, a heading in the middle of a page.
"""
import re
from collections import Counter

MAX_EDGE = 3                # lines peeled from each end of a page
MAX_TITLE_WORDS = 12        # a running title is short
MAX_TITLE_CHARS = 100
REPEAT_MIN_PAGES = 3        # a repeated edge line is furniture on at least this many pages ...
REPEAT_MIN_SHARE = 0.4      # ... and at least this share of the document's pages (alternating headers sit on half)

_ROMAN = r'(?:x{0,3}(?:ix|iv|v?i{1,3}|v)|x{1,3})'
_NUM = r'(?:[1-9]\d{0,3}|' + _ROMAN + r')'
_PAGE_NUMBER = re.compile(r'(?:(?:page|pg\.?|p\.)\s*)?' + _NUM + r'(?:\s*(?:of|/)\s*\d{1,4})?|[-–—]\s*' + _NUM + r'\s*[-–—]', re.I)
_CHAPTER_HEADER = re.compile(r'(?:' + _NUM + r'\s+)?(?:chapter|unit|part|appendix)\s+[0-9A-Z]{1,3}\s*\|\s*[^|]{1,' + str(MAX_TITLE_CHARS) + r'}?(?:\s+' + _NUM + r')?', re.I)
_GAP = r'(?:\s{2,}|\t)'   # a layout gap; `31 | SOIL AND PLANT` is a chapter opener's title, not furniture
_TITLE_THEN_NUMBER = re.compile(r'(?P<t>.+?)' + _GAP + _NUM, re.I)
_NUMBER_THEN_TITLE = re.compile(_NUM + _GAP + r'(?P<t>.+?)', re.I)
_CARRIES_NUMBER = re.compile(r'^' + _NUM + r'\s|\s' + _NUM + r'$', re.I)
_DECORATION = re.compile(r'</?(?:p|span|div|header|footer|small|b|i|em|strong|sup|sub)\b[^>]*>', re.I)


def clean(line):
    """A line without Markdown or inline-HTML decoration, outer whitespace kept out, inner spacing kept (the layout gap
    between a running title and its page number is evidence)."""
    s = _DECORATION.sub('', line).strip()
    s = re.sub(r'^#{1,6}\s+', '', s)
    s = re.sub(r'^>\s*', '', s)
    for mark in ('**', '__', '*', '_', '`'):
        if len(s) > 2 * len(mark) and s.startswith(mark) and s.endswith(mark):
            s = s[len(mark):-len(mark)].strip()
    s = re.sub(r'(\*\*|__)', '', s)
    return s.strip()


def signature(line):
    """The line's text without page numbers at its ends, decoration, case or punctuation runs: what repeats."""
    s = ' '.join(clean(line).replace('|', ' ').replace('•', ' ').split()).casefold()
    edge = re.compile(r'^(?:' + _NUM + r'|page|p\.)(?:\s+|$)|(?:^|\s+)' + _NUM + r'$', re.I)
    prev = None
    while s != prev:
        prev = s
        s = edge.sub('', s).strip(' .,:;-–—')
    return s


def _is_title(t):
    t = t.strip()
    words = t.split()
    return (bool(re.search(r'[^\W\d_]{2}', t)) and 1 <= len(words) <= MAX_TITLE_WORDS and len(t) <= MAX_TITLE_CHARS
            and not re.search(r'\s{3,}', t) and not t.startswith('|') and not t.endswith(('.', '?', '!'))
            and (len(words) >= 2 or bool(re.search(r'[|•:]', t))))


def page_number(line):
    """True when a line is only a page number."""
    return bool(_PAGE_NUMBER.fullmatch(clean(line)))


def own_furniture(line, outermost=True):
    """True when a line is furniture on its own (rules 1-3 of the module docstring); edges only, see `find`. A bare
    number counts only as the outermost line of its edge: behind a running header it is usually a layout fragment of a
    formula or figure label."""
    raw = line.strip()
    if not raw or raw.startswith('|') or raw.startswith('<t') or raw.startswith('$'):
        return False
    s = clean(raw)
    if _PAGE_NUMBER.fullmatch(s):
        return outermost
    if _CHAPTER_HEADER.fullmatch(s) and not s.isupper():   # `APPENDIX A | UNITS` opens an appendix; it is its title
        return True
    m = _NUMBER_THEN_TITLE.fullmatch(s)
    if m and _is_title(m.group('t')):
        return True
    m = _TITLE_THEN_NUMBER.fullmatch(s)
    # a line ending in a number can be the end of a sentence: it needs a running-title marker or title case
    if m and _is_title(m.group('t')) and (_MARKED.search(m.group('t')) or _title_case(m.group('t'))):
        return True
    return False


_MARKED = re.compile(r'[|\u2022:]|\b(?:chapter|section|part|unit|appendix)\b', re.I)


def _title_case(t):
    """Most long words capitalised (`MVIDIA Shipping Handbook`, `MVIDIA SHIPPING HANDBOOK`)."""
    long = [w for w in re.findall(r'[^\W\d_][\w\'-]*', t) if len(w) > 3]
    return bool(long) and sum(w[0].isupper() for w in long) / len(long) >= 0.6


def _edges(lines):
    """Indexes of the non-empty lines nearest each end, outermost first."""
    idx = [i for i, l in enumerate(lines) if l.strip()]
    return idx[:MAX_EDGE], list(reversed(idx))[:MAX_EDGE]


def find(page, signatures=frozenset()):
    """Line indexes of furniture at the edges of one page, peeled inwards; `signatures` are known furniture texts."""
    lines = page.split('\n')
    top, bottom = _edges(lines)
    hits = []
    for side in (top, bottom):
        for pos, i in enumerate(side):
            if i in hits:
                break
            sig = signature(lines[i])
            if page_number(lines[i]) and pos:
                break
            if own_furniture(lines[i], pos == 0) or (sig and sig in signatures and len(lines[i].strip()) <= MAX_TITLE_CHARS + 10
                                           and not lines[i].strip().startswith('|')):
                hits.append(i)
            else:
                break
    # one page number per page: when a running header or footer carries it, a bare number is a formula fragment
    bare = [i for i in hits if page_number(lines[i])]
    if bare and any(_CARRIES_NUMBER.search(clean(lines[i])) for i in hits if i not in bare):
        hits = [i for i in hits if i not in bare]
    return sorted(hits)


def _pages(md):
    return (md or '').replace('\r\n', '\n').replace('\r', '\n').split('\f')


def signatures_of(md):
    """Signatures of the furniture lines a page finds on its own (the text a matching line on the other side carries)."""
    out = set()
    for page in _pages(md):
        lines = page.split('\n')
        for i in find(page):
            sig = signature(lines[i])
            if sig and re.search(r'[^\W\d_]{2}', sig):
                out.add(sig)
    return out


def repeated_edge_signatures(pages):
    """Signatures of short edge lines that repeat across the pages of one document: running headers and footers with no
    page number or known form. Needs the document's pages (a list of page texts)."""
    pages = [p for p in pages if (p or '').strip()]
    if len(pages) < REPEAT_MIN_PAGES:
        return set()
    seen = Counter()
    for page in pages:
        lines = page.replace('\r\n', '\n').split('\n')
        nonempty = [l for l in lines if l.strip()]
        sigs = set()
        for l in nonempty[:2] + nonempty[-2:]:
            s = signature(l)
            if s and _is_title(clean(l)) and re.search(r'[^\W\d_]{2}', s):
                sigs.add(s)
        seen.update(sigs)
    need = max(REPEAT_MIN_PAGES, REPEAT_MIN_SHARE * len(pages))
    return {s for s, n in seen.items() if n >= need}


def strip(md, signatures=frozenset()):
    """`md` with furniture lines blanked on every form-feed page. Returns (text, lines removed)."""
    pages = _pages(md)
    removed = 0
    out = []
    for page in pages:
        lines = page.split('\n')
        for i in find(page, signatures):
            lines[i] = ''
            removed += 1
        out.append('\n'.join(lines))
    return '\f'.join(out), removed


def strip_pair(gold_md, pred_md, extra=None):
    """Strip furniture from both sides symmetrically: a line either side finds on its own lends its signature to the
    other side, with `extra` signatures (repeated across the document) and those repeated across either side's own
    form-feed pages. Returns (gold, pred, gold lines removed, pred lines removed)."""
    sigs = set(extra or ()) | signatures_of(gold_md) | signatures_of(pred_md)
    sigs |= repeated_edge_signatures(_pages(gold_md)) | repeated_edge_signatures(_pages(pred_md))
    g, ng = strip(gold_md, sigs)
    p, np_ = strip(pred_md, sigs)
    return g, p, ng, np_
