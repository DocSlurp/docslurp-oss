"""Scorer v4: representation-tolerant, partial-credit PDF-to-Markdown fidelity (library; CLI in score_v4.py).

Gold and prediction go through the same canonicalization:
  * math carriers (LaTeX $..$ / $$..$$ / \\(..\\) / \\[..\\], MathML <math>, ```math fences) and Unicode math
    (super/subscript glyphs, <sup>/<sub>, fraction slash, U+2212) become one linear form in which scripts are
    PUA-delimited runs (SUP..END / SUB..END), \\frac{a}{b} -> a/b, \\sqrt{x} -> sqrt-sign x, \\leq -> <=-sign;
  * Markdown and HTML tables become cell grids with colspan/rowspan expanded, then span-collapsed (a run of
    identical adjacent cells keeps its first cell), so a spanning header repeated, given once, or written as a
    colspan is the same grid;
  * structural HTML (div/section/figure/figcaption/p/li/headings) becomes block breaks; other tags drop;
  * entities decode, whitespace collapses, NFKC folds presentation variants; currency `$` stays prose
    (Pandoc delimiter rule plus a no-math-content check, so `$8.50 and $9` and `$5` are text).

Components (each partial credit, None when the gold has nothing to test):
  content  token F1, container-neutral (prose + table cells + math), scripts folded to baseline;
  order    SequenceMatcher ratio of the token sequences;
  paragraphs  v3.5 boundary-anchor F1 over non-table blocks;
  headings fuzzy heading F1 (level-insensitive, as v3.5);
  tables   0.5 cell partial F1 + 0.25 structure + 0.25 header-at-least-once recall;
  math     mean over gold math spans of similarity x coverage of the best prediction window (truncation costs
           twice: once in similarity, once in coverage).
quality = evidence-weighted mean of the available components (qualityMean = the plain v3.5-style mean). Hallucination is NOT in quality: hallucinatedTokenRate, invented
cells and hallucinated runs form a separate gate (`hallucGate`).
"""
from collections import Counter
from difflib import SequenceMatcher
import html
import re
import contextvars
import unicodedata

from normalization import MD, parse_expression, strip_leaders_outside_math

VERSION = 'docslurp-fidelity@v4.0'
SUP, SUB, END = '\ue001', '\ue002', '\ue003'
MARKERS = SUP + SUB + END
# Scorer v5.3+ sets this for a whole page score: every super/subscript form (glyphs, <sup>/<sub> and their defanged
# forms, LaTeX ^/_, MathML msup/msub) becomes its plain text, so a faithful C\u2081V\u2081 equals a text layer's C1V1 and
# a wrong digit still differs. Off by default: v4.0 scores are unchanged.
PLAIN_SCRIPTS = contextvars.ContextVar('plain_scripts', default=False)
# `<sup>` written with an invisible character or an escape so it shows as text: `<\u200bsup>`, `\<sup\>`, `&lt;sup&gt;`
SCRIPT_TAG = re.compile(r'(?:<|\\<|&lt;)[\u200b-\u200d\u2060\ufeff]*(?P<close>/)?[\u200b-\u200d\u2060\ufeff]*(?P<tag>su[bp])\b[^<>&]*?(?:\\?>|&gt;)', re.I)
PH_MATH, PH_TABLE, PH_CLOSE = '\ue010', '\ue011', '\ue012'
# Reserve these three parser markers in source text, including HTML numeric entities.
SOURCE_PLACEHOLDERS = re.compile(f'[{PH_MATH}{PH_TABLE}{PH_CLOSE}]' + r'|&#(?:0*5736[012](?![0-9])|x0*e01[012](?![0-9a-f]));?', re.I)
QUALITY = ['content', 'order', 'paragraphs', 'tables', 'math', 'headings']
EVIDENCE_FULL = {'paragraphs': 3, 'headings': 2, 'tables': 12, 'math': 4}
GATE_RATE, GATE_RUN = 0.05, 8   # hallucination gate: token rate and longest invented run (words)
FLAG_NAMES = ['near_miss_cell', 'wrong_cell', 'missing_cell', 'near_miss_math', 'truncated_math', 'missing_math', 'dropped_row',
              'dropped_column', 'swapped_columns', 'header_missing', 'hallucinated_cell', 'hallucinated_text',
              'missing_table']

# ---------------------------------------------------------------- math canonicalization

LATEX_SYMBOLS = {
    'leq': '≤', 'le': '≤', 'geq': '≥', 'ge': '≥', 'neq': '≠', 'ne': '≠', 'approx': '≈', 'sim': '∼', 'simeq': '≃',
    'equiv': '≡', 'times': '×', 'cdot': '·', 'div': '÷', 'pm': '±', 'mp': '∓', 'infty': '∞', 'sum': '∑',
    'prod': '∏', 'int': '∫', 'oint': '∮', 'partial': '∂', 'nabla': '∇', 'in': '∈', 'notin': '∉', 'subset': '⊂',
    'subseteq': '⊆', 'supset': '⊃', 'cup': '∪', 'cap': '∩', 'to': '→', 'rightarrow': '→', 'leftarrow': '←',
    'Rightarrow': '⇒', 'Leftrightarrow': '⇔', 'leftrightarrow': '↔', 'forall': '∀', 'exists': '∃',
    'propto': '∝', 'perp': '⊥', 'parallel': '∥', 'degree': '°', 'circ': '∘', 'ldots': '...', 'cdots': '⋯',
    'dots': '...', 'prime': "'", 'lt': '<', 'gt': '>', 'll': '≪', 'gg': '≫', 'star': '⋆', 'ast': '*',
    'alpha': 'α', 'beta': 'β', 'gamma': 'γ', 'delta': 'δ', 'epsilon': 'ε', 'varepsilon': 'ε', 'zeta': 'ζ',
    'eta': 'η', 'theta': 'θ', 'vartheta': 'θ', 'iota': 'ι', 'kappa': 'κ', 'lambda': 'λ', 'mu': 'μ', 'nu': 'ν',
    'xi': 'ξ', 'pi': 'π', 'rho': 'ρ', 'sigma': 'σ', 'tau': 'τ', 'upsilon': 'υ', 'phi': 'φ', 'varphi': 'φ',
    'chi': 'χ', 'psi': 'ψ', 'omega': 'ω', 'Gamma': 'Γ', 'Delta': 'Δ', 'Theta': 'Θ', 'Lambda': 'Λ', 'Xi': 'Ξ',
    'Pi': 'Π', 'Sigma': 'Σ', 'Phi': 'Φ', 'Psi': 'Ψ', 'Omega': 'Ω', '%': '%', '$': '$', '&': '&', '#': '#',
    '_': '_', '{': '{', '}': '}', 'langle': '⟨', 'rangle': '⟩', 'vert': '|', 'mid': '|', 'neg': '¬', 'land': '∧',
    'lor': '∨', 'emptyset': '∅', 'hbar': 'ℏ', 'ell': 'ℓ', 'Re': 'ℜ', 'Im': 'ℑ', 'aleph': 'ℵ',
}
GLYPH_VARIANTS = str.maketrans({'ϵ': 'ε', 'ϑ': 'θ', 'ϕ': 'φ', '⋅': '·', '∙': '·', '′': "'",
                                '\u2212': '-', '⁄': '/', '∕': '/', '\u00a0': ' ', '\u2009': ' ', '\u202f': ' '})
