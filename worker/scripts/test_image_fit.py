"""Tests for image_fit.py: target sizing, the byte budget and refusals of hostile inputs. Needs Pillow only."""
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name('image_fit.py')
spec = importlib.util.spec_from_file_location('image_fit', SCRIPT)
fit_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fit_module)

try:
    from PIL import Image
except ImportError:  # pragma: no cover
    Image = None


def noisy_rgb(width, height):
    """A photo-like frame without numpy: one channel of sensor noise (it does not compress), two smooth ones."""
    rows = os.urandom(width * 61)
    noise = Image.frombytes('L', (width, height), (rows * (height // 61 + 1))[:width * height])
    return Image.merge('RGB', (noise, Image.new('L', (width, height), 120), Image.linear_gradient('L').resize((width, height))))


@unittest.skipIf(Image is None, 'Pillow is required')
class Fit(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def fit(self, image_or_bytes, name='input.png', edge=3072, max_bytes=4 * 1024 * 1024, **save):
        source = self.dir / name
        if isinstance(image_or_bytes, bytes):
            source.write_bytes(image_or_bytes)
        else:
            image_or_bytes.save(source, **save)
        output = self.dir / f'{name}.fit.jpg'
        return fit_module.fit(str(source), str(output), edge, max_bytes), output

    def assertRefused(self, reason, *args, **kwargs):
        ocr = fit_module._ocr_module()
        with self.assertRaises(ocr.InputRefused) as caught:
            self.fit(*args, **kwargs)
        self.assertEqual(caught.exception.payload['reason'], reason)

    def test_large_photo_png_becomes_a_small_jpeg_at_the_edge(self):
        record, output = self.fit(noisy_rgb(6000, 8000), format='PNG', compress_level=1)
        # A 48 MP photo-sized PNG of the size that completed empty before (25-95 MB uploads).
        self.assertGreater((self.dir / 'input.png').stat().st_size, 25 * 1024 * 1024)
        self.assertEqual((record['width'], record['height']), (2304, 3072))
        self.assertEqual((record['sourceWidth'], record['sourceHeight']), (6000, 8000))
        self.assertLessEqual(record['bytes'], 4 * 1024 * 1024)
        data = output.read_bytes()
        self.assertEqual(len(data), record['bytes'])
        self.assertEqual(data[:3], b'\xff\xd8\xff')
        with Image.open(output) as fitted:
            self.assertEqual((fitted.format, fitted.size, fitted.mode), ('JPEG', (2304, 3072), 'RGB'))
            self.assertFalse(fitted.info.get('progressive'))

    def test_byte_budget_lowers_quality_then_edge(self):
        record, _ = self.fit(noisy_rgb(3000, 2000), max_bytes=256 * 1024, format='PNG', compress_level=1)
        self.assertLessEqual(record['bytes'], 256 * 1024)
        self.assertLess(max(record['width'], record['height']), 3000)

    def test_small_image_keeps_its_size(self):
        record, _ = self.fit(Image.new('RGB', (800, 600), 'white'), format='PNG')
        self.assertEqual((record['width'], record['height']), (800, 600))

    def test_exif_rotation_is_applied(self):
        image = Image.new('RGB', (4000, 2000), 'white')
        exif = Image.Exif()
        exif[0x0112] = 6
        record, _ = self.fit(image, name='rotated.jpg', format='JPEG', exif=exif.tobytes())
        self.assertEqual((record['sourceWidth'], record['sourceHeight']), (2000, 4000))
        self.assertEqual((record['width'], record['height']), (1536, 3072))

    def test_transparent_and_palette_frames_flatten_on_white(self):
        record, output = self.fit(Image.new('RGBA', (5000, 5000), (0, 0, 0, 0)), format='PNG')
        with Image.open(output) as fitted:
            self.assertGreater(fitted.getpixel((10, 10))[0], 240)
        self.assertEqual(record['width'], 3072)
        record, _ = self.fit(Image.new('P', (5000, 100)), name='palette.gif', format='GIF')
        self.assertEqual(record['width'], 3072)

    def test_decompression_bomb_is_refused_before_decoding(self):
        self.assertRefused('too-many-pixels', Image.new('1', (30000, 30000)), name='bomb.png', format='PNG')

    def test_progressive_jpeg_over_the_full_size_cap_is_refused(self):
        self.assertRefused('too-many-pixels', Image.new('RGB', (8000, 7000), 'white'), name='prog.jpg', format='JPEG', progressive=True)

    def test_malformed_and_unsupported_inputs_are_refused(self):
        self.assertRefused('unsupported-format', b'\x89PNG\r\n\x1a\n' + b'\0' * 4096, name='broken.png')
        self.assertRefused('unsupported-format', b'%PDF-1.7\n' + b'0' * 4096, name='doc.pdf')
        truncated = io.BytesIO()
        noisy_rgb(2000, 2000).save(truncated, format='PNG', compress_level=1)
        self.assertRefused('decode-failed', truncated.getvalue()[: len(truncated.getvalue()) // 2], name='truncated.png')

    def test_oversized_input_is_refused_by_bytes(self):
        original = fit_module.MAX_INPUT_BYTES
        fit_module.MAX_INPUT_BYTES = 1024
        try:
            self.assertRefused('too-large', Image.new('RGB', (2000, 2000), 'white'), name='big.png', format='PNG', compress_level=0)
        finally:
            fit_module.MAX_INPUT_BYTES = original

    def test_output_never_overwrites_an_existing_file(self):
        source = self.dir / 'a.png'
        Image.new('RGB', (100, 100)).save(source)
        target = self.dir / 'exists.jpg'
        target.write_bytes(b'x')
        with self.assertRaises(FileExistsError):
            fit_module.fit(str(source), str(target), 3072, 4 * 1024 * 1024)

    def test_cli_reports_refusals_as_one_json_line(self):
        source = self.dir / 'bomb.png'
        Image.new('1', (30000, 30000)).save(source)
        result = subprocess.run([sys.executable, '-I', str(SCRIPT), '--input', str(source), '--output', str(self.dir / 'o.jpg')],
                                capture_output=True, text=True, check=False)
        self.assertEqual(result.returncode, 4)
        self.assertEqual(json.loads(result.stderr), {'protocol': 'docslurp-image-fit@1', 'error': 'input-refused', 'reason': 'too-many-pixels'})


if __name__ == '__main__':
    unittest.main()
