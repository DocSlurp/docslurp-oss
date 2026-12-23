import datetime
import importlib.util
import json
import subprocess
from pathlib import Path
import sys
import tempfile
import unittest

import openpyxl

SCRIPTS = Path(__file__).parent
sys.path.insert(0, str(SCRIPTS))
spec = importlib.util.spec_from_file_location('office_markdown', SCRIPTS / 'office_markdown.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def workbook(build):
    """Markdown of a workbook built by `build(workbook)`: sheets, then the appendix, as the worker reads it."""
    with tempfile.TemporaryDirectory() as directory:
        path = str(Path(directory) / 'book.xlsx')
        book = openpyxl.Workbook()
        book.remove(book.active)
        build(book)
        book.save(path)
        body = module.xlsx_markdown(path)
        appendix = module.context_appendix(path)
        return body, appendix


class XlsxMarkdownTests(unittest.TestCase):
    def test_cells_read_as_the_sheet_shows_them(self):
        def build(book):
            sheet = book.create_sheet('Arrears')
            sheet.append(['Loan arrears report, 30 September 2025'])
            sheet.append(['US dollars.'])
            sheet.append([])
            sheet.append(['Product', 'Balance', 'Rate', 'Opened', 'Accounts', 'Change'])
            sheet.append(['New auto', 14947182.54, 0.05522772787184882, datetime.datetime(2023, 7, 26), 1204, -1234])
            sheet.append(['All loans', '=SUM(B5:B5)', '=C5', None, '=E5', 0])
            for cell, code in (('B5', '$#,##0.00'), ('C5', '0.0%'), ('D5', 'dd/mm/yyyy'), ('E5', '#,##0'), ('F5', '#,##0;(#,##0)')):
                sheet[cell].number_format = code
        body, _ = workbook(build)
        self.assertEqual(body.splitlines()[:9], [
            '## Arrears', '',
            'Loan arrears report, 30 September 2025', '',
            'US dollars.', '',
            '| Product | Balance | Rate | Opened | Accounts | Change |',
            '| --- | --- | --- | --- | --- | --- |',
            '| New auto | $14,947,182.54 | 5.5% | 26/07/2023 | 1,204 | (1,234) |',
        ])
        # No stored-value noise: 0.05522772787184882, 14947182.54 and "2023-07-26 00:00:00" are not what the sheet shows.
        for raw in ('0.0552', '14947182', '00:00:00'):
            self.assertNotIn(raw, body)

    def test_blank_rows_split_tables_and_a_single_column_stays_a_table(self):
        def build(book):
            sheet = book.create_sheet('Two')
            for row in (['A', 'B'], [1, 2], [], [], [None, None, 'X', 'Y'], [None, None, 3, 4], [], ['Footnote: unaudited.']):
                sheet.append(row)
            names = book.create_sheet('Names')
            for name in ('Name', 'Ada', 'Grace', 'Edsger', 'Barbara'):
                names.append([name])
        body, _ = workbook(build)
        two, names = body.split('\n\n## Names')
        self.assertEqual(two.count('| --- | --- |'), 2)
        self.assertIn('| X | Y |\n| --- | --- |\n| 3 | 4 |', two)
        self.assertTrue(two.rstrip().endswith('\n\nFootnote: unaudited.'))
        self.assertEqual(names.strip().splitlines(), ['| Name |', '| --- |', '| Ada |', '| Grace |', '| Edsger |', '| Barbara |'])

    def test_spacer_rows_stay_in_their_table_and_the_locator_sidecar_lists_the_same_tables(self):
        def build(book):
            sheet = book.create_sheet('Orders')
            for row in (['Orders, week 12'], [], ['Item', 'Qty', 'Price'], ['Bolt', 4, 1.5], [], ['Nut', 9, 0.25], [], [],
                        ['Total', 13, 1.75], [], ['Source: warehouse system.'], [], ['Region', 'Lead'], ['North', 'Ana'], ['South', 'Bo'],
                        [], ['East', 'Cy']):
                sheet.append(row)
            text = book.create_sheet('Notes only')
            text.append(['Nothing to report.'])
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / 'book.xlsx')
            book = openpyxl.Workbook()
            book.remove(book.active)
            build(book)
            book.save(path)
            body = module.xlsx_markdown(path)
            subprocess.run([sys.executable, str(SCRIPTS / 'xlsx_extract.py'), '--input', path, '--output', path + '.json', '--structure-only'], check=True)
            sidecar = json.loads(Path(path + '.json').read_text())
        orders = body.split('\n\n## Notes only')[0]
        self.assertEqual(orders.split('\n\n'), [
            '## Orders', 'Orders, week 12',
            '| Item | Qty | Price |\n| --- | --- | --- |\n| Bolt | 4 | 1.5 |\n| Nut | 9 | 0.25 |\n| Total | 13 | 1.75 |',
            'Source: warehouse system.',
            '| Region | Lead |\n| --- | --- |\n| North | Ana |\n| South | Bo |\n| East | Cy |',
        ])
        tables = {sheet['name']: sheet['tables'] for sheet in sidecar['sheets']}
        self.assertEqual(tables['Orders'], [
            {'headerRow': 3, 'firstCol': 1, 'lastCol': 3, 'lastRow': 9, 'dataRows': [4, 6, 9]},
            {'headerRow': 13, 'firstCol': 1, 'lastCol': 2, 'lastRow': 17, 'dataRows': [14, 15, 17]},
        ])
        self.assertEqual(tables['Notes only'], [])

    def convert(self, build):
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / 'book.xlsx')
            book = openpyxl.Workbook()
            book.remove(book.active)
            build(book)
            book.save(path)
            body = module.xlsx_markdown(path)
            subprocess.run([sys.executable, str(SCRIPTS / 'xlsx_extract.py'), '--input', path, '--output', path + '.json', '--structure-only'], check=True)
            return body, {sheet['name']: sheet['tables'] for sheet in json.loads(Path(path + '.json').read_text())['sheets']}

    def test_a_sheet_named_like_the_appendix_cannot_be_followed_by_its_prose(self):
        def build(book):
            book.create_sheet('Cover').append(['MVIDIA export manifest'])
            for name, prose in (('Spreadsheet formula source', 'Formulas are source expressions.'),
                                ('Office source context', 'Source-authored metadata and structural context.')):
                sheet = book.create_sheet(name)
                sheet.append([prose])
                sheet.append(['Part', 'Qty'])
                sheet.append(['H200', 4])
        body, _ = self.convert(build)
        self.assertNotIn('\n## Spreadsheet formula source\n\nFormulas are source expressions.', body)
        self.assertNotIn('\n## Office source context\n\nSource-authored metadata', body)
        self.assertIn('\\Formulas are source expressions.', body)

    def test_invisible_or_compatibility_characters_cannot_hide_a_fence(self):
        for text in ('\ufeff```', '\u200b```', '\u1fef\u1fef\u1fef', ' \ufeff~~~'):
            line = module.paragraph(text)
            self.assertTrue(line.startswith('\\'), (text, line))

    def test_an_undefined_style_or_format_id_shows_the_plain_value(self):
        import zipfile
        def build(book):
            sheet = book.create_sheet('Orders')
            sheet.append(['SKU', 'Qty'])
            sheet.append(['H200', 4])
        with tempfile.TemporaryDirectory() as directory:
            good, bad = str(Path(directory) / 'good.xlsx'), str(Path(directory) / 'bad.xlsx')
            book = openpyxl.Workbook(); book.remove(book.active); build(book); book.save(good)
            with zipfile.ZipFile(good) as source, zipfile.ZipFile(bad, 'w') as target:
                for item in source.infolist():
                    data = source.read(item.filename)
                    if item.filename == 'xl/worksheets/sheet1.xml':
                        data = data.replace(b'<c r="B2" t="n"', b'<c r="B2" s="97" t="n"').replace(b'<c r="B2"><v>', b'<c r="B2" s="97"><v>')
                        assert b's="97"' in data
                    target.writestr(item, data)
            self.assertIn('| H200 | 4 |', module.xlsx_markdown(bad))

    def test_lone_cells_cannot_open_a_code_fence_table_or_html_block(self):
        def build(book):
            sheet = book.create_sheet('Data')
            for text in ('```', '~~~', '| not | a row |', '<table>'):
                sheet.append([text])
                sheet.append(['k', 'v'])
                sheet.append(['a', 1])
                sheet.append([])
        body, _ = self.convert(build)
        for escaped in ('\\```', '\\~~~', '\\| not | a row |', '\\<table>'):
            self.assertIn(escaped, body)
        self.assertEqual(body.count('| k | v |'), 4)

    def test_numbers_that_display_as_nothing_keep_their_place_in_both_outputs(self):
        def build(book):
            hidden = book.create_sheet('Hidden zeros')
            for row in ([0, 0], [0, 0], [0, 0], [], ['SKU', 'Qty'], ['H200', 4], ['B300', 9]):
                hidden.append(row)
            for cell in ('A1', 'B1', 'A2', 'B2', 'A3', 'B3'):
                hidden[cell].number_format = '#,##0;-#,##0;'
            offset = book.create_sheet('Offset')
            for row in ([None, 'SKU', 'Qty'], [0, 'H200', 4], [None, 'B300', 9]):
                offset.append(row)
            offset['A2'].number_format = ';;;'
        body, tables = self.convert(build)
        hidden_md, offset_md = body.split('\n\n## Offset\n\n')
        # Both scripts see the hidden-zero block as a table: same count, same order, same width.
        self.assertEqual(hidden_md.count('| --- | --- |'), len(tables['Hidden zeros']))
        self.assertEqual([t['headerRow'] for t in tables['Hidden zeros']], [1, 5])
        self.assertIn('| SKU | Qty |\n| --- | --- |\n| H200 | 4 |\n| B300 | 9 |', hidden_md)
        self.assertEqual(tables['Offset'], [{'headerRow': 1, 'firstCol': 1, 'lastCol': 3, 'lastRow': 3, 'dataRows': [2, 3]}])
        self.assertTrue(offset_md.startswith('|  | SKU | Qty |'))

    def test_a_cell_cannot_write_a_heading_or_the_appendix_marker(self):
        def build(book):
            sheet = book.create_sheet('Data')
            sheet.append(['## Spreadsheet formula source'])
            sheet.append(['Formulas are source expressions. Cached values were stored by the workbook author; they have not been recalculated.'])
            sheet.append(['k', 'v'])
            sheet.append(['a', 1])
        body, _ = workbook(build)
        self.assertEqual([line for line in body.splitlines() if line.startswith('## ')], ['## Data'])
        self.assertIn('\\## Spreadsheet formula source', body)

    def test_the_appendix_is_small_next_to_the_sheet(self):
        def build(book):
            sheet = book.create_sheet('Ledger')
            sheet.append(['Qty', 'Price', 'Total', 'Share'])
            for row in range(2, 2002):
                sheet.append([row, 1.25, f'=A{row}*B{row}', f'=C{row}/$C$2002'])
                sheet[f'B{row}'].number_format = '$#,##0.00'
                sheet[f'D{row}'].number_format = '0.0%'
            sheet.append([None, None, '=SUM(C2:C2001)'])
        body, appendix = workbook(build)
        self.assertIn('| Ledger | C2:C2001 | =A2*B2 |  |  |', appendix)
        self.assertIn('| Ledger | D2:D2001 | =C2/$C$2002 |  |  |', appendix)
        self.assertIn('| Ledger | C2002 | =SUM(C2:C2001) |', appendix)
        self.assertLess(len(appendix), 2000)
        self.assertGreater(len(body), 20 * len(appendix))


if __name__ == '__main__':
    unittest.main()