SCRIPT_SKIP = set('™℠ªº')
INVISIBLE = re.compile('[\u00ad\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]')


def _wrap(s):
    """Parenthesize a fraction/radical operand only when it has a top-level operator (as a Unicode writer would)."""
    s = s.strip()
    depth = 0
    for ch in s:
        depth += (ch in '([{' + SUP + SUB) - (ch in ')]}' + END)
        if depth == 0 and ch in '+-=±∓·×<>≤≥ /':
            return f'({s})'
    return s


def _script(marker, s):
    s = s.strip()
    if PLAIN_SCRIPTS.get():
        return f' {s} ' if s else ''
    return marker + s + END if s else ''


def _mtag(node):
    return node.tag.split('}')[-1]


def render_mathml(node):
    """Linear canonical reading of a MathML tree (scripts kept as marker runs)."""
    name = _mtag(node)
    kids = list(node)
    if name in ('annotation', 'annotation-xml'):
        return ''
    if name == 'mspace':
        return ' '
    if name == 'semantics':
        return render_mathml(kids[0]) if kids else ''
    if name in ('mi', 'mn', 'mo', 'mtext'):
        text = (node.text or '') + ''.join(render_mathml(k) + (k.tail or '') for k in kids)
        return text
    if name == 'msup' and len(kids) == 2:
        return render_mathml(kids[0]) + _script(SUP, render_mathml(kids[1]))
    if name in ('msub',) and len(kids) == 2:
        return render_mathml(kids[0]) + _script(SUB, render_mathml(kids[1]))
    if name == 'munder' and len(kids) == 2:
        return render_mathml(kids[0]) + _script(SUB, render_mathml(kids[1]))
    if name == 'mover' and len(kids) == 2:
        over = render_mathml(kids[1]).strip()
        if over in ('~', '˜', '^', 'ˆ', '¯', '‾', '→', '˙', '¨', '.'):  # accents combine with the base
            accent = {'~': '\u0303', '˜': '\u0303', '^': '\u0302', 'ˆ': '\u0302', '¯': '\u0304', '‾': '\u0304',
                      '→': '\u20d7', '˙': '\u0307', '.': '\u0307', '¨': '\u0308'}[over]
            return render_mathml(kids[0]) + accent
        return render_mathml(kids[0]) + _script(SUP, over)
    if name in ('msubsup', 'munderover') and len(kids) == 3:
        return render_mathml(kids[0]) + _script(SUB, render_mathml(kids[1])) + _script(SUP, render_mathml(kids[2]))
    if name == 'mfrac' and len(kids) == 2:
        return _wrap(render_mathml(kids[0])) + '/' + _wrap(render_mathml(kids[1]))
    if name == 'msqrt':
        return '√' + _wrap(''.join(render_mathml(k) for k in kids))
    if name == 'mroot' and len(kids) == 2:
        return _script(SUP, render_mathml(kids[1])) + '√' + _wrap(render_mathml(kids[0]))
    if name == 'mtable':
        return '; '.join(render_mathml(k) for k in kids)
    if name == 'mtr':
        return ' '.join(render_mathml(k) for k in kids)
    return (node.text or '') + ''.join(render_mathml(k) + (k.tail or '') for k in kids)


def _braced(s, i):
    """Return (content, next index) for a TeX argument at s[i] (braced group or single token)."""
    while i < len(s) and s[i] == ' ':
        i += 1
    if i >= len(s):
        return '', i
    if s[i] == '{':
        depth, j = 0, i
        while j < len(s):
            if s[j] == '\\':
                j += 2; continue
            depth += (s[j] == '{') - (s[j] == '}')
            if depth == 0:
                return s[i + 1:j], j + 1
            j += 1
        return s[i + 1:], len(s)
    if s[i] == '\\':
        m = re.match(r'\\([A-Za-z]+|.?)', s[i:], re.S)
        return m.group(), i + len(m.group())
    return s[i], i + 1


def latex_fallback(s):
    """Small TeX reader for expressions latex2mathml rejects (unknown commands, \\text, etc.)."""
    out, i = [], 0
    while i < len(s):
        c = s[i]
        if c == '\\':
            m = re.match(r'\\([A-Za-z]+|.?)', s[i:], re.S)
            cmd = m.group(1); i += len(m.group())
            if cmd == 'frac' or cmd == 'dfrac' or cmd == 'tfrac':
                a, i = _braced(s, i); b, i = _braced(s, i)
                out.append(_wrap(latex_fallback(a)) + '/' + _wrap(latex_fallback(b)))
            elif cmd == 'sqrt':
                a, i = _braced(s, i); out.append('√' + _wrap(latex_fallback(a)))
            elif cmd in ('text', 'mathrm', 'mathit', 'mathbf', 'mathsf', 'mathcal', 'mathbb', 'operatorname',
                         'textrm', 'textit', 'textbf', 'mbox', 'boldsymbol', 'bm'):
                a, i = _braced(s, i); out.append(latex_fallback(a) if cmd != 'text' else a)
            elif cmd in ('left', 'right', 'big', 'Big', 'bigg', 'Bigg', 'displaystyle', 'limits', 'nolimits'):
                pass
            elif cmd in (',', ';', ':', '!', ' ', 'quad', 'qquad'):
                out.append(' ')
            elif cmd in ('tilde', 'hat', 'bar', 'vec', 'dot', 'ddot', 'overline'):
                a, i = _braced(s, i)
                out.append(latex_fallback(a) + {'tilde': '\u0303', 'hat': '\u0302', 'bar': '\u0304', 'overline': '\u0304',
                                                'vec': '\u20d7', 'dot': '\u0307', 'ddot': '\u0308'}[cmd])
            else:
                out.append(LATEX_SYMBOLS.get(cmd, cmd))
        elif c in '^_':
            a, i = _braced(s, i + 1)
            out.append(_script(SUP if c == '^' else SUB, latex_fallback(a)))
        elif c in '{}':
            i += 1
        elif c == '&':
            out.append(' '); i += 1
        else:
            out.append(c); i += 1
    return ''.join(out)


