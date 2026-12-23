import importlib.util
from pathlib import Path
import tempfile
import unittest
import zipfile
from defusedxml.common import DTDForbidden

spec = importlib.util.spec_from_file_location('formula_context', Path(__file__).with_name('xlsx_formula_context.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class FormulaContextTests(unittest.TestCase):
    def test_streaming_keeps_shared_formula_references_and_row_order(self):
        with tempfile.TemporaryDirectory() as directory:
            filename = Path(directory) / 'book.xlsx'
            with zipfile.ZipFile(filename, 'w') as archive:
                archive.writestr('xl/workbook.xml', '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" r:id="rId1"/></sheets></workbook>')
                archive.writestr('xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="rId1" Target="/xl/worksheets/sheet1.xml"/></Relationships>')
                archive.writestr('xl/worksheets/sheet1.xml', '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row><c r="A1"><f t="shared" si="0">B1*2</f><v>8</v></c></row><row><c r="A2"><f t="shared" si="0"/><v>10</v></c></row></sheetData></worksheet>'.encode('utf-16'))
            context = module.formula_context(filename)
            self.assertIn('| Data | A1 | =B1*2 | 8 | n |', context)
            self.assertIn('| Data | A2 | Shared/array formula reference (not expanded) | 10 | n |', context)
            self.assertLess(context.index('A1'), context.index('A2'))

    def test_rejects_dtd_in_tree_and_streaming_paths(self):
        for encoding in ('utf-8', 'utf-16'):
            for padding in ('', ' ' * 8192):
                for streaming in (False, True):
                    with self.subTest(encoding=encoding, padding=len(padding), streaming=streaming):
                        with tempfile.TemporaryDirectory() as directory:
                            filename = Path(directory) / 'hostile.xlsx'
                            with zipfile.ZipFile(filename, 'w') as archive:
                                archive.writestr('part.xml', (padding + '<!DOCTYPE root [<!ENTITY payload "expanded">]><root>&payload;</root>').encode(encoding))
                            with zipfile.ZipFile(filename) as archive:
                                with self.assertRaises(DTDForbidden):
                                    if streaming:
                                        list(module.formula_cells(archive, 'part.xml'))
                                    else:
                                        module.read_xml(archive, 'part.xml')

    def test_streaming_rejects_oversized_part(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as directory:
            filename = Path(directory) / 'large.xlsx'
            with zipfile.ZipFile(filename, 'w') as archive:
                archive.writestr('part.xml', '<worksheet/>')
            with zipfile.ZipFile(filename) as archive, patch.object(module, 'MAX_XML_BYTES', 8):
                with self.assertRaisesRegex(ValueError, 'limit'):
                    list(module.formula_cells(archive, 'part.xml'))

    def test_preserves_formulas_coordinates_cached_values_and_types(self):
        with tempfile.TemporaryDirectory() as directory:
            filename = Path(directory) / 'book.xlsx'
            with zipfile.ZipFile(filename, 'w') as archive:
                archive.writestr('xl/workbook.xml', '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Revenue" r:id="rId1"/></sheets></workbook>')
                archive.writestr('xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>')
                archive.writestr('xl/worksheets/sheet1.xml', '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row><c r="B4"><f>SUM(B2:B3)</f><v>200</v></c><c r="C4"><f>B4*2</f><v/></c><c r="D4" t="e"><f>1/0</f><v>#DIV/0!</v></c></row></sheetData></worksheet>')
            context = module.formula_context(filename)
            self.assertIn('| Revenue | B4 | =SUM(B2:B3) | 200 | n |', context)
            self.assertIn('| Revenue | C4 | =B4*2 | Not cached | n |', context)
            self.assertIn('| Revenue | D4 | =1/0 | #DIV/0! | e |', context)
            self.assertIn('have not been recalculated', context)

    def test_a_filled_formula_is_one_line_and_distinct_formulas_stay_apart(self):
        rows = [['S', f'{column}{row}', formula, '1', 'n'] for row in range(2, 1002)
                for column, formula in (('C', f'=A{row}*B{row}'), ('D', f'=C{row}/$B$1'), ('E', f'=IF(A{row}>0,"A1",C{row})'))]
        rows += [['S', f'{column}1002', f'=SUM({column}2:{column}1001)', '9', 'n'] for column in 'CDE']
        rows += [['S', 'G5', '=C5*2', '4', 'n'], ['S', 'G6', '=C6*3', '6', 'n'], ['T', 'C2', '=A2*B2', 'Not cached', 'n']]
        context = module.render_formula_rows(rows)
        table = [line for line in context.splitlines() if line.startswith('| ') and not line.startswith('| ---')][1:]
        self.assertEqual(table, [
            '| S | C2:C1001 | =A2*B2 |  |  |',
            '| S | D2:D1001 | =C2/$B$1 |  |  |',
            '| S | E2:E1001 | =IF(A2>0,"A1",C2) |  |  |',
            '| S | C1002:E1002 | =SUM(C2:C1001) |  |  |',
            '| S | G5 | =C5*2 | 4 | n |',
            '| S | G6 | =C6*3 | 6 | n |',
            '| T | C2 | =A2*B2 | Not cached | n |',
        ])
        self.assertLess(len(context), 1000)

    def test_a_fill_runs_one_way_and_needs_adjacent_cells(self):
        rows = [['S', 'B2', '=A2+1', '1', 'n'], ['S', 'C2', '=B2+1', '2', 'n'], ['S', 'B3', '=A3+1', '3', 'n'],
                ['S', 'C3', '=B3+1', '4', 'n'], ['S', 'B5', '=A5+1', '5', 'n'], ['S', 'B6', '=$A$5+1', '6', 'n']]
        table = [line for line in module.render_formula_rows(rows).splitlines() if line.startswith('| S |')]
        self.assertEqual(table, ['| S | B2:C2 | =A2+1 |  |  |', '| S | B3:C3 | =A3+1 |  |  |', '| S | B5 | =A5+1 | 5 | n |', '| S | B6 | =$A$5+1 | 6 | n |'])

    def test_sheet_names_and_whole_lines_never_merge_different_formulas(self):
        rows = [['Summary', f'B{n}', f'=Q{n}!$B$5', str(n), 'n'] for n in range(1, 5)]
        rows += [['Summary', 'C1', "='Q1 x'!B8", '1', 'n'], ['Summary', 'C2', "='Q2 x'!B9", '2', 'n']]
        rows += [['Summary', 'F1', '=SUM(A:A)', '3', 'n'], ['Summary', 'G1', '=SUM(A:A)', '3', 'n'],
                 ['Summary', 'H1', '=SUM(1:1)', '4', 'n'], ['Summary', 'H2', '=SUM(1:1)', '4', 'n']]
        rows += [['Summary', 'D1', '=A1*2', '2', 'n'], ['Summary', 'D2', '=A2*2', '4', 'n']]
        table = [line for line in module.render_formula_rows(rows).splitlines() if line.startswith('| Summary |')]
        self.assertEqual(table, [
            '| Summary | B1 | =Q1!$B$5 | 1 | n |', '| Summary | B2 | =Q2!$B$5 | 2 | n |',
            '| Summary | B3 | =Q3!$B$5 | 3 | n |', '| Summary | B4 | =Q4!$B$5 | 4 | n |',
            "| Summary | C1 | ='Q1 x'!B8 | 1 | n |", "| Summary | C2 | ='Q2 x'!B9 | 2 | n |",
            '| Summary | F1 | =SUM(A:A) | 3 | n |', '| Summary | G1 | =SUM(A:A) | 3 | n |',
            '| Summary | H1 | =SUM(1:1) | 4 | n |', '| Summary | H2 | =SUM(1:1) | 4 | n |',
            '| Summary | D1:D2 | =A1*2 |  |  |',
        ])

    def test_a_formula_past_the_excel_limit_is_listed_alone_and_never_parsed(self):
        long_formula = '=' + 'A1+' * 5000 + '1'
        self.assertIsNone(module.fill_pattern(long_formula, 2, 1))
        rows = [['S', 'B1', long_formula, '1', 'n'], ['S', 'B2', '=' + 'A2+' * 5000 + '1', '1', 'n']]
        self.assertEqual(len(module.formula_fills(rows)), 2)


if __name__ == '__main__':
    unittest.main()
