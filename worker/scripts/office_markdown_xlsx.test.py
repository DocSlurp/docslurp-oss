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