def latex_to_canon(value):
    value = value.strip()
    value = re.sub(r'\\(?:begin|end)\{(?:aligned|align\*?|gathered|gather\*?|split|equation\*?)\}', ' ', value)
    value = value.replace('\\\\', ' ; ')
    try:
        return render_mathml(parse_expression(value, 'latex'))
    except Exception:
        return latex_fallback(value)


def mathml_to_canon(value):
    try:
        return render_mathml(parse_expression(value, 'mathml'))
    except Exception:
        return re.sub(r'<[^>]+>', ' ', value)


def unicode_scripts(text):
    """Super/subscript glyphs (², ₂, ⁻¹) and <sup>/<sub> tags -> marker runs; other text unchanged. With
    PLAIN_SCRIPTS, plain text instead: the glyph's base character, the tag's content."""
    plain = PLAIN_SCRIPTS.get()
    if plain:
        text = SCRIPT_TAG.sub(lambda m: END if m.group('close') else SUP if m.group('tag').lower() == 'sup' else SUB, text)
    text = re.sub(r'<sup\b[^>]*>(.*?)</sup>', lambda m: SUP + m.group(1) + END, text, flags=re.I | re.S)
    text = re.sub(r'<sub\b[^>]*>(.*?)</sub>', lambda m: SUB + m.group(1) + END, text, flags=re.I | re.S)
    out, mode = [], None
    for ch in text:
        d = unicodedata.decomposition(ch) if ord(ch) > 127 and ch not in SCRIPT_SKIP else ''
        kind = SUP if d.startswith('<super>') else SUB if d.startswith('<sub>') else None
        if kind != mode:
            if mode:
                out.append(END)
            if kind:
                out.append(kind)
            mode = kind
        out.append(''.join(chr(int(h, 16)) for h in d.split()[1:]) if kind else ch)
    if mode:
        out.append(END)
    out = ''.join(out)
    return _flatten_scripts(out) if plain else out


FOOTNOTE_RUN = re.compile('\ue001([\\d,*\u2020\u2021\u00a7 ]+)\ue003(?=[\\s).,;:]|$)')


def _flatten_scripts(text):
    """PLAIN_SCRIPTS: every script run becomes its plain text set off by spaces (`T<sub>L</sub>` reads `T L`, as a
    text layer prints it; math glyphs drop the spaces and content tokens already split there), except a superscript
    footnote mark closing a word (`roses¹`, `1,236²`, a lone `¹`), which keeps its markers so footnote handling is
    unchanged. A power of ten (`10⁵`) and a short base (`x²`, `mc²`) are math and flatten."""
    def keep(m):
        start = m.start()
        base = text[:start].rsplit(None, 1)[-1] if text[:start].strip() and not text[start - 1:start].isspace() else ''
        base = re.sub('[' + MARKERS + ']', '', base)
        letters = sum(ch.isalpha() for ch in base)
        if base.endswith('10') and not letters:
            return False
        return letters == 0 or letters >= 4
    out, i = [], 0
    for m in FOOTNOTE_RUN.finditer(text):
        if keep(m):
            out.append(re.sub('[' + MARKERS + ']', ' ', text[i:m.start()]))
            out.append(m.group())
            i = m.end()
    out.append(re.sub('[' + MARKERS + ']', ' ', text[i:]))
    return ''.join(out)


def fold(text):
    """Presentation-variant folding used for every comparison (after scripts are markers)."""
    text = unicodedata.normalize('NFKC', text).translate(GLYPH_VARIANTS)
    # invisible format characters (bidi marks/isolates, BOM, soft hyphen) carry no content; ZWJ/ZWNJ do and stay
    return INVISIBLE.sub('', text)


# ---------------------------------------------------------------- Markdown/HTML parsing

CARRIERS = re.compile(r'```(?:latex|math|tex)\s*\n[\s\S]*?```|```mathml\s*\n[\s\S]*?```|<math\b[\s\S]*?</math>'
                      r'|\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)'
                      r'|(?<![\\$\w])\$(?![\s$])(?:\\.|[^$\n])+?(?<![\s\\])\$(?![$\d])')
BLOCK_TAGS = r'(?:div|section|article|aside|figure|figcaption|p|li|ul|ol|blockquote|header|footer|main|nav|caption|hr|dl|dt|dd|center|picture)'
INLINE_TAGS = r'(?:span|a|b|i|em|strong|u|s|small|big|font|mark|abbr|cite|code|kbd|var|ins|del|img|source|label|wbr|tt|q|time|data)'


def looks_like_money(value):
    return bool(re.match(r'\s*[\d.,]', value)) and not re.search(r'[\\^_{}=]', value)


def strip_svg(md):
    return re.sub(r'<svg\b[\s\S]*?</svg>', '\n\n', md, flags=re.I)


