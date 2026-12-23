#!/usr/bin/env python3
"""Preserve XLSX formula source and cached values; never recalculate formulas."""
import argparse
import posixpath
import re
import zipfile
from defusedxml import ElementTree as ET

NS = {'s': 'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
      'r': 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'}
MAX_XML_BYTES = 32 * 1024 * 1024
MAX_FORMULAS = 100_000


def read_xml(archive, name):
    if archive.getinfo(name).file_size > MAX_XML_BYTES:
        raise ValueError('Workbook XML exceeds formula context limit')
    return ET.fromstring(archive.read(name), forbid_dtd=True)


def escape(value):
    return str(value).replace('\\', '\\\\').replace('|', '\\|').replace('\n', '<br>')


def formula_cells(archive, name):
    """Clear completed worksheet rows instead of retaining all cell XML.

    Keep each row intact until its end event so formula/cached-value children
    survive. XML byte and formula count limits still apply to the whole input.
    """
    if archive.getinfo(name).file_size > MAX_XML_BYTES:
        raise ValueError('Workbook XML exceeds formula context limit')
    with archive.open(name) as source:
        row_tag = '{%s}row' % NS['s']
        cell_tag = '{%s}c' % NS['s']
        formula_tag = '{%s}f' % NS['s']
        for _, element in ET.iterparse(source, events=('end',), forbid_dtd=True):
            if element.tag == row_tag:
                for cell in element:
                    if cell.tag == cell_tag and cell.find(formula_tag) is not None:
                        yield cell
                element.clear()



def formula_context(filename):
    rows = []
    with zipfile.ZipFile(filename) as archive:
        workbook = read_xml(archive, 'xl/workbook.xml')
        relationships = read_xml(archive, 'xl/_rels/workbook.xml.rels')
        targets = {item.attrib['Id']: item.attrib['Target'] for item in relationships}
        for sheet in workbook.findall('s:sheets/s:sheet', NS):
            target = targets.get(sheet.attrib.get('{%s}id' % NS['r']))
            if not target:
                continue
            name = posixpath.normpath(target.lstrip('/') if target.startswith('/') else 'xl/' + target)
            if not name.startswith('xl/'):
                raise ValueError('Invalid worksheet path')
            for cell in formula_cells(archive, name):
                formula = cell.find('s:f', NS)
                if formula is None:
                    continue
                cached = cell.find('s:v', NS)
                expression = '=' + (formula.text or '') if formula.text else 'Shared/array formula reference (not expanded)'
                rows.append([sheet.attrib.get('name', ''), cell.attrib.get('r', ''), expression,
                             cached.text if cached is not None and cached.text is not None else 'Not cached',
                             cell.attrib.get('t', 'n')])
                if len(rows) > MAX_FORMULAS:
                    raise ValueError('Workbook exceeds formula context limit')
    return render_formula_rows(rows)


REFERENCE = re.compile(r"(?<![A-Za-z0-9_.])(\$?)([A-Z]{1,3})(\$?)([0-9]{1,7})(?![A-Za-z0-9_(!])")
# Quoted text and quoted sheet names stay verbatim; whole columns and rows (A:A, 1:1) have no fill pattern.
QUOTED = re.compile(r"(\"[^\"]*\"|'(?:[^']|'')*')")
WHOLE_LINE = re.compile(r"(?<![A-Za-z0-9_.$])\$?(?:[A-Z]{1,3}:\$?[A-Z]{1,3}|[0-9]{1,7}:\$?[0-9]{1,7})(?![A-Za-z0-9_(!])")
CELL = re.compile(r"([A-Z]{1,3})([0-9]{1,7})")
INTRO = ('\n\n## Spreadsheet formula source\n\nFormulas are source expressions. Cached values were stored by the workbook author; '
         'they have not been recalculated.')


# Excel's own limit on formula length: a longer expression is not a real fill and is listed on its own line, unparsed.
MAX_FILL_FORMULA = 8192


def column_number(letters):
    number = 0
    for letter in letters:
        number = number * 26 + ord(letter) - 64
    return number


def fill_pattern(expression, column, row):
    """The formula with each relative reference written as an offset from its own cell, so a formula filled down or across
    reads the same in every cell of the fill; None when it has no such pattern (a whole column or row is referenced).
    Quoted text and quoted sheet names are left alone, and a sheet name (`Q1!`) is never read as a cell."""
    def relative(match):
        column_fixed, letters, row_fixed, digits = match.groups()
        return ('$' + letters if column_fixed else 'C[%d]' % (column_number(letters) - column)) + \
               ('$' + digits if row_fixed else 'R[%d]' % (int(digits) - row))
    if len(expression) > MAX_FILL_FORMULA:
        return None
    parts = QUOTED.split(expression)
    if any(WHOLE_LINE.search(part) for index, part in enumerate(parts) if index % 2 == 0):
        return None
    return ''.join(part if index % 2 else REFERENCE.sub(relative, part) for index, part in enumerate(parts))


def formula_fills(rows):
    """Formula cells grouped into fills: [sheet, first cell, last cell, formula, cached value, type of the first cell]. A cell directly below
    (or directly right of) a fill's last cell, holding the same formula relative to itself, joins that fill; a fill runs
    one way. Everything else starts a fill of its own. Order of first appearance is kept; one pass over the cells."""
    fills, below, beside = [], {}, {}
    for sheet, reference, expression, cached, kind in rows:
        match = CELL.fullmatch(reference or '')
        if not match or not expression.startswith('='):
            fills.append({'sheet': sheet, 'first': reference, 'last': reference, 'formula': expression, 'cached': cached, 'kind': kind})
            continue
        column, row = column_number(match[1]), int(match[2])
        pattern = fill_pattern(expression, column, row)
        fill = None
        if pattern is None:
            fills.append({'sheet': sheet, 'first': reference, 'last': reference, 'formula': expression, 'cached': cached, 'kind': kind})
            continue
        for direction, candidate in (('down', below.get((sheet, column))), ('across', beside.get((sheet, row)))):
            at = (column, row - 1) if direction == 'down' else (column - 1, row)
            if candidate and candidate['at'] == at and candidate['pattern'] == pattern and candidate['direction'] in (None, direction):
                fill = candidate
                fill['direction'], fill['last'] = direction, reference
                break
        if fill is None:
            fill = {'sheet': sheet, 'first': reference, 'last': reference, 'formula': expression, 'cached': cached, 'kind': kind,
                    'pattern': pattern, 'direction': None}
            fills.append(fill)
        fill['at'] = (column, row)
        below[(sheet, column)] = beside[(sheet, row)] = fill
    return [[fill['sheet'], fill['first'], fill['last'], fill['formula'], fill['cached'], fill['kind']] for fill in fills]


def render_formula_rows(rows):
    """The formula appendix: one line per fill, not per cell. A column of 10,000 totals is one line (`G6:G10005`, the
    formula as written in G6), so the appendix stays small next to the sheet it describes. A formula in a single cell
    keeps its cached value and type; the values of a fill are the cells of the sheet above."""
    if not rows:
        return ''
    lines = []
    for sheet, first, last, expression, cached, kind in formula_fills(rows):
        values = [sheet, first, expression, cached, kind] if first == last else [sheet, first + ':' + last, expression, '', '']
        lines.append('| ' + ' | '.join(escape(value) for value in values) + ' |')
    return (INTRO + ' A range of cells is one formula filled through them, shown as written in its first cell; their values are in the sheet.'
            '\n\n| Sheet | Cell | Formula | Cached value | XLSX value type |\n| --- | --- | --- | --- | --- |\n' + '\n'.join(lines))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--input', required=True)
    args = parser.parse_args()
    print(formula_context(args.input))
