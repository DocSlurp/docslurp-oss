"""Shared Markdown, dot-leader, and math normalization for the fidelity scorer."""
import re
import xml.etree.ElementTree as ET

from latex2mathml.converter import convert
from markdown_it import MarkdownIt

MATH_NS = 'http://www.w3.org/1998/Math/MathML'
OMML_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/math'
MD = MarkdownIt('commonmark').enable('table')


def tag(node):
    return node.tag.split('}')[-1]


def xml(value):
    if len(value) > 20000 or re.search(r'<!DOCTYPE|<!ENTITY', value, re.I):
        raise ValueError('XML entities/DTD or oversized expression are unsupported')
    return ET.fromstring(value)


def omml(node):
    """Convert the explicitly supported OMML presentation subset to MathML."""
    name = tag(node)
    children = list(node)
    if name.endswith('Pr'):
        return ET.Element('mrow')
    if name in ['oMath', 'oMathPara', 'e', 'num', 'den', 'sub', 'sup', 'deg', 'lim', 'mr']:
        result = ET.Element('math' if name in ['oMath','oMathPara'] else 'mtr' if name == 'mr' else 'mrow')
        result.extend(omml(c) for c in children if not tag(c).endswith('Pr'))
        return result
    if name == 'r':
        value = ''.join(c.text or '' for c in children if tag(c) == 't')
        result = ET.Element('mrow')
        for part in re.findall(r'\d+(?:\.\d+)?|[^\s]', value):
            child = ET.SubElement(result, 'mn' if part[0].isdigit() else 'mi' if part.isalpha() else 'mo'); child.text = part
        return result
    specs = {'sSub': ('msub',['e','sub']), 'sSup': ('msup',['e','sup']),
             'sSubSup': ('msubsup',['e','sub','sup']), 'f': ('mfrac',['num','den']),
             'rad': ('mroot',['e','deg'])}
    if name in specs:
        target, fields = specs[name]; result = ET.Element(target)
        for field in fields:
            found = next((c for c in children if tag(c) == field), None)
            if found is None:
                if name == 'rad' and field == 'deg':
                    result.tag = 'msqrt'; continue
                raise ValueError(f'OMML {name} missing {field}')
            result.append(omml(found))
        return result
    if name == 'm':
        result = ET.Element('mtable')
        for row in children:
            if tag(row) == 'mr':
                tr = ET.SubElement(result,'mtr')
                for cell in row:
                    if tag(cell) == 'e':
                        td = ET.SubElement(tr,'mtd'); td.append(omml(cell))
        return result
    raise ValueError(f'Unsupported OMML element: {name}')


def parse_expression(value, format='latex'):
    if not isinstance(value, str) or not value.strip() or len(value) > 20000:
        raise ValueError('Empty or oversized expression')
    if format == 'latex':
        balance = 0
        for char in re.sub(r'\\[{}]', '', value):
            balance += (char == '{') - (char == '}')
            if balance < 0: raise ValueError('Unbalanced LaTeX braces')
        if balance: raise ValueError('Unbalanced LaTeX braces')
        # The converter supports matrix rows; map aligned rows without losing cells.
        value = value.replace(r'\begin{aligned}', r'\begin{matrix}').replace(r'\end{aligned}', r'\end{matrix}')
        root = xml(convert(value))
        if '\\' in ''.join(root.itertext()):
            raise ValueError('Unsupported or unknown LaTeX command')
    else:
        # Renderers accept MathML without xmlns and OMML with an undeclared m: prefix; declare them before parsing.
        if format == 'mathml' and re.match(r'\s*<math\b(?![^>]*\bxmlns=)', value):
            value = re.sub(r'<math\b', f'<math xmlns="{MATH_NS}"', value, count=1)
        if format == 'omml' and not re.search(r'xmlns:m=', value):
            value = re.sub(r'<m:(oMathPara|oMath)\b', lambda m: f'<m:{m.group(1)} xmlns:m="{OMML_NS}"', value, count=1)
        root = xml(value)
        if format == 'omml':
            if root.tag not in [f'{{{OMML_NS}}}oMath', f'{{{OMML_NS}}}oMathPara']:
                raise ValueError('Expected namespaced OMML oMath/oMathPara')
            root = omml(root)
        elif tag(root) != 'math' or not root.tag.startswith('{'+MATH_NS+'}'):
            raise ValueError('Expected namespaced MathML math element')
    arity = {'mfrac':2, 'msub':2, 'msup':2, 'msubsup':3, 'mroot':2, 'munder':2, 'mover':2, 'munderover':3}
    allowed = {'math','mrow','mstyle','mi','mn','mo','mtext','mspace','msqrt','mtable','mtr','mtd','semantics','annotation','annotation-xml','mpadded','menclose'} | set(arity)
    for node in root.iter():
        name = tag(node)
        if name not in allowed: raise ValueError(f'Unsupported MathML element: {name}')
        if name in arity and len(node) != arity[name]: raise ValueError(f'Invalid arity for {name}')
    if not ''.join(root.itertext()).strip(): raise ValueError('Empty mathematical content')
    return root


CARRIERS = re.compile(r'```(?:latex|math|mathml|omml|ooxml)\s*\n[\s\S]*?```|<math\b[\s\S]*?</math>|<m:oMath(?:Para)?\b[\s\S]*?</m:oMath(?:Para)?>|\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|(?<![\\$])\$(?![\s$])(?:\\.|[^$\n])+?(?<![\s\\])\$(?![$\d])')

LEADER = re.compile(r'(?:(?<=\s)|(?<=^)|(?<=\|))[.·…]{3,}(?=\s*(?:[\d|]|$))|[.·…]{4,}|…{2,}', re.M)


ENTITY_CHARS = {'&#46;': '.', '&#x2e;': '.', '&#183;': '·', '&#xb7;': '·', '&middot;': '·', '&hellip;': '…', '&#8230;': '…', '&#x2026;': '…'}
ENTITY_DOT = re.compile('|'.join(re.escape(k) for k in ENTITY_CHARS), re.I)
ENTITY_DOT_RUN = re.compile(r'(?:' + ENTITY_DOT.pattern + r'|[.·…]){3,}', re.I)


def leader_weight(run):
    return sum(3 if c == '…' else 1 for c in run)


def strip_leaders(text):
    """Collapse dot-leader runs (see LEADER) to a space."""
    if not isinstance(text, str):
        return text
    # Markdown readers decode entity-encoded dots (`&#46;`), so runs of them are leaders too. Only runs are decoded:
    # a lone `1&#46;` must stay an escaped period rather than become a list marker.
    text = ENTITY_DOT_RUN.sub(lambda m: ENTITY_DOT.sub(lambda e: ENTITY_CHARS[e.group().lower()], m.group()), text)
    return LEADER.sub(lambda m: ' ' if leader_weight(m.group()) >= 3 else m.group(), text)


def strip_leaders_outside_math(markdown):
    """strip_leaders on Markdown, leaving explicit math carriers (where `\\ldots`-style dots matter) alone."""
    out, last = [], 0
    for m in CARRIERS.finditer(markdown):
        out.append(strip_leaders(markdown[last:m.start()])); out.append(m.group()); last = m.end()
    out.append(strip_leaders(markdown[last:]))
    return ''.join(out)