class Doc:
    """Canonical view of one Markdown document."""

    def __init__(self, markdown):
        self.math = []      # canonical math strings from explicit carriers, in order
        self.blocks = []    # (kind, canonical text, level) kind in heading/para/code/table
        self.tables = []    # list of dict(grid=[[cell]], header_rows=int, spans=set((r,c)))
        self.unicode_text = []  # prose blocks and table cells with explicit math carriers removed
        self._parse(markdown or '')

    # ---- preprocessing
    def _carriers(self, md):
        def repl(m):
            raw = m.group()
            if raw.startswith('```'):
                header, body = raw[3:-3].split('\n', 1)
                canon = mathml_to_canon(body) if 'mathml' in header else latex_to_canon(body)
                display = True
            elif raw.startswith('<math'):
                canon = mathml_to_canon(raw); display = 'display="block"' in raw
            elif raw.startswith('$$') or raw.startswith('\\['):
                canon = latex_to_canon(raw[2:-2]); display = True
            elif raw.startswith('\\('):
                canon = latex_to_canon(raw[2:-2]); display = False
            else:
                # inline $...$ never spans table cells: '$14,562</td>...<td colspan="2">$' is currency in two cells
                if looks_like_money(raw[1:-1]) or re.search(r'</?t[dhr]\b', raw, re.I):
                    return raw
                canon = latex_to_canon(raw[1:-1]); display = False
            self.math.append(' '.join(fold(canon).split()))
            ph = f'{PH_MATH}{len(self.math) - 1}{PH_CLOSE}'
            return f'\n\n{ph}\n\n' if display else ph
        return CARRIERS.sub(repl, md)

    def _html_tables(self, md):
        from lxml import html as lh

        def repl(m):
            try:
                frag = lh.fragment_fromstring(m.group(), create_parent=False)
            except Exception:
                return '\n\n' + re.sub(r'<[^>]+>', ' ', m.group()) + '\n\n'
            self.tables.append(html_table_grid(frag))
            return f'\n\n{PH_TABLE}{len(self.tables) - 1}{PH_CLOSE}\n\n'
        return re.sub(r'<table\b[\s\S]*?</table>', repl, md, flags=re.I)

    def _unicode_only(self, text):
        return ' '.join(fold(re.sub(PH_MATH + r'\d+' + PH_CLOSE, ' ', text)).split())

    def _resolve(self, text):
        text = re.sub(PH_MATH + r'(\d+)' + PH_CLOSE, lambda m: ' ' + self.math[int(m.group(1))] + ' ', text)
        return ' '.join(fold(text).split())

    def _parse(self, md):
        md = SOURCE_PLACEHOLDERS.sub(' ', md)
        md = md.replace('\r\n', '\n').replace('\r', '\n').replace('\f', '\n\n')
        md = strip_leaders_outside_math(md)   # v3.5 dot-leader handling, both sides
        md = re.sub(r'<!--[\s\S]*?-->', ' ', md)
        md = strip_svg(md)
        md = self._carriers(md)
        md = unicode_scripts(md)
        md = self._html_tables(md)
        md = re.sub(r'<h([1-6])\b[^>]*>([\s\S]*?)</h\1>', lambda m: '\n\n' + '#' * int(m.group(1)) + ' ' + ' '.join(m.group(2).split()) + '\n\n', md, flags=re.I)
        md = re.sub(r'</?' + BLOCK_TAGS + r'\b[^>]*>', '\n\n', md, flags=re.I)
        md = '\n'.join(re.sub(r'<br\s*/?>', ' ' if line.lstrip().startswith('|') else '\n', line, flags=re.I) for line in md.split('\n'))
        md = re.sub(r'</?' + INLINE_TAGS + r'\b[^>]*>', '', md, flags=re.I)
        md = re.sub(r'</?(?:thead|tbody|tfoot|tr|td|th|html|body|head|meta|link)\b[^>]*>', ' ', md, flags=re.I)
        tokens = MD.parse(md)
        i = 0
        while i < len(tokens):
            t = tokens[i]
            if t.type == 'heading_open':
                self._block('heading', tokens[i + 1], int(t.tag[1:])); i += 3; continue
            if t.type == 'paragraph_open':
                self._block('para', tokens[i + 1]); i += 3; continue
            if t.type in ('fence', 'code_block'):
                txt = self._resolve(html.unescape(t.content))
                if txt:
                    self.blocks.append(('code', txt, None))
            elif t.type == 'html_block':
                txt = self._resolve(html.unescape(re.sub(r'<[^>]+>', ' ', t.content)))
                if txt:
                    self.blocks.append(('para', txt, None))
            elif t.type == 'table_open':
                j = i
                while tokens[j].type != 'table_close':
                    j += 1
                self.tables.append(md_table_grid(tokens[i:j + 1], self._resolve))
                self.blocks.append(('table', len(self.tables) - 1, None))
                i = j + 1; continue
            i += 1
        # HTML tables: placeholders sit in their own paragraph; turn them into table blocks in place.
        out = []
        for kind, text, lvl in self.blocks:
            if kind == 'para' and isinstance(text, str) and PH_TABLE in text:
                parts = re.split(PH_TABLE + r'(\d+)' + PH_CLOSE, text)
                for k, part in enumerate(parts):
                    if k % 2:
                        out.append(('table', int(part), None))
                    elif part.strip():
                        out.append(('para', part.strip(), None))
            else:
                out.append((kind, text, lvl))
        self.blocks = out
        for t in self.tables:
            self.unicode_text.extend(c for row in collapse([[self._unicode_only(c) for c in row] for row in t['grid']]) for c in row if c)
            t['grid'] = [[self._resolve(c) for c in row] for row in t['grid']]
            t['collapsed'] = collapse(t['grid'])

    def _block(self, kind, inline, level=None):
        parts = []
        for c in inline.children or []:
            if c.type in ('text', 'code_inline'):
                parts.append(c.content)
            elif c.type in ('softbreak', 'hardbreak'):
                parts.append(' ')
            elif c.type == 'image':
                parts.append('')
        raw = ''.join(parts)
        text = self._resolve(raw)
        if PH_TABLE not in raw:
            self.unicode_text.append(self._unicode_only(raw))
        else:
            self.unicode_text.append(self._unicode_only(re.sub(PH_TABLE + r'\d+' + PH_CLOSE, ' ', raw)))
        if text:
            self.blocks.append((kind, text, level))

    # ---- derived views
    def table_text(self, idx):
        return ' '.join(c for row in self.tables[idx]['collapsed'] for c in row if c)

    def sequence(self):
        """Canonical text pieces in reading order (tables row-major, span-collapsed)."""
        return [self.table_text(t) if k == 'table' else t for k, t, _ in self.blocks]

    def prose_blocks(self):
        return [t for k, t, _ in self.blocks if k != 'table']

    def headings(self):
        return [t for k, t, _ in self.blocks if k == 'heading']


def md_table_grid(tokens, resolve):
    rows, row, cell, header_rows, in_head = [], None, None, 0, False
    for t in tokens:
        if t.type == 'thead_open':
            in_head = True
        elif t.type == 'thead_close':
            in_head = False
        elif t.type == 'tr_open':
            row = []
        elif t.type in ('td_open', 'th_open'):
            cell = []
        elif t.type == 'inline' and cell is not None:
            for c in t.children or []:
                if c.type in ('text', 'code_inline'):
                    cell.append(c.content)
                elif c.type in ('softbreak', 'hardbreak', 'html_inline'):
                    cell.append(' ')
        elif t.type in ('td_close', 'th_close') and row is not None:
            row.append(''.join(cell or [])); cell = None
        elif t.type == 'tr_close' and row is not None:
            rows.append(row); header_rows += in_head; row = None
    return {'grid': rows, 'header_rows': max(1, header_rows) if rows else 0, 'spans': set()}


