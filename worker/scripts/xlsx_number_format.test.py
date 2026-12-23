import datetime
from decimal import Decimal, ROUND_HALF_UP
import importlib.util
from pathlib import Path
import random
import unittest

spec = importlib.util.spec_from_file_location('xlsx_number_format', Path(__file__).with_name('xlsx_number_format.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
display = module.display


class NumberFormatTests(unittest.TestCase):
    def check(self, cases):
        for value, code, expected in cases:
            with self.subTest(value=value, code=code):
                self.assertEqual(display(value, code), expected)

    def test_numbers_as_the_sheet_shows_them(self):
        self.check([
            (14947182.54, '$#,##0.00', '$14,947,182.54'), (3371592, '$#,##0.00', '$3,371,592.00'),
            (0.05522772787184882, '0.0%', '5.5%'), (0.9996, '0.0%', '100.0%'), (1234567, '#,##0,"k"', '1,235k'),
            (1234.5, '[$\u20ac-407]#,##0.00', '\u20ac1,234.50'), (1234.5, '#,##0.00 [$\u20ac-407]', '1,234.50 \u20ac'),
            (42, '0 "units"', '42 units'), (12, '00000', '00012'), (0.5, '#.00', '.50'), (1.5, '0.####', '1.5'),
            (3.0, '0.##', '3'), (12345.678, '0.00E+00', '1.23E+04'), (1e16, '#,##0', '10,000,000,000,000,000'),
        ])

    def test_sections_for_negative_and_zero(self):
        accounting = '_($* #,##0.00_);_($* (#,##0.00);_($* "-"??_);_(@_)'
        self.check([
            (-1234, '#,##0;(#,##0)', '(1,234)'), (1234, '#,##0;(#,##0)', '1,234'), (-0.031, '0.0%;(0.0%)', '(3.1%)'),
            (0, '#,##0;-#,##0;"-"', '-'), (1234.5, accounting, '$1,234.50'), (-1234.5, accounting, '$(1,234.50)'),
            (-5, '0', '-5'), (-0.004, '0.00', '-0.00'),
        ])

    def test_rounds_ties_the_way_a_sheet_does(self):
        self.check([(2.675, '0.00', '2.68'), (0.125, '0.00', '0.13'), (1.005, '0.00', '1.01'), (999.995, '#,##0.00', '1,000.00'),
                    (123456789012345.67, '#,##0.00', '123,456,789,012,345.67')])
        rng = random.Random(3)
        for _ in range(20000):
            value = rng.randrange(-10 ** 6, 10 ** 6) / rng.choice([8, 16, 40, 200, 1000])
            for code, places in (('0.00', 2), ('0.0', 1), ('0', 0)):
                exact = Decimal('%.15g' % abs(value)).quantize(Decimal(1).scaleb(-places), rounding=ROUND_HALF_UP)
                self.assertEqual(Decimal(display(value, code).lstrip('-')), exact, (value, code))

    def test_dates_and_times(self):
        moment = datetime.datetime(2025, 3, 9, 14, 5, 7)
        self.check([
            (datetime.datetime(2023, 7, 26), 'dd/mm/yyyy', '26/07/2023'), (moment, 'd-mmm-yy h:mm AM/PM', '9-Mar-25 2:05 PM'),
            (moment, 'yyyy-mm-dd hh:mm:ss', '2025-03-09 14:05:07'), (moment, '[$-409]mmmm d, yyyy', 'March 9, 2025'),
            (datetime.time(9, 30), 'h:mm', '9:30'), (moment, 'dddd', 'Sunday'),
            # "The reader's short date" and "the system's long date" have no fixed pattern: ISO.
            (datetime.datetime(2025, 3, 9), 'mm-dd-yy', '2025-03-09'), (datetime.datetime(2025, 3, 9), '[$-F800]dddd, mmmm dd, yyyy', '2025-03-09'),
            (moment, 'General', '2025-03-09 14:05:07'),
        ])

    def test_general_and_plain_values(self):
        self.check([(0.30000000000000004, 'General', '0.3'), (126136093.36, 'General', '126136093.36'), (5, 'General', '5'),
                    (5.0, 'General', '5'), (True, 'General', 'TRUE'), ('text', '0.00', 'text'), (None, '0.00', '')])

    def test_formats_it_does_not_render_fall_back_to_the_plain_value(self):
        self.check([(0.25, '# ?/?', '0.25'), (5551234, '000-0000', '5551234'), (7, '[>100]0;0.0', '7'), (1234.5, 'x' * 300, '1234.5'),
                    (1e400, '0.00', 'inf'), (float('nan'), '0.00', 'nan'), (1234.5, '', '1234.5'), (1234.5, None, '1234.5'),
                    (1234.5, '[', '1234.5'), (1234.5, '"unterminated', '1234.5'), (1234.5, '0.' + '0' * 200, '1234.5'),
                    (3, 'h:mm', '3'), (datetime.timedelta(hours=30, minutes=5), '[h]:mm', '30:05:00')])

    def test_general_with_colour_spacing_or_literals_shows_the_number(self):
        self.check([(1234.5678, '[Red]General', '1234.5678'), (1234.5678, 'General_)', '1234.5678'),
                    (1234.5678, '[$-409]General', '1234.5678'), (1234.5678, 'General "kg"', '1234.5678'),
                    (1234.5678, '"$"General', '1234.5678'), (-5, '0;General', '-5')])

    def test_zero_shows_only_what_zero_placeholders_force(self):
        accounting = '_(* #,##0.00_);_(* (#,##0.00);_(* "-"??_);_(@_)'
        self.check([(0, accounting, '-'), (0, '_($* #,##0.00_);_($* (#,##0.00);_($* "-"??_);_(@_)', '$-'),
                    (0, '_-* #,##0.00_-;-* #,##0.00_-;_-* "-"??_-;_-@_-', '-'), (0, '#', ''), (0, '#,###', ''), (0.4, '#', ''),
                    (0, '0', '0'), (0, '#,##0', '0'), (0, '0.00', '0.00')])

    def test_commas_before_the_point_scale(self):
        self.check([(1234567.891, '0,.0', '1234.6'), (1234567.891, '0,,.0', '1.2'), (1234567.891, '#,##0,.00', '1,234.57'),
                    (1234567.891, '#,##0.00', '1,234,567.89')])

    def test_engineering_notation_and_dateless_times_fall_back(self):
        self.check([(123456789.125, '##0.0E+0', '123456789.125'), (datetime.time(9, 7), 'm/d/yyyy', '09:07:00'),
                    (datetime.time(9, 7), 'h:mm', '9:07')])

    def test_hostile_codes_never_raise(self):
        rng = random.Random(11)
        alphabet = '0#?.,%E+-;"[]$_*\\@/ ymdhsAMP()e'
        for _ in range(20000):
            code = ''.join(rng.choice(alphabet) for _ in range(rng.randrange(1, 24)))
            for value in (1234.5678, -0.5, 0, 10 ** 30, datetime.datetime(2025, 3, 9, 14, 5, 7)):
                self.assertIsInstance(display(value, code), str)


if __name__ == '__main__':
    unittest.main()