def html_table_grid(table):
    occupied, spans, header_rows = {}, set(), 0
    trs = [tr for tr in table.iter('tr')]
    for r, tr in enumerate(trs):
        c = 0
        cells = [x for x in tr if isinstance(x.tag, str) and x.tag.lower() in ('td', 'th')]
        if cells and all(x.tag.lower() == 'th' for x in cells) or tr.getparent() is not None and tr.getparent().tag == 'thead':
            header_rows = r + 1 if header_rows == r else header_rows
        for x in cells:
            while (r, c) in occupied:
                c += 1
            for br in x.iter('br'):
                br.tail = ' ' + (br.tail or '')
            text = ' '.join(''.join(x.itertext()).split())
            cs = min(max(int(x.get('colspan', '1') or 1) if str(x.get('colspan', '1')).isdigit() else 1, 1), 50)
            rs = min(max(int(x.get('rowspan', '1') or 1) if str(x.get('rowspan', '1')).isdigit() else 1, 1), 200)
            for dr in range(rs):
                for dc in range(cs):
                    occupied[r + dr, c + dc] = text
                    if dr or dc:
                        spans.add((r + dr, c + dc))
            c += cs
    if not occupied:
        return {'grid': [], 'header_rows': 0, 'spans': set()}
    nr = max(r for r, _ in occupied) + 1
    nc = max(c for _, c in occupied) + 1
    grid = [[occupied.get((r, c), '') for c in range(nc)] for r in range(nr)]
    return {'grid': grid, 'header_rows': max(header_rows, 1), 'spans': spans}


def collapse(grid):
    """Span-collapse: within a row, and then within a column, a run of identical non-empty adjacent cells keeps
    only its first cell. Applied identically to gold and prediction, so a span repeated, given once, or written
    as colspan/rowspan yields the same grid."""
    g = [list(r) for r in grid]
    width = max((len(r) for r in g), default=0)
    for r in g:
        r.extend([''] * (width - len(r)))
        for c in range(len(r) - 1, 0, -1):
            if r[c] and r[c] == r[c - 1]:
                r[c] = ''
    for c in range(width):
        for r in range(len(g) - 1, 0, -1):
            if g[r][c] and g[r][c] == g[r - 1][c]:
                g[r][c] = ''
    return g


# ---------------------------------------------------------------- tokens

NOSPACE = re.compile(r'[\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]')
_CAT_CACHE = {}


def _cls(ch):
    k = _CAT_CACHE.get(ch)
    if k is None:
        cat = unicodedata.category(ch)
        k = 'M' if cat[0] == 'M' else 'N' if cat == 'Nd' else 'C' if NOSPACE.match(ch) else 'L' if cat[0] in 'LN' else 'S' if ch.isspace() else 'P'
        _CAT_CACHE[ch] = k
    return k


def tokens(text, keep_scripts=False):
    """Letter runs (combining marks attached), digit runs, single symbols; scripts without spaces (CJK, Thai,
    Khmer, Myanmar, kana, Hangul syllables) one character per token. Digit/letter boundaries split, so spacing
    LaTeX ignores (`mol^{-1}K` vs `mol⁻¹ K`) does not change tokens."""
    if not keep_scripts:
        text = text.replace(SUP, ' ').replace(SUB, ' ').replace(END, ' ')
    out, buf, kind = [], '', None
    for ch in text:
        k = _cls(ch)
        if k == 'M':
            if buf:
                buf += ch
            elif out:
                out[-1] += ch
            continue
        if k == kind and k in 'LN':
            buf += ch; continue
        if buf:
            out.append(buf)
        buf, kind = '', None
        if k in 'LN':
            buf, kind = ch, k
        elif k in 'CP':
            out.append(ch)
    if buf:
        out.append(buf)
    return out


def is_word(tok):
    return bool(NOSPACE.match(tok)) or (len(tok) >= 3 and tok[0].isalnum())


def f1(a, b):
    a, b = Counter(a), Counter(b)
    total = sum(a.values()) + sum(b.values())
    return 2 * sum((a & b).values()) / total if total else 1.0


def sim(a, b):
    if a == b:
        return 1.0
    if not a or not b:
        return 0.0
    return SequenceMatcher(None, a, b, autojunk=False).ratio()


def cellnorm(c):
    return ' '.join(c.replace(SUP, '').replace(SUB, '').replace(END, '').split())


def excerpt(s, n=80):
    s = s.replace(SUP, '^{').replace(SUB, '_{').replace(END, '}')
    return s if len(s) <= n else s[:n - 1] + '…'


# ---------------------------------------------------------------- math spans

MATH_SYMBOLS = set('≤≥≠≈±∓×÷√∑∏∫∮∞∂∇∈∉⊂⊆⊃∪∩→←↔⇒⇔∀∃∝∼≃≡⊥∥⋯ℏ') | set(MARKERS)
OPERATORS = set('=+-×÷/·<>≤≥≠≈±∼≡→∝')
def is_footnote(word):
    """`roses¹`, `Wiśniewski²`, `Ferrer-Ibáñez³`, a lone `¹`, `text.¹`: a digit/asterisk superscript run closing a
    word whose base is empty or has >= 4 letters. Footnote, affiliation and allergen markers, not math."""
    m = re.search('\ue001([^\ue001-\ue003]+)\ue003(\\W*)$', word)
    if not m or not re.fullmatch(r'[\d,*†‡ ]+', m.group(1)):
        return False
    base = word[:m.start()]
    letters = sum(1 for ch in base if ch.isalpha())
    return (letters == 0 and not any(ch.isdigit() for ch in base)) or letters >= 4 and not any(ch in MATH_SYMBOLS or ch in '=' for ch in base)


RELATIONS = {'=', '≤', '≥', '≈', '≠', '<', '>', '±', '×', '≡', '∝', '→'}


def math_spans(text):
    """Unicode math spans in canonical text: words carrying scripts or math symbols (or a bare relation between
    short operands), grown across adjacent operator words and their operands (`E = mc²`, `λ = 1×10⁻⁴`,
    `a/b ≤ √x`, `K = 3`)."""
    words = [w for w in text.split(' ') if w]
    # footnote, affiliation and allergen markers (`roses¹`, `Wiśniewski²`, a lone `¹`) are superscripts but not
    # math: they stay in content tokens only
    words = [re.sub('\ue001[^\ue001-\ue003]+\ue003(?=\\W*$)', '', w) if is_footnote(w) else w for w in words]
    words = [w for w in words if w]
    op = [all(ch in OPERATORS or ch in MATH_SYMBOLS for ch in w) for w in words]
    atom = [any(ch in MATH_SYMBOLS for ch in w) or w in RELATIONS or bool(re.search(r'\w[=<>≤≥]\w', w)) for w in words]
    spans, i = [], 0
    while i < len(words):
        if not atom[i]:
            i += 1; continue
        a = b = i
        while True:
            moved = False
            if a >= 1 and (atom[a - 1] or op[a - 1] or (op[a] and len(words[a - 1]) <= 12)):
                a -= 1; moved = True
            if b + 1 < len(words) and (atom[b + 1] or op[b + 1] or (op[b] and len(words[b + 1]) <= 12)):
                b += 1; moved = True
            if not moved:
                break
        span = ' '.join(words[a:b + 1]).strip(' .,;:')
        while span.endswith('(') or (span.endswith(')') and span.count(')') > span.count('(')):
            span = span[:-1].rstrip(' .,;:')
        while span.startswith(')') or (span.startswith('(') and span.count('(') > span.count(')')):
            span = span[1:].lstrip()
        if len(glyphs(span)) >= 2:
            spans.append(span)
        i = b + 1
    return spans


N_ARY = str.maketrans({'∑': 'Σ', '∏': 'Π'})


def glyphs(s):
    # math-only folding: a text layer may carry a sum as Greek capital sigma
    return re.sub(r'[\s()]', '', s).translate(N_ARY)


def best_window(g, hay):
    """(score, coverage, window): score = similarity x coverage of the best window of `hay` for glyphs `g`."""
    if not g:
        return 1.0, 1.0, ''
    if g in hay:
        return 1.0, 1.0, g
    n = len(g)
    starts = set()
    for k in range(max(1, n - 1)):
        gram = g[k:k + 2]
        if len(gram) < 2 or gram[0] in MARKERS and gram[1] in MARKERS:
            continue
        i = hay.find(gram)
        while i != -1 and len(starts) < 3000:
            starts.add(max(0, i - k - 1))
            i = hay.find(gram, i + 1)
    best = (0.0, 0.0, '')
    for st in starts:
        w = hay[st:st + n + 3]
        sm = SequenceMatcher(None, g, w, autojunk=False)
        blocks = [b for b in sm.get_matching_blocks() if b.size >= min(2, n)]
        if not blocks:
            continue
        m = sum(b.size for b in blocks)
        w2 = w[blocks[0].b:blocks[-1].b + blocks[-1].size]
        ratio = 2 * m / (n + len(w2))
        cov = m / n
        if ratio * cov > best[0]:
            best = (ratio * cov, cov, w2)
    return best


def score_math(gold, pred):
    spans = list(gold.math) + [s for t in gold.unicode_text for s in math_spans(t)]
    seen, uniq = Counter(), [s for s in spans if len(glyphs(s)) >= 2]
    if not uniq:
        return None, {}, 0
    hay = glyphs(' '.join(pred.sequence()))
    flags = {'near_miss_math': [], 'truncated_math': [], 'missing_math': []}
    total = 0.0
    plain = lambda s: re.sub('[' + MARKERS + ']', '', s)
    for s in uniq:
        g = glyphs(s)
        seen[g] += 1
        score, cov, win = best_window(g, hay)
        total += score
        if score >= 0.999:
            continue
        # coverage on baseline glyphs separates truncation from lost super/subscripts
        pcov = best_window(plain(g), plain(hay))[1] if plain(g) else cov
        if pcov < 0.3:
            flags['missing_math'].append(excerpt(s))
        elif pcov < 0.75:
            flags['truncated_math'].append(f'{excerpt(s)} -> {excerpt(win)}')
        else:
            flags['near_miss_math'].append(f'{excerpt(s)} -> {excerpt(win)}')
    return total / len(uniq), {k: v for k, v in flags.items() if v}, len(uniq)


# ---------------------------------------------------------------- tables

def align_rows(G, P, rowsim, thresh=0.3):
    """Monotone row alignment maximizing total similarity (rows below `thresh` are left unaligned)."""
    n, m = len(G), len(P)
    S = [[rowsim(i, j) for j in range(m)] for i in range(n)]
    dp = [[0.0] * (m + 1) for _ in range(n + 1)]
    for i in range(n):
        for j in range(m):
            s = S[i][j] if S[i][j] >= thresh else -1
            dp[i + 1][j + 1] = max(dp[i][j + 1], dp[i + 1][j], dp[i][j] + s if s >= 0 else -1)
    pairs, i, j = [], n, m
    while i and j:
        s = S[i - 1][j - 1]
        if s >= thresh and abs(dp[i][j] - (dp[i - 1][j - 1] + s)) < 1e-9:
            pairs.append((i - 1, j - 1, s)); i -= 1; j -= 1
        elif dp[i][j] == dp[i - 1][j]:
            i -= 1
        else:
            j -= 1
    return list(reversed(pairs))


def bag_row_sim(a, b):
    ta = [t for c in a for t in tokens(c)]
    tb = [t for c in b for t in tokens(c)]
    if not ta and not tb:
        return 1.0
    return f1(ta, tb)


def map_columns(G, P, rows):
    """Greedy one-to-one column mapping by summed cell similarity over aligned rows."""
    gw = max((len(r) for r in G), default=0)
    pw = max((len(r) for r in P), default=0)
    S = [[0.0] * pw for _ in range(gw)]
    W = [0] * gw
    for i, j, _ in rows:
        for c in range(gw):
            g = cellnorm(G[i][c]) if c < len(G[i]) else ''
            if not g:
                continue
            W[c] += 1
            for d in range(pw):
                p = cellnorm(P[j][d]) if d < len(P[j]) else ''
                S[c][d] += sim(g, p)
    cand = sorted(((S[c][d], c, d) for c in range(gw) for d in range(pw) if S[c][d] > 0), reverse=True)
    mapping, used = {}, set()
    for s, c, d in cand:
        if c not in mapping and d not in used:
            mapping[c] = d; used.add(d)
    return mapping, S, W


def header_labels(grid, header_rows):
    labels = []
    for r in range(min(header_rows, len(grid))):
        row = grid[r]; c = 0
        while c < len(row):
            if not cellnorm(row[c]):
                c += 1; continue
            e = c
            while e + 1 < len(row) and row[e + 1] == row[c]:
                e += 1
            labels.append((r, c, e, cellnorm(row[c])))
            c = e + 1
    return labels


def score_table_pair(gt, pt, gold_vocab, flags):
    G, P = gt['collapsed'], pt['collapsed'] if pt else []
    gcells = sum(1 for r in G for c in r if cellnorm(c))
    if not P:
        return {'cellSum': 0.0, 'gold': gcells, 'pred': 0, 'structure': 0.0, 'header': 0.0 if header_labels(gt['grid'], gt['header_rows']) else None,
                'headerN': len(header_labels(gt['grid'], gt['header_rows']))}
    pcells = sum(1 for r in P for c in r if cellnorm(c))
    rows = align_rows(G, P, lambda i, j: bag_row_sim(G[i], P[j]))
    mapping, S, W = map_columns(G, P, rows)
    # second pass: realign rows with the column mapping
    def mapped_sim(i, j):
        vals = []
        for c in range(len(G[i])):
            g = cellnorm(G[i][c])
            d = mapping.get(c)
            p = cellnorm(P[j][d]) if d is not None and d < len(P[j]) else ''
            if g or p:
                vals.append(sim(g, p))
        extra = sum(1 for d in range(len(P[j])) if d not in mapping.values() and cellnorm(P[j][d]))
        return sum(vals) / (len(vals) + extra) if vals or extra else 1.0
    rows = align_rows(G, P, lambda i, j: max(mapped_sim(i, j), 0.8 * bag_row_sim(G[i], P[j])))
    mapping, S, W = map_columns(G, P, rows)
    cell_sum = 0.0
    aligned_pred = set()
    for i, j, _ in rows:
        for c in range(len(G[i])):
            g = cellnorm(G[i][c])
            d = mapping.get(c)
            p = cellnorm(P[j][d]) if d is not None and d < len(P[j]) else ''
            if not g:
                continue
            s = sim(g, p)
            cell_sum += s
            if p:
                aligned_pred.add((j, d))
            if 0.6 <= s < 1:
                flags['near_miss_cell'].append(f'{excerpt(g, 40)} -> {excerpt(p, 40)}')
            elif p and s < 0.6:
                flags['wrong_cell'].append(f'{excerpt(g, 40)} -> {excerpt(p, 40)}')
            elif not p:
                flags['missing_cell'].append(excerpt(g, 40))
    for j, prow in enumerate(P):
        for d, p in enumerate(prow):
            p = cellnorm(p)
            if p and (j, d) not in aligned_pred:
                toks = [t for t in tokens(p) if is_word(t)]
                if toks and sum(t not in gold_vocab for t in toks) / len(toks) >= 0.5:
                    flags['hallucinated_cell'].append(excerpt(p, 60))
    aligned_g = {i for i, _, _ in rows}
    for i, r in enumerate(G):
        if i not in aligned_g and any(cellnorm(c) for c in r):
            flags['dropped_row'].append(excerpt(' | '.join(cellnorm(c) for c in r), 70))
    gcols = [c for c in range(len(W)) if W[c]]
    dropped = [c for c in gcols if c not in mapping or S[c][mapping[c]] / W[c] < 0.3]
    for c in dropped:
        head = next((cellnorm(r[c]) for r in G if c < len(r) and cellnorm(r[c])), '')
        flags['dropped_column'].append(f'col {c}: {excerpt(head, 40)}')
    kept = sorted(c for c in gcols if c not in dropped)
    inv = sum(1 for a in range(len(kept)) for b in range(a + 1, len(kept)) if mapping[kept[a]] > mapping[kept[b]])
    pairs_n = len(kept) * (len(kept) - 1) / 2
    if inv:
        flags['swapped_columns'].append(f'{inv} inverted column pair(s): ' + excerpt(', '.join(next((cellnorm(r[c]) for r in G if cellnorm(r[c])), '?') for c in kept), 60))
    g_rows = sum(1 for r in G if any(cellnorm(c) for c in r))
    p_rows = sum(1 for r in P if any(cellnorm(c) for c in r))
    row_f = 2 * len(rows) / (g_rows + p_rows) if g_rows + p_rows else 1.0
    p_cols = sum(1 for d in range(max((len(r) for r in P), default=0)) if any(d < len(r) and cellnorm(r[d]) for r in P))
    col_f = 2 * len(kept) / (len(gcols) + p_cols) if gcols or p_cols else 1.0
    structure = (row_f + col_f) / 2 * (1 - (inv / pairs_n if pairs_n else 0))
    # header-at-least-once recall: each gold header label (a span run counts once) must appear at least once in
    # the aligned prediction row within the columns its span maps to
    labels = header_labels(gt['grid'], gt['header_rows'])
    row_of = {i: j for i, j, _ in rows}
    hsum = 0.0
    for r, c0, c1, text in labels:
        best = 0.0
        if r in row_of:
            j = row_of[r]
            cols = {mapping[c] for c in range(c0, c1 + 1) if c in mapping}
            prow = pt['grid'][j] if j < len(pt['grid']) else []
            for d in cols:
                if d < len(prow):
                    best = max(best, sim(text, cellnorm(prow[d])))
        hsum += best
        if best < 0.8:
            flags['header_missing'].append(excerpt(text, 50))
    return {'cellSum': cell_sum, 'gold': gcells, 'pred': pcells, 'structure': structure,
            'header': hsum / len(labels) if labels else None, 'headerN': len(labels)}


def score_tables(gold, pred, gold_vocab, flags):
    if not gold.tables or not any(any(cellnorm(c) for r in t['collapsed'] for c in r) for t in gold.tables):
        return None, {}
    gtok = [tokens(gold.table_text(i)) for i in range(len(gold.tables))]
    ptok = [tokens(pred.table_text(j)) for j in range(len(pred.tables))]
    assign = {}
    for j, pt in enumerate(ptok):
        scores = [(f1(gt, pt), i) for i, gt in enumerate(gtok)]
        best = max(scores, default=(0, None))
        if best[0] >= 0.2:
            assign.setdefault(best[1], []).append(j)
    unassigned_pred = [j for j in range(len(pred.tables)) if not any(j in v for v in assign.values())]
    cell_sum = gold_n = pred_n = 0.0
    struct_w = struct_sum = head_sum = head_n = 0.0
    for i, gt in enumerate(gold.tables):
        js = sorted(assign.get(i, []))
        if js:
            grid = [row for j in js for row in pred.tables[j]['grid']]
            pt = {'grid': grid, 'collapsed': collapse(grid)}
        else:
            pt = None
            if gtok[i]:
                flags['missing_table'].append(excerpt(gold.table_text(i), 60))
        r = score_table_pair(gt, pt, gold_vocab, flags)
        cell_sum += r['cellSum']; gold_n += r['gold']; pred_n += r['pred']
        struct_sum += r['structure'] * r['gold']; struct_w += r['gold']
        if r['header'] is not None:
            head_sum += r['header'] * r['headerN']; head_n += r['headerN']
    for j in unassigned_pred:
        cells = [cellnorm(c) for row in pred.tables[j]['collapsed'] for c in row if cellnorm(c)]
        pred_n += len(cells)
        for p in cells:
            toks = [t for t in tokens(p) if is_word(t)]
            if toks and sum(t not in gold_vocab for t in toks) / len(toks) >= 0.5:
                flags['hallucinated_cell'].append(excerpt(p, 60))
    cell = 2 * cell_sum / (gold_n + pred_n) if gold_n + pred_n else 1.0
    structure = struct_sum / struct_w if struct_w else 0.0
    header = head_sum / head_n if head_n else None
    parts = {'tableCell': cell, 'tableStructure': structure, 'tableHeaderOnce': header, 'tableGoldCells': int(gold_n)}
    total = 0.5 * cell + 0.25 * structure + 0.25 * (header if header is not None else structure)
    return total, parts


# ---------------------------------------------------------------- document score

def anchors(items):
    values = [tokens(x) for x in items if tokens(x)]
    return [tuple(x[-4:] + y[:4]) for x, y in zip(values, values[1:])]


def heading_score(gold, pred):
    gh, ph = gold.headings(), pred.headings()
    if not gh:
        return None
    norm = lambda s: ' '.join(cellnorm(s).casefold().split())
    gh, ph = [norm(h) for h in gh], [norm(h) for h in ph]
    used, hit = set(), 0.0
    for g in gh:
        best, bj = 0.0, None
        for j, p in enumerate(ph):
            if j in used or re.findall(r'\d+', g) != re.findall(r'\d+', p):
                continue  # fuzzy text, but section numbers must agree (2.1 vs 2.2 is a different heading)
            s = sim(g, p)
            if s > best:
                best, bj = s, j
            if s == 1:
                break
        if best >= 0.8:
            used.add(bj); hit += best
    p = hit / len(ph) if ph else 0.0
    r = hit / len(gh)
    return 2 * p * r / (p + r) if p + r else 0.0


def hallucination(gold_tokens, pred_tokens, flags):
    """Invented words: predicted word tokens absent from the gold. A fragment of a gold word (a split word such
    as `Auftragsw ert`, broken Arabic joins) or a token that joins its neighbour into a gold word is a fidelity
    error already charged to content and order, not an invention, so it is not counted here."""
    vocab = set(gold_tokens)
    joined = '\x00' + '\x00'.join(t for t in vocab if is_word(t) or len(t) > 1) + '\x00'
    seq = [t for t in pred_tokens if is_word(t) or (len(t) > 1 and t[0].isalnum())]
    def invented(k):
        t = seq[k]
        if t in vocab or not is_word(t):
            return False
        if t in joined:
            return False
        for a, b in ((seq[k - 1] if k else None, t), (t, seq[k + 1] if k + 1 < len(seq) else None)):
            if a and b and (a + b) in joined:
                return False
        return True
    flags_k = [invented(k) for k in range(len(seq))]
    words = sum(1 for t in seq if is_word(t))
    unknown = sum(flags_k)
    run, longest = [], 0
    def close():
        nonlocal run, longest
        if len(run) >= 4:
            flags['hallucinated_text'].append(excerpt(' '.join(run), 80))
        longest = max(longest, len(run)); run = []
    for t, bad in zip(seq, flags_k):
        if bad:
            run.append(t)
        elif is_word(t):
            close()
    close()
    return (unknown / words if words else 0.0), unknown, longest


def score_markdown(gold_md, pred_md):
    gold, pred = Doc(gold_md), Doc(pred_md)
    flags = {k: [] for k in FLAG_NAMES}
    gseq = [t for piece in gold.sequence() for t in tokens(piece)]
    pseq = [t for piece in pred.sequence() for t in tokens(piece)]
    row = {'judgeVersion': VERSION}
    row['content'] = f1(gseq, pseq) if gseq else None
    row['order'] = SequenceMatcher(None, gseq, pseq, autojunk=False).ratio() if gseq else None
    gb = gold.prose_blocks()
    row['paragraphs'] = (f1(anchors(gb), anchors(pred.prose_blocks())) if pred.prose_blocks() else 0.0) if len(gb) > 1 else None
    row['headings'] = heading_score(gold, pred)
    vocab = set(gseq)
    tables, parts = score_tables(gold, pred, vocab, flags)
    row['tables'] = tables
    row.update(parts)
    row['math'], mflags, row['mathSpans'] = score_math(gold, pred)
    for k, v in mflags.items():
        flags[k].extend(v)
    rate, unknown, longest = hallucination(gseq, pseq, flags)
    row['halluc'] = rate
    row['hallucTokens'] = unknown
    row['hallucLongestRun'] = longest
    row['hallucCells'] = len(flags['hallucinated_cell'])
    row['hallucGate'] = rate <= GATE_RATE and longest < GATE_RUN
    vals = [row[k] for k in QUALITY if row[k] is not None]
    row['qualityMean'] = sum(vals) / len(vals) if vals else None
    # Evidence-weighted mean: a component backed by one heading, one math span or a three-cell table cannot move
    # quality as much as content does. Full weight at EVIDENCE_FULL units of gold evidence.
    evidence = {'content': 1, 'order': 1, 'paragraphs': max(0, len(gb) - 1) / EVIDENCE_FULL['paragraphs'],
                'headings': len(gold.headings()) / EVIDENCE_FULL['headings'],
                'tables': parts.get('tableGoldCells', 0) / EVIDENCE_FULL['tables'], 'math': row['mathSpans'] / EVIDENCE_FULL['math']}
    w = {k: min(1.0, evidence[k]) for k in QUALITY if row[k] is not None}
    row['weights'] = {k: round(v, 3) for k, v in w.items()}
    row['quality'] = sum(w[k] * row[k] for k in w) / sum(w.values()) if w and sum(w.values()) else None
    row['flags'] = {k: {'count': len(v), 'examples': v[:5]} for k, v in flags.items() if v}
    return row
