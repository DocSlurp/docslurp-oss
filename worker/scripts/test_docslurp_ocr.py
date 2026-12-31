"""Tests for docslurp_ocr.py (offline PP-OCR CLI).

Run with the OCR venv (worker/requirements-ocr.lock.txt) and the pinned models:

    DOCSLURP_OCR_TEST_MODELS=/path/to/models python -m unittest worker/scripts/test_docslurp_ocr.py

The models directory must hold the files listed in worker/ocr-models.json; the
tests never download anything. Tests that need a missing dependency (models,
fonts, pdftoppm, the OCR runtime) are skipped with the reason.
"""
import contextlib
import importlib.util
import io
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import unittest
import zlib
from hashlib import sha256
from pathlib import Path
from unittest.mock import patch

SCRIPTS = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(SCRIPTS, 'docslurp_ocr.py')
MANIFEST = os.path.join(os.path.dirname(SCRIPTS), 'ocr-models.json')
MODELS = os.environ.get('DOCSLURP_OCR_TEST_MODELS', '')
PYTHON = os.environ.get('DOCSLURP_OCR_PYTHON', sys.executable)
PDFTOPPM = shutil.which('pdftoppm')

try:
    from PIL import Image, ImageDraw, ImageFont
except ImportError:  # pragma: no cover
    Image = None

try:
    import rapidocr  # noqa: F401
    import onnxruntime  # noqa: F401
    HAVE_RUNTIME = True
except ImportError:
    HAVE_RUNTIME = False


@unittest.skipUnless(Image, 'requires Pillow')
class ReaderPngTest(unittest.TestCase):
    def test_fit_preserves_source_and_keeps_a_fallback_at_the_floor(self):
        spec = importlib.util.spec_from_file_location('ocr', SCRIPT)
        cli = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cli)
        import random
        rgb = Image.frombytes('RGB', (1600, 800), random.Random(1).randbytes(1600 * 800 * 3))
        with tempfile.TemporaryDirectory() as directory:
            size = cli.write_png(rgb, directory, 'reader.png', 1500, 3 * 1024 * 1024)
            self.assertEqual(rgb.size, (1600, 800))
            self.assertLess(size[0], 1500)
            self.assertGreaterEqual(size[0], 1200)
            self.assertLessEqual(os.stat(Path(directory, 'reader.png')).st_size, 3 * 1024 * 1024)
            with Image.open(Path(directory, 'reader.png')) as png:
                self.assertEqual(png.size, size)
                png.verify()
            self.assertEqual(cli.write_png(rgb, directory, 'fallback.png', 1500, 65536), (1200, 600))
            self.assertEqual(cli.write_png(rgb, directory, 'edge.png', 1024, 3 * 1024 * 1024), (1024, 512))


def read_json(path):
    with open(path) as handle:
        return json.load(handle)


def write_json(path, value):
    with open(path, 'w') as handle:
        json.dump(value, handle)


def _font(*candidates):
    for path in candidates:
        if os.path.isfile(path):
            return path
    try:
        out = subprocess.run(['fc-list', '--format', '%{file}\n'], capture_output=True, text=True, timeout=20).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    names = [os.path.basename(p) for p in candidates]
    for line in out.splitlines():
        if os.path.basename(line) in names:
            return line
    return None


LATIN_FONT = _font('/usr/share/fonts/noto/NotoSans-Regular.ttf', '/usr/share/fonts/TTF/DejaVuSans.ttf',
                   '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf')
CJK_FONT = _font('/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc',
                 '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc')


def models_ready():
    if not MODELS or not os.path.isdir(MODELS):
        return False
    manifest = read_json(MANIFEST)
    return all(os.path.isfile(os.path.join(MODELS, m['file'])) for m in manifest['models'])


needs_models = unittest.skipUnless(models_ready() and HAVE_RUNTIME and Image is not None,
                                   'set DOCSLURP_OCR_TEST_MODELS to the pinned models dir and use the OCR venv')
needs_latin_font = unittest.skipUnless(LATIN_FONT, 'no Latin TrueType font found (fc-list)')


def text_image(lines, size=(1400, 400), font=None, font_size=56):
    image = Image.new('RGB', size, 'white')
    draw = ImageDraw.Draw(image)
    face = ImageFont.truetype(font or LATIN_FONT, font_size)
    y = 40
    for line in lines:
        draw.text((40, y), line, font=face, fill='black')
        y += int(font_size * 1.6)
    return image


def png_chunk(kind, data):
    return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data) & 0xFFFFFFFF)


def png_bomb(width, height):
    """A PNG header declaring width x height 1-bit pixels with a tiny IDAT.
    Never allocates the image."""
    ihdr = struct.pack('>IIBBBBB', width, height, 1, 0, 0, 0, 0)
    idat = zlib.compress(b'\x00' * 1024, 9)
    return b'\x89PNG\r\n\x1a\n' + png_chunk(b'IHDR', ihdr) + png_chunk(b'IDAT', idat) + png_chunk(b'IEND', b'')


def jpeg_with_dimensions(width, height):
    """A valid small JPEG whose SOF0 header is patched to claim width x height."""
    buffer = io.BytesIO()
    Image.new('RGB', (16, 16), 'white').save(buffer, format='JPEG')
    data = bytearray(buffer.getvalue())
    sof = data.index(b'\xff\xc0')
    struct.pack_into('>HH', data, sof + 5, height, width)
    return bytes(data)


def tiff_ifd_loop(path):
    """Writes a 2-frame TIFF whose last IFD points back at the first."""
    frames = [Image.new('L', (8, 8), 255) for _ in range(2)]
    frames[0].save(path, format='TIFF', save_all=True, append_images=frames[1:])
    with open(path, 'rb') as handle:
        data = bytearray(handle.read())
    assert data[:2] == b'II'
    first = offset = struct.unpack_from('<I', data, 4)[0]
    while True:
        count = struct.unpack_from('<H', data, offset)[0]
        next_pos = offset + 2 + 12 * count
        following = struct.unpack_from('<I', data, next_pos)[0]
        if following == 0:
            struct.pack_into('<I', data, next_pos, first)
            break
        offset = following
    with open(path, 'wb') as handle:
        handle.write(bytes(data))


def many_page_pdf(path, count, text_page, image):
    """A PDF of `count` empty pages whose page `text_page` draws `image` (JPEG). Small at any page count."""
    buffer = io.BytesIO()
    image.convert('RGB').save(buffer, format='JPEG', quality=90)
    jpeg = buffer.getvalue()
    width, height = image.size
    objects = {}
    kids = ' '.join(f'{5 + n} 0 R' for n in range(count))
    objects[1] = b'<< /Type /Catalog /Pages 2 0 R >>'
    objects[2] = f'<< /Type /Pages /Kids [{kids}] /Count {count} >>'.encode()
    objects[3] = (f'<< /Type /XObject /Subtype /Image /Width {width} /Height {height} /ColorSpace /DeviceRGB '
                  f'/BitsPerComponent 8 /Filter /DCTDecode /Length {len(jpeg)} >>\nstream\n').encode() + jpeg + b'\nendstream'
    draw = f'q {width} 0 0 {height} 0 0 cm /Im0 Do Q'.encode()
    objects[4] = f'<< /Length {len(draw)} >>\nstream\n'.encode() + draw + b'\nendstream'
    empty_contents = 5 + count
    objects[empty_contents] = b'<< /Length 0 >>\nstream\n\nendstream'
    for n in range(count):
        contents = 4 if n + 1 == text_page else empty_contents
        objects[5 + n] = (f'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {width} {height}] '
                          f'/Resources << /XObject << /Im0 3 0 R >> >> /Contents {contents} 0 R >>').encode()
    out = bytearray(b'%PDF-1.4\n')
    offsets = {}
    for number in sorted(objects):
        offsets[number] = len(out)
        out += f'{number} 0 obj\n'.encode() + objects[number] + b'\nendobj\n'
    xref = len(out)
    size = max(objects) + 1
    out += f'xref\n0 {size}\n0000000000 65535 f \n'.encode()
    for number in range(1, size):
        out += f'{offsets[number]:010d} 00000 n \n'.encode()
    out += f'trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n'.encode()
    with open(path, 'wb') as handle:
        handle.write(bytes(out))


class OcrCliCase(unittest.TestCase):
    def setUp(self):
        self.work = tempfile.mkdtemp(prefix='docslurp-ocr-test-')

    def tearDown(self):
        shutil.rmtree(self.work, ignore_errors=True)

    def path(self, name):
        return os.path.join(self.work, name)

    def run_cli(self, input_path, *extra, kind='image', models=None, manifest=None, recognisers='multi', timeout=180):
        output = self.path('result.json')
        if os.path.exists(output):
            os.unlink(output)
        command = [PYTHON, '-I', SCRIPT, '--input', input_path, '--kind', kind, '--output', output,
                   '--models', models or MODELS, '--manifest', manifest or MANIFEST,
                   '--recognisers', recognisers, *extra]
        started = time.monotonic()
        proc = subprocess.run(command, capture_output=True, text=True, timeout=timeout)
        elapsed = time.monotonic() - started
        result = read_json(output) if proc.returncode == 0 else None
        if proc.returncode != 0:
            self.assertFalse(os.path.exists(output), 'refusals must not write --output')
        return proc, result, elapsed

    def assert_refused(self, proc, code, error, reason=None):
        self.assertEqual(proc.returncode, code, proc.stderr)
        last = proc.stderr.strip().splitlines()[-1]
        payload = json.loads(last)
        self.assertEqual(payload['error'], error)
        if reason is not None:
            self.assertEqual(payload['reason'], reason)
        return payload

    def model_copy(self):
        """A models dir of hard links (copies across filesystems) the test may mutate."""
        target = self.path('models')
        os.mkdir(target)
        for name in os.listdir(MODELS):
            try:
                os.link(os.path.join(MODELS, name), os.path.join(target, name))
            except OSError:
                shutil.copy2(os.path.join(MODELS, name), os.path.join(target, name))
        return target

    def save(self, image, name, **kwargs):
        path = self.path(name)
        image.save(path, **kwargs)
        return path

    def write(self, name, data):
        path = self.path(name)
        with open(path, 'wb') as handle:
            handle.write(data)
        return path

    def run_snippet(self, code):
        prelude = f'import sys; sys.path.insert(0, {SCRIPTS!r}); import docslurp_ocr as o\n'
        return subprocess.run([PYTHON, '-I', '-c', prelude + code], capture_output=True, text=True, timeout=180)


@needs_models
@needs_latin_font
class HappyPathTest(OcrCliCase):
    def test_english(self):
        path = self.save(text_image(['Invoice number 48213', 'Total due: 1,250.00 EUR']), 'en.png')
        proc, result, _ = self.run_cli(path)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(result['protocol'], 'docslurp-ocr@1')
        frame = result['frames'][0]
        self.assertIn('Invoice number 48213', frame['text'])
        self.assertIn('1,250.00', frame['text'])
        self.assertEqual(frame['recogniser'], 'multi')
        self.assertGreater(frame['meanConfidence'], 0.9)
        self.assertEqual(frame['chars'], len(frame['text']))
        self.assertEqual([m['id'] for m in result['models']], ['pp-ocrv6-det-small', 'pp-ocrv6-rec-small'])
        self.assertIsNone(frame['image'])
        self.assertGreater(result['peakRssKb'], 0)
        # Lines are top-to-bottom.
        self.assertLess(frame['lines'][0]['box'][1], frame['lines'][1]['box'][1])

    @unittest.skipUnless(CJK_FONT, 'no CJK font found (fc-list)')
    def test_chinese(self):
        path = self.save(text_image(['文档识别测试', '合同金额'], font=CJK_FONT), 'zh.png')
        proc, result, _ = self.run_cli(path)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        text = result['frames'][0]['text']
        self.assertIn('文档识别测试', text)
        self.assertIn('合同金额', text)

    @unittest.skipUnless(CJK_FONT, 'no CJK font found (fc-list)')
    def test_retry_with_second_recogniser(self):
        path = self.save(text_image(['한국어 문서 인식'], font=CJK_FONT), 'ko.png')
        proc, result, _ = self.run_cli(path, '--retry-below', '1.0', recognisers='multi,korean')
        self.assertEqual(proc.returncode, 0, proc.stderr)
        frame = result['frames'][0]
        self.assertEqual([a['recogniser'] for a in frame['attempts']], ['multi', 'korean'])
        self.assertEqual(frame['recogniser'], 'korean')
        self.assertIn('한국어', frame['text'])
        self.assertIn('pp-ocrv5-rec-korean-mobile', [m['id'] for m in result['models']])

    def test_multi_frame_tiff(self):
        pages = [text_image([f'Page number {n}']) for n in (1, 2, 3)]
        path = self.path('pages.tif')
        pages[0].save(path, format='TIFF', save_all=True, append_images=pages[1:])
        proc, result, _ = self.run_cli(path)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual([f['frame'] for f in result['frames']], [1, 2, 3])
        self.assertFalse(result['truncatedFrames'])
        for n, frame in zip((1, 2, 3), result['frames']):
            self.assertIn(f'Page number {n}', frame['text'])
        # --pages selects 1-based frames.
        proc, result, _ = self.run_cli(path, '--pages', '2')
        self.assertEqual([f['frame'] for f in result['frames']], [2])
        self.assertIn('Page number 2', result['frames'][0]['text'])

    @unittest.skipUnless(PDFTOPPM, 'pdftoppm not installed')
    def test_pdf(self):
        pages = [text_image([f'Quarterly report page {n}'], size=(1240, 1754)) for n in (1, 2)]
        path = self.path('doc.pdf')
        pages[0].save(path, format='PDF', save_all=True, append_images=pages[1:], resolution=150)
        proc, result, _ = self.run_cli(path, '--pdftoppm', PDFTOPPM, '--pages', '2', kind='pdf')
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual([f['frame'] for f in result['frames']], [2])
        frame = result['frames'][0]
        self.assertIn('Quarterly report page 2', frame['text'])
        self.assertLessEqual(max(frame['width'], frame['height']), 2000)

    @unittest.skipUnless(PDFTOPPM, 'pdftoppm not installed')
    def test_pdf_page_beyond_frame_walk_bound(self):
        # PDF pages are rendered by number, so a page past the image frame-walk bound (2048) is still read.
        path = self.path('long.pdf')
        many_page_pdf(path, 2050, 2049, text_image(['Appendix page far out'], size=(1240, 400)))
        proc, result, _ = self.run_cli(path, '--pdftoppm', PDFTOPPM, '--pages', '2049,2050', kind='pdf')
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual([f['frame'] for f in result['frames']], [2049, 2050])
        self.assertFalse(result['truncatedFrames'])
        self.assertIn('Appendix page far out', result['frames'][0]['text'])
        self.assertEqual(result['frames'][1]['text'], '')

    def test_cyrillic_read_as_punctuation_retries_script_recogniser(self):
        # The general recogniser reads Cyrillic as confident punctuation; the auto plan must still reach eslav.
        lines = ['Договор поставки оборудования', 'Сумма к оплате указана ниже', 'Подпись и печать сторон']
        path = self.save(text_image(lines, size=(1400, 360)), 'ru.png')
        proc, result, _ = self.run_cli(path, recognisers='multi,eslav,korean')
        self.assertEqual(proc.returncode, 0, proc.stderr)
        frame = result['frames'][0]
        self.assertEqual(frame['recogniser'], 'eslav', frame['attempts'])
        self.assertIn('eslav', [a['recogniser'] for a in frame['attempts']])
        self.assertIn('Договор', frame['text'])
        letters = sum(c.isalpha() for c in frame['text'])
        self.assertGreater(letters, len(frame['text'].replace(' ', '').replace('\n', '')) / 2)

    def test_latin_page_stops_at_first_recogniser(self):
        path = self.save(text_image(['Plain English invoice text']), 'en-auto.png')
        proc, result, _ = self.run_cli(path, recognisers='multi,eslav,korean')
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual([a['recogniser'] for a in result['frames'][0]['attempts']], ['multi'])

    def test_escalation_images(self):
        path = self.save(text_image(['Escalate this page']), 'esc.png')
        images = self.path('images')
        os.mkdir(images)
        proc, result, _ = self.run_cli(path, '--image-dir', images, '--escalate-recognisers', 'multi')
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(result['frames'][0]['image'], 'frame-0001.png')
        with Image.open(os.path.join(images, 'frame-0001.png')) as written:
            self.assertEqual(written.size, (result['frames'][0]['width'], result['frames'][0]['height']))
        # A non-empty image dir is refused.
        proc, _, _ = self.run_cli(path, '--image-dir', images)
        self.assert_refused(proc, 2, 'usage', 'image-dir-not-empty')

    def test_render_only_matches_a_full_read_without_recognising(self):
        image = text_image(['Render this page'], size=(2600, 1300), font_size=90)
        exif = image.getexif()
        exif[274] = 6  # rotated, so the render must apply the same normalisation
        path = self.save(image, 'render.jpg', exif=exif, quality=95)
        frames = {}
        for mode, extra in (('read', ['--escalate-recognisers', 'multi']), ('render', ['--escalate-below', '1', '--render-only'])):
            images = self.path(mode)
            os.mkdir(images)
            proc, result, _ = self.run_cli(path, '--image-dir', images, '--table-rulings', '--rendition-max-edge', '512', *extra)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            frame = result['frames'][0]
            with Image.open(os.path.join(images, frame['image'])) as written:
                pixels = sha256(written.tobytes()).hexdigest()
            with open(os.path.join(images, frame['rendition']), 'rb') as handle:
                rendition = sha256(handle.read()).hexdigest()
            frames[mode] = (result, frame, pixels, rendition)
        (_, read, *read_bytes), (result, render, *render_bytes) = frames['read'], frames['render']
        self.assertIn('Render this page', read['text'])
        self.assertEqual((render['recogniser'], render['attempts'], render['text'], render['lines'], render['meanConfidence']), (None, [], '', [], None))
        self.assertEqual([m['id'] for m in result['models']], ['pp-ocrv6-det-small'])
        self.assertEqual(read_bytes, render_bytes)
        for key in ('width', 'height', 'sourceWidth', 'sourceHeight', 'rulings'):
            self.assertEqual(read[key], render[key], key)

    def test_render_only_reports_more_frames_without_rendering_them(self):
        pages = [Image.new('RGB', (400, 300), 'white') for _ in range(3)]
        for index, page in enumerate(pages):
            ImageDraw.Draw(page).rectangle((20, 20, 100 + index * 20, 90), fill='black')
        path = self.path('pages.tif')
        pages[0].save(path, save_all=True, append_images=pages[1:])
        images = self.path('images')
        os.mkdir(images)
        proc, result, _ = self.run_cli(path, '--image-dir', images, '--max-frames', '1', '--render-only')
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(result['truncatedFrames'])
        self.assertEqual(os.listdir(images), ['frame-0001.png'])

    def test_render_only_refuses_pdfs_and_a_missing_image_dir(self):
        path = self.save(text_image(['Render this page']), 'render.png')
        proc, _, _ = self.run_cli(path, '--render-only')
        self.assert_refused(proc, 2, 'usage', 'render-only-needs-image-dir')
        images = self.path('images')
        os.mkdir(images)
        proc, _, _ = self.run_cli(path, '--render-only', '--image-dir', images, '--pages', '1', '--pdftoppm', '/bin/true', kind='pdf')
        self.assert_refused(proc, 2, 'usage', 'render-only-needs-image-dir')

    def test_blank_page(self):
        path = self.save(Image.new('RGB', (800, 600), 'white'), 'blank.png')
        images = self.path('images')
        os.mkdir(images)
        proc, result, _ = self.run_cli(path, '--image-dir', images)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        frame = result['frames'][0]
        self.assertEqual(frame['text'], '')
        self.assertIsNone(frame['meanConfidence'])
        self.assertIsNone(frame['image'])  # blank pages are not escalated
        # Nothing was recognised, so only the detector is named: a valid "no text" read (one model).
        self.assertEqual([m['id'] for m in result['models']], ['pp-ocrv6-det-small'])
        self.assertFalse(result['truncatedFrames'])

    def test_long_edge_capped(self):
        image = text_image(['Large scan with text'], size=(5000, 3000), font_size=160)
        path = self.save(image, 'large.png')
        proc, result, _ = self.run_cli(path)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        frame = result['frames'][0]
        self.assertEqual((frame['sourceWidth'], frame['sourceHeight']), (5000, 3000))
        self.assertLessEqual(frame['width'], 2000)
        self.assertLessEqual(frame['height'], 2000)
        self.assertIn('Large scan with text', frame['text'])

    def test_self_test(self):
        proc = subprocess.run([PYTHON, '-I', SCRIPT, '--self-test', '--models', MODELS, '--manifest', MANIFEST],
                              capture_output=True, text=True, timeout=120)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertTrue(payload['ok'])
        self.assertEqual(len(payload['models']), 8)


@needs_models
class EngineConfigTest(OcrCliCase):
    def test_cls_off_and_never_loaded(self):
        code = f'''
import json
args = o.parse_args(['--models', {MODELS!r}, '--manifest', {MANIFEST!r}])
manifest = o.load_manifest(args.manifest)
det, recs = o.verify_job_models(args, manifest, ['multi'])
rt = o.import_ocr_runtime(1)
engines = o.OcrEngines(rt, det, recs, 1, 2000)
engine = engines.engine('multi')
import numpy as np
engines.detect(np.full((200, 400, 3), 255, dtype=np.uint8), 'multi')
cfg = engine.cfg
print(json.dumps({{
  'use_cls': bool(cfg.Global.use_cls), 'engine_use_cls': bool(engine.use_cls),
  'text_cls': engine.text_cls is not None,
  'intra': cfg.EngineConfig.onnxruntime.intra_op_num_threads,
  'inter': cfg.EngineConfig.onnxruntime.inter_op_num_threads,
  'rec_path': str(cfg.Rec.model_path), 'det_path': str(cfg.Det.model_path),
}}))
'''
        proc = self.run_snippet(code)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        state = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertFalse(state['use_cls'])
        self.assertFalse(state['engine_use_cls'])
        self.assertFalse(state['text_cls'])
        self.assertEqual((state['intra'], state['inter']), (1, 1))
        self.assertTrue(state['rec_path'].startswith('/proc/self/fd/') or state['rec_path'].endswith('.onnx'))


@needs_models
class NoNetworkTest(OcrCliCase):
    def test_missing_model_is_refused_not_downloaded(self):
        models = self.model_copy()
        os.unlink(os.path.join(models, 'PP-OCRv6_rec_small.onnx'))
        path = self.write('in.png', png_bomb(10, 10))
        proc, _, _ = self.run_cli(path, models=models)
        payload = self.assert_refused(proc, 3, 'model-refused', 'missing')
        self.assertEqual(payload['model'], 'pp-ocrv6-rec-small')
        self.assertEqual(len(proc.stderr.strip().splitlines()), 1)
        for marker in ('socket', 'download', 'http', 'Traceback'):
            self.assertNotIn(marker, proc.stderr)

    def test_download_entry_points_raise(self):
        code = '''
import socket
rt = o.import_ocr_runtime(1)
from rapidocr.utils.download_file import DownloadFile, DownloadFileInput
import logging
outcomes = []
try:
    DownloadFile.run(DownloadFileInput(file_url='https://example.com/x.onnx', save_path='/nonexistent/x', logger=logging.getLogger()))
    outcomes.append('downloaded')
except o.ModelRefused as error:
    outcomes.append(error.payload['reason'])
for attempt in (lambda: socket.socket(), lambda: socket.create_connection(('example.com', 443)),
                lambda: socket.getaddrinfo('example.com', 443)):
    try:
        attempt()
        outcomes.append('connected')
    except OSError:
        outcomes.append('blocked')
import requests
try:
    requests.get('https://example.com')
    outcomes.append('fetched')
except o.ModelRefused:
    outcomes.append('refused')
print(','.join(outcomes))
'''
        proc = self.run_snippet(code)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout.strip(), 'download-attempted,blocked,blocked,blocked,refused')


@needs_models
class ModelIntegrityTest(OcrCliCase):
    def setUp(self):
        super().setUp()
        self.input = self.write('in.png', png_bomb(10, 10))

    def test_flipped_byte(self):
        models = self.model_copy()
        target = os.path.join(models, 'PP-OCRv6_det_small.onnx')
        with open(target, 'rb') as handle:
            data = bytearray(handle.read())
        data[len(data) // 2] ^= 0x01
        os.unlink(target)  # break the hard link before writing
        with open(target, 'wb') as handle:
            handle.write(bytes(data))
        proc, _, _ = self.run_cli(self.input, models=models)
        payload = self.assert_refused(proc, 3, 'model-refused', 'sha256-mismatch')
        self.assertEqual(payload['model'], 'pp-ocrv6-det-small')

    def test_symlinked_model(self):
        models = self.model_copy()
        target = os.path.join(models, 'PP-OCRv6_rec_small.onnx')
        os.unlink(target)
        os.symlink(os.path.join(MODELS, 'PP-OCRv6_rec_small.onnx'), target)
        proc, _, _ = self.run_cli(self.input, models=models)
        self.assert_refused(proc, 3, 'model-refused', 'not-regular-file')

    def test_manifest_size_mismatch(self):
        manifest = read_json(MANIFEST)
        manifest['models'][1]['bytes'] += 1
        path = self.path('manifest.json')
        write_json(path, manifest)
        proc, _, _ = self.run_cli(self.input, manifest=path)
        self.assert_refused(proc, 3, 'model-refused', 'size-mismatch')

    def test_manifest_path_traversal(self):
        manifest = read_json(MANIFEST)
        manifest['models'][0]['file'] = '../PP-OCRv6_det_small.onnx'
        path = self.path('manifest.json')
        write_json(path, manifest)
        proc, _, _ = self.run_cli(self.input, manifest=path)
        self.assert_refused(proc, 3, 'model-refused', 'manifest-invalid')

    def test_self_test_refuses(self):
        models = self.model_copy()
        os.unlink(os.path.join(models, 'th_PP-OCRv5_rec_mobile.onnx'))
        proc = subprocess.run([PYTHON, '-I', SCRIPT, '--self-test', '--models', models, '--manifest', MANIFEST],
                              capture_output=True, text=True, timeout=120)
        self.assert_refused(proc, 3, 'model-refused', 'missing')


@needs_models
class MaliciousInputTest(OcrCliCase):
    def test_png_decompression_bomb_over_side_limit(self):
        path = self.write('bomb.png', png_bomb(60000, 60000))
        proc, _, elapsed = self.run_cli(path)
        # Pillow's bomb check at open() fires before our side-length check.
        payload = self.assert_refused(proc, 4, 'input-refused')
        self.assertIn(payload['reason'], ('too-many-pixels', 'dimensions-out-of-range'))
        self.assertLess(elapsed, 15)

    def test_png_decompression_bomb_over_pixel_limit(self):
        # Past 2x Pillow's MAX_IMAGE_PIXELS (the JPEG cap), then past the full-size decode cap (64 MP) though under it.
        for size in ((21000, 20000), (9000, 8000)):
            path = self.write('bomb.png', png_bomb(*size))
            proc, _, _ = self.run_cli(path)
            self.assert_refused(proc, 4, 'input-refused', 'too-many-pixels')

    def test_large_jpeg_page_photo_is_read_at_reduced_scale(self):
        # Page photos of 88-145 MP are common: JPEG decodes at 1/2..1/8 size, so such a photo is read, not refused.
        image = Image.new('RGB', (11000, 8000), 'white')
        ImageDraw.Draw(image).text((400, 400), 'Large page photo 2026', fill='black')
        buffer = io.BytesIO()
        image.save(buffer, format='JPEG', quality=70)
        proc, payload, _ = self.run_cli(self.write('large.jpg', buffer.getvalue()))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(len(payload['frames']), 1)
        # Past the JPEG cap it is still refused.
        proc, _, _ = self.run_cli(self.write('larger.jpg', jpeg_with_dimensions(15000, 15000)))
        self.assert_refused(proc, 4, 'input-refused', 'too-many-pixels')

    def test_jpeg_marker_scan_is_fast_on_crafted_fill(self):
        # A scan padded with megabytes of 0xFF bytes and stuffed FF 00 pairs must not cost a Python step per byte.
        spec = importlib.util.spec_from_file_location('docslurp_ocr_under_test', SCRIPT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        data = bytearray(jpeg_with_dimensions(64, 64))
        del data[-2:]
        data += b'\xff' * (10 << 20) + b'\xff\x00' * (5 << 20) + b'\xff\xd9'
        started = time.monotonic()
        module.jpeg_is_single_scan_sequential(io.BytesIO(bytes(data)))
        self.assertLess(time.monotonic() - started, 2.0)

    def test_progressive_jpeg_keeps_the_full_size_cap(self):
        # A progressive (or multi-scan) JPEG buffers every full-resolution coefficient whatever the draft scale: a 3 MB
        # progressive CMYK file declaring 200 MP peaked at 1.6 GB before the models loaded. Over 64 MP it is refused.
        buffer = io.BytesIO()
        Image.new('CMYK', (9000, 8000), (0, 0, 0, 0)).save(buffer, format='JPEG', progressive=True, subsampling=0, quality=50)
        proc, _, elapsed = self.run_cli(self.write('progressive.jpg', buffer.getvalue()))
        self.assert_refused(proc, 4, 'input-refused', 'too-many-pixels')
        self.assertLess(elapsed, 15)

    def test_jpeg_huge_declared_dimensions(self):
        path = self.write('huge.jpg', jpeg_with_dimensions(29000, 29000))
        proc, _, elapsed = self.run_cli(path)
        self.assert_refused(proc, 4, 'input-refused', 'too-many-pixels')
        self.assertLess(elapsed, 15)
        path = self.write('wide.jpg', jpeg_with_dimensions(65000, 16))
        proc, _, _ = self.run_cli(path)
        self.assert_refused(proc, 4, 'input-refused', 'dimensions-out-of-range')

    def test_tiff_frame_bomb_is_bounded(self):
        frames = [Image.new('L', (8, 8), 255) for _ in range(3000)]
        path = self.path('many.tif')
        frames[0].save(path, format='TIFF', save_all=True, append_images=frames[1:])
        proc, result, elapsed = self.run_cli(path, '--max-frames', '64')
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(len(result['frames']), 64)
        self.assertTrue(result['truncatedFrames'])
        self.assertLess(elapsed, 30)
        self.assertLess(result['peakRssKb'], 1_500_000)

    def test_tiff_ifd_loop(self):
        path = self.path('loop.tif')
        tiff_ifd_loop(path)
        proc, result, elapsed = self.run_cli(path)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(len(result['frames']), 2)
        self.assertFalse(result['truncatedFrames'])
        self.assertLess(elapsed, 30)

    def test_truncated_png(self):
        buffer = io.BytesIO()
        Image.effect_noise((800, 800), 64).convert('RGB').save(buffer, format='PNG')
        path = self.write('trunc.png', buffer.getvalue()[: len(buffer.getvalue()) // 2])
        proc, _, _ = self.run_cli(path)
        self.assert_refused(proc, 4, 'input-refused', 'decode-failed')

    def test_truncated_jpeg(self):
        buffer = io.BytesIO()
        Image.effect_noise((800, 800), 64).convert('RGB').save(buffer, format='JPEG')
        path = self.write('trunc.jpg', buffer.getvalue()[: len(buffer.getvalue()) // 2])
        proc, _, _ = self.run_cli(path)
        self.assert_refused(proc, 4, 'input-refused', 'decode-failed')

    def test_pdf_bytes_as_image(self):
        path = self.write('doc.pdf', b'%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n')
        proc, _, _ = self.run_cli(path)
        self.assert_refused(proc, 4, 'input-refused', 'unsupported-format')

    def test_eps(self):
        eps = b'%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 100 100\nshowpage\n%%EOF\n'
        path = self.write('x.eps', eps)
        proc, _, _ = self.run_cli(path)
        self.assert_refused(proc, 4, 'input-refused', 'unsupported-format')

    def test_symlink_input(self):
        real = self.save(Image.new('RGB', (64, 64), 'white'), 'real.png')
        link = self.path('link.png')
        os.symlink(real, link)
        proc, _, _ = self.run_cli(link)
        self.assert_refused(proc, 4, 'input-refused', 'input-not-regular-file')

    def test_oversize_input(self):
        path = self.save(Image.new('RGB', (64, 64), 'white'), 'small.png')
        proc, _, _ = self.run_cli(path, '--max-input-bytes', '16')
        self.assert_refused(proc, 4, 'input-refused', 'input-too-large')


@unittest.skipUnless(HAVE_RUNTIME and Image is not None, 'OCR runtime is required')
class DecodedFrames(unittest.TestCase):
    def test_requires_a_second_upright_prediction_and_reuses_one_session(self):
        from PIL import Image, ImageDraw
        spec = importlib.util.spec_from_file_location('image_orientation', Path(SCRIPTS) / 'image_orientation.py')
        orientation = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(orientation)

        image = Image.new('RGB', (80, 120), 'white')
        ImageDraw.Draw(image).rectangle((4, 8, 30, 65), fill='black')
        with tempfile.TemporaryDirectory() as directory, patch('onnxruntime.InferenceSession') as session:
            model = Path(directory) / 'model.onnx'
            model.write_bytes(b'fixture model contents')
            model.with_name('manifest.json').write_text(json.dumps({
                'model': orientation.MODEL_ID, 'onnxSha256': sha256(model.read_bytes()).hexdigest(),
            }))

            def probabilities(angle):
                import numpy as np
                values = np.full(4, .02)
                values[angle // 90] = .94
                return [values]

            session.return_value.run.side_effect = [
                probabilities(90), probabilities(90),
                probabilities(90), probabilities(0),
            ]
            with self.assertRaisesRegex(ValueError, 'unexpected OCR orientation model hash'):
                orientation.load_document_orientation(model, expected_digest='0' * 64)
            session.assert_not_called()
            correct, _ = orientation.load_document_orientation(model)
            unchanged, status, angle, _, _ = correct(image)
            self.assertIs(unchanged, image)
            self.assertEqual((status, angle), ('uncertain', 0))
            corrected, status, angle, _, _ = correct(image)
            self.assertEqual((status, angle), ('corrected', 90))
            self.assertEqual(corrected.size, (120, 80))
            self.assertEqual(corrected.tobytes(), image.transpose(Image.Transpose.ROTATE_90).tobytes())
            session.assert_called_once()

            session.return_value.run.reset_mock()
            session.return_value.run.side_effect = [probabilities(180), probabilities(0), probabilities(180), probabilities(90)]
            sideways_only, _ = orientation.load_document_orientation(model, sideways_only=True)
            # The half turn is offered, never applied: the frame comes back as it was given.
            unchanged, status, angle, _, _ = sideways_only(image)
            self.assertIs(unchanged, image)
            self.assertEqual((status, angle), ('upside-down', 180))
            unchanged, status, angle, _, _ = sideways_only(image)
            self.assertIs(unchanged, image)
            self.assertEqual((status, angle), ('uncertain', 0))


class UpsideDownReadTest(unittest.TestCase):
    """The half turn is kept only when the turned frame reads clearly better."""

    def setUp(self):
        sys.path.insert(0, SCRIPTS)
        try:
            import docslurp_ocr
        finally:
            sys.path.remove(SCRIPTS)
        self.o = docslurp_ocr

    def read(self, *lines):
        items = [{'text': text, 'confidence': confidence} for text, confidence in lines]
        text = '\n'.join(text for text, _ in lines)
        mean = round(sum(c for _, c in lines) / len(lines), 4) if lines else None
        return ('latin' if lines else None, [], items, text, mean, False)

    def test_keeps_the_turn_for_a_page_that_only_reads_turned(self):
        upright = self.read(('MVI', 0.61), ('71 \u0190', 0.55))
        turned = self.read(('MVIDIA purchase order 4471', 0.99), ('Leather jackets, black, 2,000 units', 0.98))
        self.assertTrue(self.o.keeps_upside_down(upright, turned))
        self.assertTrue(self.o.keeps_upside_down(self.read(), turned))

    def test_leaves_an_upright_page_that_reads_as_well_either_way(self):
        # An upright right-to-left form: the unturned read is the confident one.
        upright = self.read(('\u0637\u0644\u0628 \u0634\u0631\u0627\u0621 \u0631\u0642\u0645 4471 \u0645\u0646 \u0627\u0644\u0645\u0648\u0631\u062f', 0.97), ('\u0633\u062a\u0631\u0627\u062a \u062c\u0644\u062f\u064a\u0629 2000', 0.95))
        turned = self.read(('4471', 0.71), ('0002', 0.66))
        self.assertFalse(self.o.keeps_upside_down(upright, turned))
        # More characters at no better confidence, or better confidence on a few characters, are not enough.
        self.assertFalse(self.o.keeps_upside_down(self.read(('GPU manifest 88, pallets 1-40', 0.9)), self.read(('GPU manifest 88, pallets 1-40, dock 7 and more', 0.92))))
        self.assertFalse(self.o.keeps_upside_down(self.read(('x', 0.5)), self.read(('MVIDIA', 0.99))))
        self.assertFalse(self.o.keeps_upside_down(upright, self.read()))
        # Two poor reads of a page no recogniser can read: the better of them is still not a reason to turn.
        self.assertFalse(self.o.keeps_upside_down(self.read(('D97 n Din 7 97', 0.55)), self.read(('TLLAU UUAU ATUL ULCA 4C4 UAAILA LQGL', 0.71))))

    def test_reads_the_turned_frame_only_for_an_upside_down_proposal_and_returns_the_frame_it_kept(self):
        from types import SimpleNamespace
        from unittest.mock import patch as mock_patch

        class Frame:
            def __init__(self, name):
                self.name = name

            def transpose(self, how):
                return Frame(f'{self.name}+{how}')

        rt = SimpleNamespace(Image=SimpleNamespace(Transpose=SimpleNamespace(ROTATE_180='180')))
        good = self.read(('MVIDIA purchase order 4471', 0.99), ('Leather jackets, black, 2,000 units', 0.98))
        poor = self.read(('MVI', 0.61))
        reads = {'page': poor, 'page+180': good, 'form': good, 'form+180': poor, 'side': good}
        with mock_patch.object(self.o, 'ocr_frame', side_effect=lambda rt, engines, rgb, families, args: reads[rgb.name]) as ocr:
            frame, read = self.o.read_upright(rt, None, Frame('page'), [], None, lambda rgb: (rgb, 'upside-down', 180, .92, .9))
            self.assertEqual((frame.name, read), ('page+180', good))
            frame, read = self.o.read_upright(rt, None, Frame('form'), [], None, lambda rgb: (rgb, 'upside-down', 180, .92, .9))
            self.assertEqual((frame.name, read), ('form', good))
            self.assertEqual(ocr.call_count, 4)
            frame, read = self.o.read_upright(rt, None, Frame('x'), [], None, lambda rgb: (Frame('side'), 'corrected', 90, .92, .9))
            self.assertEqual((frame.name, read), ('side', good))
            frame, read = self.o.read_upright(rt, None, Frame('form'), [], None, None)
            self.assertEqual((frame.name, read), ('form', good))
            self.assertEqual(ocr.call_count, 6)

class PageBoundsTest(unittest.TestCase):
    """--pages bounds, checked before any model or decoder is touched."""

    def parse(self, *argv):
        sys.path.insert(0, SCRIPTS)
        try:
            import docslurp_ocr
        finally:
            sys.path.remove(SCRIPTS)
        return docslurp_ocr

    def test_pdf_pages_bounded_by_document_page_cap(self):
        o = self.parse()
        args = o.parse_args(['--models', '/m', '--manifest', '/m.json', '--pages', '2049,2050,100000'])
        self.assertEqual(args.pages, [2049, 2050, 100000])
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            o.parse_args(['--models', '/m', '--manifest', '/m.json', '--pages', '100001'])
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            o.parse_args(['--models', '/m', '--manifest', '/m.json', '--pages', ','.join(str(n) for n in range(1, 2050))])

    def test_image_frames_keep_the_frame_walk_bound(self):
        o = self.parse()
        work = tempfile.mkdtemp(prefix='docslurp-ocr-bounds-')
        try:
            argv = ['--models', '/nonexistent', '--manifest', '/nonexistent.json', '--input', os.path.join(work, 'x.tif'),
                    '--kind', 'image', '--output', os.path.join(work, 'out.json'), '--pages', '2049']
            with self.assertRaises(o.UsageError) as caught:
                o.run(o.parse_args(argv))
            self.assertEqual(caught.exception.payload['reason'], 'image-frame-out-of-range')
        finally:
            shutil.rmtree(work, ignore_errors=True)


class ScriptRetryTest(unittest.TestCase):
    """The retry rule with a scripted engine: no models needed."""

    def setUp(self):
        try:
            import numpy
        except ImportError:  # pragma: no cover
            self.skipTest('numpy not installed')
        if Image is None:
            self.skipTest('Pillow not installed')
        sys.path.insert(0, SCRIPTS)
        try:
            import docslurp_ocr
        finally:
            sys.path.remove(SCRIPTS)
        self.o = docslurp_ocr
        self.np = numpy

    def frame(self, reads, families):
        np = self.np
        calls = []

        class Engines:
            def detect(self, bgr, family):
                quad = np.array([[0, 0], [10, 0], [10, 10], [0, 10]], dtype=np.float32)
                return ['crop', 'crop'], [quad, quad]

            def recognise(self, family, crops):
                calls.append(family)
                return reads[family]

        args = type('Args', (), {'max_attempts': len(families), 'retry_below': 0.8})()
        rt = type('Rt', (), {'np': np})()
        result = self.o.ocr_frame(rt, Engines(), Image.new('RGB', (16, 16), 'white'), families, args)
        return result, calls

    def test_confident_punctuation_tries_the_next_recogniser(self):
        reads = {
            'multi': (['.,:;-- ..', "'' ,,. :"], [0.95, 0.93]),
            'eslav': (['Договор поставки', 'Сумма'], [0.9, 0.88]),
            'korean': (['x', 'y'], [0.2, 0.2]),
        }
        (recogniser, attempts, _lines, text, _mean, _cut), calls = self.frame(reads, ['multi', 'eslav', 'korean'])
        self.assertEqual(calls, ['multi', 'eslav'])
        self.assertEqual(recogniser, 'eslav')
        self.assertIn('Договор', text)
        self.assertEqual([a['recogniser'] for a in attempts], ['multi', 'eslav'])

    def test_confident_letters_stop_at_first_recogniser(self):
        reads = {'multi': (['Invoice 4821', 'Total due'], [0.97, 0.95]), 'eslav': (['x', 'y'], [0.99, 0.99])}
        (recogniser, _attempts, _lines, _text, _mean, _cut), calls = self.frame(reads, ['multi', 'eslav'])
        self.assertEqual((recogniser, calls), ('multi', ['multi']))

    def test_all_punctuation_keeps_the_most_confident_read(self):
        reads = {'multi': (['----', '....'], [0.9, 0.9]), 'eslav': (['-- -', ',,'], [0.6, 0.6])}
        (recogniser, _attempts, _lines, _text, _mean, _cut), calls = self.frame(reads, ['multi', 'eslav'])
        self.assertEqual((recogniser, calls), ('multi', ['multi', 'eslav']))



@unittest.skipUnless(Image is not None, 'Pillow not installed')
class TableRulingsTests(unittest.TestCase):
    """--table-rulings: counts of long ruling strokes per frame, the host's table routing evidence."""

    def setUp(self):
        sys.path.insert(0, SCRIPTS)
        import docslurp_ocr
        import numpy
        self.ocr = docslurp_ocr
        self.rt = type('rt', (), {'Image': Image, 'np': numpy})

    def page(self, draw_rules):
        image = Image.new('RGB', (850, 1100), 'white')
        draw = ImageDraw.Draw(image)
        for y in range(120, 1000, 40):
            draw.text((80, y), 'Ordinary prose line without any rules at all', fill='black')
        draw_rules(draw)
        return image

    def test_counts_horizontal_and_vertical_rules(self):
        def grid(draw):
            for y in (200, 260, 320, 380):
                draw.line([(100, y), (750, y)], fill='black', width=2)
            for x in (100, 400, 750):
                draw.line([(x, 200), (x, 380)], fill='black', width=2)
        self.assertEqual(self.ocr.table_rulings(self.rt, self.page(grid)), {'horizontal': 4, 'vertical': 3})

    def test_prose_and_short_underlines_count_nothing(self):
        def underline(draw):
            draw.line([(80, 140), (200, 140)], fill='black', width=2)  # under a few words: under a quarter of the width
        self.assertEqual(self.ocr.table_rulings(self.rt, self.page(underline)), {'horizontal': 0, 'vertical': 0})

    def test_a_thick_rule_counts_once_and_light_grey_counts_never(self):
        def rules(draw):
            draw.rectangle([(100, 500), (750, 506)], fill='black')
            draw.line([(100, 600), (750, 600)], fill=(200, 200, 200), width=2)
        self.assertEqual(self.ocr.table_rulings(self.rt, self.page(rules))['horizontal'], 1)

    def test_large_frames_are_counted_on_a_bounded_copy(self):
        image = Image.new('RGB', (6000, 3000), 'white')
        draw = ImageDraw.Draw(image)
        for y in (500, 1500, 2500):
            draw.line([(0, y), (6000, y)], fill='black', width=8)
        self.assertEqual(self.ocr.table_rulings(self.rt, image), {'horizontal': 3, 'vertical': 0})

    def test_the_flag_is_off_by_default(self):
        args = self.ocr.parse_args(['--models', 'm', '--manifest', 'x', '--input', 'i', '--kind', 'image', '--output', 'o'])
        self.assertFalse(args.table_rulings)
        self.assertTrue(self.ocr.parse_args(['--models', 'm', '--manifest', 'x', '--table-rulings']).table_rulings)


class RenditionTests(unittest.TestCase):
    """The bounded, normalized rendition: the only pixels of an uploaded image the worker ever decodes."""

    def setUp(self):
        sys.path.insert(0, SCRIPTS)
        import docslurp_ocr
        self.ocr = docslurp_ocr
        self.dir = tempfile.mkdtemp()
        self.rt = type('rt', (), {'Image': Image})

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def read(self, name):
        data = open(os.path.join(self.dir, name), 'rb').read()
        self.assertEqual(data[:8], self.ocr.RENDITION_MAGIC)
        width, height = struct.unpack('>II', data[8:16])
        self.assertEqual(len(data), 16 + width * height * 3)
        return width, height, data[16:]

    def test_scales_to_the_long_edge_cap_and_writes_raw_rgb(self):
        name = self.ocr.write_rendition(self.rt, Image.new('RGB', (3000, 1500), 'white'), self.dir, 7, 1024, 4 * 1024 * 1024)
        self.assertEqual(name, 'rendition-0007.rgb')
        width, height, pixels = self.read(name)
        self.assertEqual((width, height), (1024, 512))
        self.assertEqual(pixels[:3], b'\xff\xff\xff')

    def test_never_upscales_and_normalizes_to_rgb(self):
        name = self.ocr.write_rendition(self.rt, Image.new('L', (300, 200), 128), self.dir, 1, 1024, 4 * 1024 * 1024)
        self.assertEqual(self.read(name)[:2], (300, 200))

    def test_drops_a_rendition_over_the_byte_cap(self):
        self.assertIsNone(self.ocr.write_rendition(self.rt, Image.new('RGB', (512, 512)), self.dir, 2, 1024, 1024))
        self.assertEqual(os.listdir(self.dir), [])

    def test_rendition_needs_an_image_dir(self):
        args = self.ocr.parse_args(['--input', 'x', '--kind', 'image', '--output', 'y', '--models', 'm', '--manifest', 'f', '--rendition-max-edge', '512'])
        with self.assertRaises(self.ocr.UsageError):
            self.ocr.run(args)


def _load_module():
    spec = importlib.util.spec_from_file_location('docslurp_ocr_module', SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _word(text, x0, x1, top, height, degrees, origin=(360.0, 400.0)):
    """A detected box for `text` on a page tilted by `degrees`: its four corners turned about `origin`, with the upright
    box the CLI keeps beside them."""
    import math
    theta = math.radians(degrees)
    ox, oy = origin
    corners = [(x0, top), (x1, top), (x1, top + height), (x0, top + height)]
    quad = [[ox + (x - ox) * math.cos(theta) - (y - oy) * math.sin(theta), oy + (x - ox) * math.sin(theta) + (y - oy) * math.cos(theta)]
            for x, y in corners]
    xs, ys = [p[0] for p in quad], [p[1] for p in quad]
    return {'text': text, 'confidence': 0.9, 'box': [math.floor(min(xs)), math.floor(min(ys)), math.ceil(max(xs)), math.ceil(max(ys))], 'quad': quad}


class AssembleSkewTest(unittest.TestCase):
    """Line grouping on a photo taken at an angle: a row's amount stays with its item."""

    ROWS = [('Garden tools x3', '84.50'), ('Seed packets', '12.75'), ('Potting soil (2)', '31.20'), ('Delivery', '15.00'),
            ('Subtotal', '143.45'), ('Tax 8%', '11.48')]

    def receipt(self, degrees, with_quads=True):
        items = []
        for index, (label, amount) in enumerate(self.ROWS):
            top = 300 + 21 * index
            for word in (_word(label, 190, 320, top, 15, degrees), _word(amount, 467, 535, top, 15, degrees)):
                if not with_quads:
                    del word['quad']
                items.append(word)
        return items

    def lines(self, items):
        return _load_module().assemble(items, False)[1].split('\n')

    def test_tilted_rows_keep_each_amount_with_its_item(self):
        expected = [f'{label} {amount}' for label, amount in self.ROWS]
        for degrees in (-4.0, 4.0, -6.0, 2.5):
            with self.subTest(degrees=degrees):
                self.assertEqual(self.lines(self.receipt(degrees)), expected)

    def test_without_the_correction_a_4_degree_tilt_splits_the_rows(self):
        # Upright boxes alone (the old input): the amounts drift one row up, the failure the correction fixes.
        self.assertNotEqual(self.lines(self.receipt(-4.0, with_quads=False)), [f'{label} {amount}' for label, amount in self.ROWS])

    def test_level_page_reads_as_before(self):
        module = _load_module()
        level = self.receipt(0.0)
        plain = [dict(item) for item in level]
        for item in plain:
            del item['quad']
        self.assertEqual(module.page_skew(level), 0.0)
        self.assertEqual(module.assemble(level, False), module.assemble(plain, False))

    def test_skew_ignores_rotated_labels_and_needs_enough_boxes(self):
        module = _load_module()
        self.assertEqual(module.page_skew([_word('Total', 100, 200, 100, 15, -4.0)]), 0.0)
        # Vertical text (90 degrees) never sets the page's angle.
        self.assertEqual(module.page_skew([_word(f'w{i}', 100, 200, 100 + 30 * i, 15, 90.0) for i in range(5)]), 0.0)
        self.assertAlmostEqual(module.page_skew(self.receipt(-4.0)), -4.0, places=3)
        # Too few boxes, however well they agree.
        self.assertEqual(module.page_skew(self.receipt(-4.0)[:6]), 0.0)
        # A tilted inset on a level page: the tilted boxes are not most of the page's boxes.
        level = [_word(f'w{i}', 100, 120, 600 + 20 * i, 15, 0.0) for i in range(14)]
        self.assertEqual(module.page_skew(self.receipt(-4.0) + level), 0.0)

    def test_malformed_quads_read_level(self):
        module = _load_module()
        for bad in ([], [[1, 2]] * 3, [['x', 1]] * 4, [[float('nan'), 1.0]] * 4, [[float('inf'), 1.0]] * 4, None):
            with self.subTest(quad=bad):
                items = self.receipt(-4.0)
                items[3] = dict(items[3])
                if bad is None:
                    del items[3]['quad']
                else:
                    items[3]['quad'] = bad
                self.assertEqual(module.page_skew(items), 0.0)
                # Grouping still completes (the page reads as level).
                module.assemble(items, False)

    def test_tilted_rows_keep_order_right_to_left_and_paragraph_gaps(self):
        module = _load_module()
        items = self.receipt(-4.0)
        rtl = module.assemble(items, True)[1].split('\n')
        self.assertEqual(rtl[0], f'{self.ROWS[0][1]} {self.ROWS[0][0]}')
        # A wide gap between the third and fourth rows starts a paragraph; the tilt alone never does.
        gapped = [dict(item, quad=[[x, y + (60 if index >= 6 else 0)] for x, y in item['quad']],
                       box=[item['box'][0], item['box'][1] + (60 if index >= 6 else 0), item['box'][2], item['box'][3] + (60 if index >= 6 else 0)])
                  for index, item in enumerate(items)]
        self.assertEqual(module.assemble(gapped, False)[1].count('\n\n'), 1)
        self.assertNotIn('\n\n', module.assemble(items, False)[1])

    def test_scattered_or_slight_angles_read_level(self):
        module = _load_module()
        # A level page of math and italics: box angles scatter, so no tilt is read even when their median is not zero.
        scattered = [_word(f'w{i}', 100, 220, 100 + 30 * i, 15, angle) for i, angle in enumerate((0.0, 0.2, 5.0, 2.4, 4.8, 0.1, 3.9, 2.6, 0.4, 5.3))]
        self.assertEqual(module.page_skew(scattered), 0.0)
        # Under a degree a line drifts less than the grouping tolerance: the page reads as level.
        self.assertEqual(module.page_skew(self.receipt(-0.7)), 0.0)


def _line(text, x0, x1, top, height=15):
    return {'text': text, 'confidence': 0.9, 'box': [x0, top, x1, top + height]}


class ColumnOrderTest(unittest.TestCase):
    """Parallel columns read one after another; tables and single-column pages keep reading line by line."""

    @staticmethod
    def column(prefix, x0, x1, count, top=100, step=20):
        return [_line(f'{prefix} line {index}', x0, x1, top + step * index) for index in range(count)]

    def read(self, items, rtl=False):
        return _load_module().assemble(items, rtl)[1]

    def test_two_prose_columns_read_column_by_column(self):
        text = self.read(self.column('left', 50, 330, 8) + self.column('right', 370, 650, 8))
        left, right = text.index('left line 7'), text.index('right line 0')
        self.assertLess(left, right)
        self.assertEqual(text.split('\n\n'), ['\n'.join(f'{side} line {i}' for i in range(8)) for side in ('left', 'right')])

    def test_three_columns_and_a_full_width_heading(self):
        heading = [_line('Notice of proposed rulemaking', 50, 650, 60)]
        columns = self.column('a', 50, 240, 6) + self.column('b', 260, 450, 6) + self.column('c', 470, 650, 6)
        parts = self.read(heading + columns).split('\n\n')
        self.assertEqual(parts[0], 'Notice of proposed rulemaking')
        self.assertEqual([part.split('\n')[0] for part in parts[1:]], ['a line 0', 'b line 0', 'c line 0'])

    def test_single_column_page_reads_as_one_region(self):
        module = _load_module()
        items = self.column('body', 50, 650, 12)
        self.assertEqual(len(module.reading_regions([{'box': item['box']} for item in items])), 1)
        self.assertEqual(self.read(items), '\n'.join(f'body line {i}' for i in range(12)))

    def test_label_value_table_keeps_its_rows(self):
        # Short cells beside values: no column is made of prose lines, so each row reads label then value.
        rows = []
        for index in range(10):
            rows += [_line(f'Item {index}', 50, 110, 100 + 20 * index), _line(f'{index}.00', 500, 560, 100 + 20 * index)]
        self.assertEqual(self.read(rows).split('\n'), [f'Item {i} {i}.00' for i in range(10)])

    def test_form_beside_independent_prose_keeps_its_own_lines(self):
        # The fields sit between the paragraph's lines: nothing ties a field to a line of the paragraph.
        fields = self.column('field', 50, 90, 6, top=109, step=40)
        prose = self.column('prose', 140, 480, 14)
        for rtl in (False, True):
            text = self.read(fields + prose, rtl)
            self.assertEqual(text.count('field line'), 6)
            self.assertEqual(text.count('prose line'), 14)
            self.assertEqual(text.index('field line 5') < text.index('prose line 0'), not rtl)
            if rtl:
                self.assertLess(text.index('prose line 13'), text.index('field line 0'))

    def test_form_amounts_stay_with_labels_beside_a_dense_paragraph(self):
        items = (self.column('label', 50, 200, 10, top=109, step=40)
                 + self.column('amount', 250, 280, 8, top=109, step=40)
                 + self.column('paragraph', 350, 610, 20))
        text = self.read(items)
        self.assertIn('label line 0 amount line 0', text)
        self.assertLess(text.index('label line 9'), text.index('paragraph line 0'))

    def test_aligned_short_keys_and_long_descriptions_stay_rows(self):
        text = self.read(self.column('key', 50, 90, 14) + self.column('description', 140, 480, 14))
        self.assertLess(text.index('description line 0'), text.index('key line 1'))

    def test_hanging_labels_stay_with_the_lines_they_label(self):
        # A numbered clause list, a glossary, a list of references: each label sits on the first line of a wrapped entry.
        for lines_per_entry in (2, 3):
            labels = [_line(f'[{index}]', 50, 90, 100 + 20 * lines_per_entry * index) for index in range(8)]
            entries = self.column('clause', 140, 480, 8 * lines_per_entry)
            for rtl in (False, True):
                with self.subTest(lines_per_entry=lines_per_entry, rtl=rtl):
                    read = self.read(labels + entries, rtl).split('\n')
                    for index in range(8):
                        first = f'clause line {lines_per_entry * index}'
                        self.assertIn(f'{first} [{index}]' if rtl else f'[{index}] {first}', read)

    def test_columns_that_pause_together_still_read_one_after_another(self):
        # Two columns of export-control questions: each column breaks between its own questions, and only once do both
        # break at the same height. A running header and a footer sit apart at the top and the foot of the page.
        header = [_line('48 | MVIDIA export handbook', 50, 250, 60), _line('311', 620, 650, 60)]
        left = [_line(f'left {block}.{line}', 50, 330, 100 + 50 * block + 20 * line) for block in range(6) for line in range(2)]
        right = [_line(f'right {block}.{line}', 370, 650, top + 20 * line) for block, top in enumerate((100, 166, 250, 316)) for line in range(3)]
        footer = [_line('MVIDIA confidential', 280, 420, 410)]
        for rtl in (False, True):
            with self.subTest(rtl=rtl):
                parts = self.read(header + left + right + footer, rtl).split('\n\n')
                self.assertEqual(parts[0], '311 48 | MVIDIA export handbook' if rtl else '48 | MVIDIA export handbook 311')
                self.assertEqual(parts[-1], 'MVIDIA confidential')
                body = '\n'.join(parts[1:-1]).split('\n')
                first, second = (right, left) if rtl else (left, right)
                self.assertEqual(body, [item['text'] for item in first] + [item['text'] for item in second])

    def test_panels_with_their_own_columns_read_one_panel_at_a_time(self):
        # A page of four stories, one under another, that pause together. The first runs over four columns; each of the
        # others sets one column two columns wide, over a different gutter: too many lines cross the first story's
        # gutters for its columns to run the length of the page. Alternate columns sit on their own baselines, so no
        # row of cells lines up as a table's would.
        def story(name, top, lines, widths):
            items = []
            for index, (x0, x1) in enumerate(widths):
                items += [_line(f'{name}{index} line {line}', x0, x1, top + 12 * (index % 2) + 20 * line) for line in range(lines)]
            return items
        four = [(50, 190), (210, 350), (370, 510), (530, 670)]
        first = story('shipping', 100, 12, four)
        second = story('jackets', 368, 6, [(50, 350)] + four[2:])
        third = story('exports', 516, 6, [four[0], (210, 510), four[3]])
        fourth = story('imports', 664, 6, four[:2] + [(370, 670)])
        parts = self.read(first + second + third + fourth).split('\n\n')
        names = (('shipping', 4), ('jackets', 3), ('exports', 3), ('imports', 3))
        self.assertEqual([part.split('\n')[0] for part in parts], [f'{name}{index} line 0' for name, count in names for index in range(count)])
        self.assertEqual(sum(len(part.split('\n')) for part in parts), len(first + second + third + fourth))

    def test_a_crossing_box_cuts_only_the_columns_it_reaches(self):
        # A worksheet with its title across the first two of three columns: the third column has no part in it and reads
        # in full after them, instead of being cut where the worksheet ends.
        title = [_line('Worksheet 7. Leather jacket allowance', 50, 430, 100)]
        worksheet = []
        for row in range(5):
            worksheet += [_line(f'allowance {row}', 50, 200, 130 + 32 * row), _line(f'${row}', 300, 330, 130 + 32 * row)]
        note = [_line('If the allowance exceeds the order, return the jacket to MVIDIA.', 50, 430, 300)]
        first = self.column('first', 50, 230, 10, top=330)
        second = self.column('second', 250, 430, 10, top=330)
        third = self.column('third', 450, 650, 22, top=100)
        third[3]['box'][0] = 438   # one line set out into the gutter: no clean cut runs the whole height of the page
        text = self.read(title + worksheet + note + first + second + third)
        self.assertEqual(text.split('\n\n')[-1], '\n'.join(f'third line {index}' for index in range(22)))
        order = ['Worksheet 7', 'allowance 0 $0', 'allowance 4 $4', 'If the allowance', 'first line 0', 'first line 9', 'second line 0', 'second line 9', 'third line 0']
        self.assertEqual(sorted(order, key=text.index), order)
        reversed_text = self.read(title + worksheet + note + first + second + third, rtl=True)
        self.assertLess(reversed_text.index('third line 21'), reversed_text.index('Worksheet 7'))
        self.assertEqual(sorted(reversed_text.split()), sorted(text.split()))

    def test_sidebar_reads_after_the_body_it_sits_beside(self):
        body = self.column('body', 50, 430, 24)
        sidebar = self.column('note', 470, 650, 9, top=140, step=26)
        text = self.read(body + sidebar)
        self.assertEqual(text.split('\n\n'), ['\n'.join(f'body line {i}' for i in range(24)), '\n'.join(f'note line {i}' for i in range(9))])

    def test_full_width_table_and_footer_keep_their_place_under_columns(self):
        columns = self.column('left', 50, 330, 8) + self.column('right', 370, 650, 8)
        table = []
        for row in range(5):
            table += [_line(f'GPU lot {row}', 50, 150, 330 + 20 * row), _line(f'{row} pallets', 320, 400, 330 + 20 * row), _line(f'{row}00 kg', 590, 650, 330 + 20 * row)]
        footer = [_line('Shipping manifest 7 of 9', 280, 420, 500)]
        parts = self.read(columns + table + footer).split('\n\n')
        self.assertEqual(parts[2].split('\n'), [f'GPU lot {row} {row} pallets {row}00 kg' for row in range(5)])
        self.assertEqual(parts[3], 'Shipping manifest 7 of 9')
        self.assertEqual([part.split('\n')[0] for part in parts[:2]], ['left line 0', 'right line 0'])

    def test_grid_of_wrapped_cells_reads_cell_by_cell(self):
        # A depot directory in two columns: every row holds two entries starting on one line, and some entries wrap to
        # different lengths, so the entries are running text. Each entry reads whole, row by row.
        lengths = ((3, 3), (4, 2), (3, 3), (2, 4))
        items, top = [], 100
        for row, (left, right) in enumerate(lengths):
            items += [_line(f'depot {row} west {line}', 50, 330, top + 20 * line) for line in range(left)]
            items += [_line(f'depot {row} east {line}', 370, 650, top + 20 * line) for line in range(right)]
            top += 20 * max(left, right) + 20
        for rtl in (False, True):
            with self.subTest(rtl=rtl):
                parts = self.read(items, rtl).split('\n\n')
                expected = []
                for row, (left, right) in enumerate(lengths):
                    west = '\n'.join(f'depot {row} west {line}' for line in range(left))
                    east = '\n'.join(f'depot {row} east {line}' for line in range(right))
                    expected += [east, west] if rtl else [west, east]
                self.assertEqual(parts, expected)

    def test_wide_table_set_apart_above_columns_keeps_its_rows(self):
        # A manifest table across the page, a small gap, then a paragraph beside a chart's scattered labels: the table's
        # cells cross the gutter too often for the page to split as a whole, so the block under the gap is read on its own.
        table = []
        for row in range(8):
            table += [_line(f'lot {row}', 50, 110, 100 + 20 * row), _line(f'{row} GPUs', 200, 290, 100 + 20 * row),
                      _line(f'bay {row}', 320, 400, 100 + 20 * row), _line(f'{row}0 kg', 580, 650, 100 + 20 * row)]
        prose = self.column('handbook', 50, 330, 16, top=285)
        labels = [_line(f'axis {index}', 380 + 37 * (index % 5), 410 + 37 * (index % 5), 290 + 23 * index) for index in range(10)]
        caption = self.column('caption', 370, 650, 4, top=530, step=17)
        parts = self.read(table + prose + labels + caption).split('\n\n')
        self.assertEqual(parts[0].split('\n'), [f'lot {row} {row} GPUs bay {row} {row}0 kg' for row in range(8)])
        self.assertEqual(parts[1], '\n'.join(f'handbook line {index}' for index in range(16)))
        self.assertEqual(' '.join(parts[2:]).split(), ' '.join([f'axis {index}' for index in range(10)] + [f'caption line {index}' for index in range(4)]).split())

    def test_paired_columns_in_a_block_set_apart_stay_rows(self):
        # Under a heading paragraph, two columns of wide cells whose lines pair one for one: a table as likely as text.
        intro = self.column('intro', 50, 650, 3)
        pairs = self.column('term', 50, 330, 8, top=185) + self.column('meaning', 370, 650, 8, top=185)
        lines = self.read(intro + pairs).replace('\n\n', '\n').split('\n')
        self.assertEqual(lines[3:], [f'term line {index} meaning line {index}' for index in range(8)])

    def test_closely_set_justified_columns_read_one_after_another(self):
        # Padded boxes leave less than a line's height between two justified columns; line numbers stand in a wider gutter.
        tight = self.column('left', 50, 330, 14) + self.column('right', 338, 650, 14)
        marks = [_line(str(5 * (index + 1)), 336, 352, 180 + 100 * index) for index in range(3)]
        numbered = self.column('left', 50, 330, 14) + self.column('right', 360, 650, 14) + marks
        for items in (tight, numbered):
            for rtl in (False, True):
                with self.subTest(marks=len(items) - 28, rtl=rtl):
                    text = self.read(items, rtl)
                    first, second = ('right', 'left') if rtl else ('left', 'right')
                    self.assertLess(text.index(f'{first} line 13'), text.index(f'{second} line 0'))
                    self.assertEqual(sorted(text.split()), sorted(' '.join(item['text'] for item in items).split()))

    def test_weak_gutter_evidence_keeps_the_line_order(self):
        module = _load_module()
        # Too few lines on one side, a column of short cells, and a tight gutter the first column's ragged lines mostly
        # stop short of (a table's cells, not justified text): one region each.
        few = self.column('left', 50, 330, 8) + self.column('right', 370, 650, 3)
        cells = self.column('left', 50, 330, 8) + self.column('n', 370, 400, 8)
        ragged = [_line(f'left line {index}', 50, 330 - 40 * (index % 3), 100 + 20 * index) for index in range(9)] + self.column('right', 338, 650, 9)
        for items in (few, cells, ragged):
            self.assertEqual(len(module.reading_regions([{'box': item['box']} for item in items])), 1)
        for items in (few, cells):
            self.assertEqual(len(module.reading_regions([{'box': item['box']} for item in items], True)), 1)

    def test_a_footnote_under_the_longer_column_stays_with_it(self):
        # The first column of the export handbook runs ten lines longer than the second and closes with a one-line
        # footnote set 1.6 line heights below it: the footnote is that column's last line, not the page's footer.
        def page(long_x, short_x):
            long = [_line(f'controls line {index}', *long_x, 100 + 20 * index) for index in range(40)]
            note = [_line('1 Leather jackets are not a controlled item.', long_x[0], long_x[1] - 30, long[-1]['box'][3] + 24)]
            short = [_line(f'licences line {index}', *short_x, 100 + 20 * index) for index in range(30)]
            return long, note, short
        for rtl, long_x, short_x in ((False, (50, 330), (370, 650)), (True, (370, 650), (50, 330))):
            with self.subTest(rtl=rtl):
                long, note, short = page(long_x, short_x)
                read = self.read(long + short + note, rtl).replace('\n\n', '\n').split('\n')
                self.assertEqual(read, [item['text'] for item in long + note + short])
        # Under the shorter column the line is set apart from that column too: it closes the page.
        long, note, short = page((370, 650), (50, 330))
        read = self.read(long + short + note).replace('\n\n', '\n').split('\n')
        self.assertEqual(read, [item['text'] for item in short + long + note])

    def test_a_heading_over_the_column_that_starts_higher_stays_with_it(self):
        # One column starts four lines above the other, under a one-line heading of its own set 1.6 line heights
        # above its text: the heading opens that column, not the page.
        for rtl, high_x, low_x in ((False, (370, 650), (50, 330)), (True, (50, 330), (370, 650))):
            with self.subTest(rtl=rtl):
                heading = [_line('Returning a leather jacket', high_x[0], high_x[1] - 60, 100)]
                high = [_line(f'returns line {index}', *high_x, 139 + 20 * index) for index in range(26)]
                low = [_line(f'orders line {index}', *low_x, 199 + 20 * index) for index in range(23)]
                read = self.read(heading + high + low, rtl).replace('\n\n', '\n').split('\n')
                self.assertEqual(read, [item['text'] for item in low + heading + high])

    def test_page_furniture_over_level_columns_reads_before_and_after_them(self):
        # Columns that start and end level: a running header over one of them and a page number under the other are
        # the page's, and read before and after both columns.
        header = [_line('MVIDIA export handbook', 50, 250, 60)]
        left = self.column('left', 50, 330, 20)
        right = self.column('right', 370, 650, 19)
        number = [_line('311', 620, 650, left[-1]['box'][3] + 26)]
        for rtl in (False, True):
            with self.subTest(rtl=rtl):
                parts = self.read(left + right + header + number, rtl).split('\n\n')
                first, second = (right, left) if rtl else (left, right)
                self.assertEqual(parts, ['MVIDIA export handbook', '\n'.join(item['text'] for item in first),
                                         '\n'.join(item['text'] for item in second), '311'])

    def test_closely_set_table_of_ragged_cells_keeps_its_rows(self):
        # A manifest of thirty rows, a description and a remark, set 4 to 10 pixels apart: most descriptions fill
        # their cell (so the first column looks justified), the remarks end where they end. Row by row, as a table.
        rows = []
        for index in range(30):
            gutter = (4, 6, 8, 10)[index % 4]
            description_end = 330 - (0, 0, 0, 0, 0, 20, 0, 60, 0, 0)[index % 10]
            remark_end = 650 - (120, 30, 0, 75, 150, 0, 45)[index % 7]
            rows += [_line(f'GPU pallet {index}', 50, description_end, 100 + 20 * index),
                     _line(f'hold for inspection {index}', 330 + gutter, remark_end, 100 + 20 * index)]
        for rtl in (False, True):
            with self.subTest(rtl=rtl):
                # Right to left the page is mirrored: descriptions on the right, every cell ragged on its left.
                items = [dict(item, box=[700 - item['box'][2], item['box'][1], 700 - item['box'][0], item['box'][3]]) for item in rows] if rtl else rows
                self.assertEqual(self.read(items, rtl).split('\n'), [f'GPU pallet {index} hold for inspection {index}' for index in range(30)])

    def test_closely_set_justified_columns_with_paragraph_ends_read_one_after_another(self):
        # Justified text on one baseline grid pairs line for line as a table's rows do, but fills both columns: only
        # the lines that end a paragraph stop short.
        def justified(prefix, x0, x1, short):
            return [_line(f'{prefix} line {index}', x0, x1 - (110 if index % 6 == short else 0), 100 + 20 * index) for index in range(30)]
        for rtl in (False, True):
            with self.subTest(rtl=rtl):
                items = justified('left', 50, 330, 4) + justified('right', 338, 650, 2)
                if rtl:   # right to left, lines start at the right and paragraphs end short on the left
                    items = [dict(item, box=[700 - item['box'][2], item['box'][1], 700 - item['box'][0], item['box'][3]]) for item in items]
                text = self.read(items, rtl)
                self.assertLess(text.index('left line 29'), text.index('right line 0'))
                self.assertEqual(len(text.split('\n\n')), 2)

    def test_crossing_boxes_out_of_step_are_read_once(self):
        # A tall box and a short one beside it both cross the gutter; the tall one starts higher and centres lower.
        columns = self.column('left', 50, 330, 30) + self.column('right', 370, 650, 30)
        crossing = [_line('MVIDIA', 300, 400, 280, 80), _line('GPU', 300, 400, 290, 12)]
        module = _load_module()
        for rtl in (False, True):
            with self.subTest(rtl=rtl):
                regions = module.reading_regions([dict(item) for item in columns + crossing], rtl)
                self.assertEqual(sorted(entry['text'] for region in regions for entry in region), sorted(item['text'] for item in columns + crossing))

    def test_rows_take_each_box_by_the_nearest_extent(self):
        module = _load_module()
        import random
        rng = random.Random(11)
        for trial in range(50):
            rows, top = [], 0
            for row in range(rng.randint(1, 12)):
                top += rng.randint(10, 60)
                rows.append([{'box': [0, top + rng.randint(0, 5), 10, top + rng.randint(8, 30)]} for _ in range(rng.randint(1, 3))])
                top = max(entry['box'][3] for entry in rows[-1])
            extents = [(min(e['box'][1] for e in row), max(e['box'][3] for e in row)) for row in rows]
            entries = [entry for row in rows for entry in row]
            entries += [{'box': [0, y, 10, y + rng.choice((1, 15, 90))]} for y in (rng.randint(-40, top + 40) for _ in range(40))]
            expected = [[] for _ in rows]
            for entry in entries:
                centre = (entry['box'][1] + entry['box'][3]) / 2
                expected[min(range(len(rows)), key=lambda k: 0 if extents[k][0] <= centre <= extents[k][1]
                             else min(abs(centre - extents[k][0]), abs(centre - extents[k][1])))].append(entry)
            self.assertEqual(module._assign_to_rows(entries, rows), [row for row in expected if row], trial)

    def test_rows_that_break_across_every_column_stay_rows(self):
        # Two wide cells per row, rows separated by gaps across both: a table of prose cells, read row by row.
        items = []
        for row in range(4):
            top = 100 + 70 * row
            for line in range(2):
                items += [_line(f'r{row} left {line}', 50, 330, top + 20 * line), _line(f'r{row} right {line}', 370, 650, top + 20 * line)]
        lines = self.read(items).replace('\n\n', '\n').split('\n')
        self.assertEqual(lines, [f'r{row} left {line} r{row} right {line}' for row in range(4) for line in range(2)])

    def test_right_to_left_columns_start_on_the_right(self):
        text = self.read(self.column('left', 50, 330, 8) + self.column('right', 370, 650, 8), rtl=True)
        self.assertLess(text.index('right line 7'), text.index('left line 0'))

    def test_tilted_spread_still_splits_columns(self):
        items = [_word(f'left line {i}', 50, 330, 100 + 20 * i, 15, -3.0) for i in range(10)]
        items += [_word(f'right line {i}', 370, 650, 100 + 20 * i, 15, -3.0) for i in range(10)]
        text = self.read(items)
        self.assertLess(text.index('left line 9'), text.index('right line 0'))

    def test_hostile_box_counts_finish_quickly(self):
        module = _load_module()
        # A dense grid of prose-width boxes and a page past the box bound: both return in well under a second.
        grid = [_line(f'w{c}-{r}', 20 + 230 * c, 230 + 230 * c, 10 + 18 * r) for c in range(8) for r in range(600)]
        # Narrow boxes in one row leave a gutter candidate between every pair of boxes.
        narrow = [_line('x', 10 * i, 10 * i + 3, 0, 10) for i in range(module.ORDER_MAX_BOXES - 1)]
        for items in (grid, grid[:module.ORDER_MAX_BOXES], narrow):
            start = time.monotonic()
            module.assemble(items, False)
            self.assertLess(time.monotonic() - start, 5.0)
        self.assertGreater(len(grid), module.ORDER_MAX_BOXES)
        self.assertEqual(len(module.reading_regions([{'box': item['box']} for item in grid])), 1)

    def test_many_rows_and_crossing_boxes_finish_quickly(self):
        module = _load_module()
        import random

        def page(count, crossing, step, stagger):
            # Two columns just under the box bound, a tenth of the rows one box across both. A step over a line and a
            # half makes every line a row of its own; staggered baselines keep the rows from pairing as a table's.
            rng, items, row = random.Random(1), [], 0
            while len(items) < count:
                top = 10 + step * row
                row += 1
                if rng.random() < crossing:
                    items.append(_line(f'x{row}', 50, 650, top))
                else:
                    items += [_line(f'a{row}', 50, 330, top), _line(f'b{row}', 370, 650, top + stagger * (row % 2))]
            return items[:count]
        for crossing in (0.0, 0.05, 0.1):
            for step in (18, 26, 40):
                for stagger in (0, 9):
                    with self.subTest(crossing=crossing, step=step, stagger=stagger):
                        items = page(3900, crossing, step, stagger)
                        self.assertLessEqual(len(items), module.ORDER_MAX_BOXES)
                        start = time.monotonic()
                        regions = module.reading_regions([dict(item) for item in items])
                        self.assertLess(time.monotonic() - start, 1.5)
                        self.assertEqual(sorted(entry['text'] for region in regions for entry in region), sorted(item['text'] for item in items))

    def test_every_box_is_read_exactly_once(self):
        module = _load_module()
        heading = [_line('Heading across both columns', 50, 650, 80)]
        middle = [_line('A heading halfway down', 50, 650, 330)]
        table = [_line(f'r{row} {side}', x0, x0 + 280, 450 + 70 * row + 20 * line)
                 for row in range(3) for line in range(2) for side, x0 in (('left', 50), ('right', 370))]
        page = heading + self.column('left', 50, 330, 8, top=110) + self.column('right', 370, 650, 8, top=110) + middle + table
        for rtl in (False, True):
            with self.subTest(rtl=rtl):
                regions = module.reading_regions([dict(item) for item in page], rtl)
                self.assertGreater(len(regions), 1)
                self.assertTrue(all(regions))
                self.assertEqual(sorted(entry['text'] for region in regions for entry in region), sorted(item['text'] for item in page))
                text = self.read(page, rtl)
                self.assertEqual(sorted(text.split()), sorted(' '.join(item['text'] for item in page).split()))
                self.assertLess(text.index('Heading across'), text.index('left line 0'))
                self.assertLess(text.index('left line 7'), text.index('A heading halfway down'))

    def test_random_layouts_read_every_box_exactly_once(self):
        module = _load_module()
        import random
        rng = random.Random(7)
        for trial in range(500):
            items = []
            # Up to four columns of ragged blocks, with stray headings, labels and page furniture thrown across them.
            # The later trials set the columns evenly, some closely, and give a column a heading above its first line
            # or a footnote under its last, set apart by a line and a half or more.
            tidy = trial >= 200
            edges = sorted(rng.sample(range(40, 700, 20), rng.randint(2, 5)))
            for index, (x0, x1) in enumerate(zip(edges, edges[1:])):
                top = rng.randint(60, 140)
                if tidy and rng.random() < 0.4:
                    items.append(_line(f'h{index}', x0, x1 - rng.choice((8, 60, 150)), top - rng.choice((4, 18, 24, 30, 50))))
                for line in range(rng.randint(0, 30)):
                    top += rng.choice((20, 20, 20, 20, 20, 20, 44) if tidy else (20, 20, 20, 34, 60))
                    items.append(_line(f'c{index}-{line}', x0 + (0 if tidy else rng.choice((0, 0, 6))),
                                       x1 - (rng.choice((2, 8, 8, 8, 8, 90)) if tidy else rng.choice((8, 8, 30, 90))), top))
                if tidy and rng.random() < 0.4:
                    items.append(_line(f'f{index}', x0, x1 - rng.choice((8, 60, 150)), top + 15 + rng.choice((8, 23, 24, 30, 50))))
            for extra in range(rng.randint(0, 2 if tidy else 6)):
                x0 = rng.randint(20, 500)
                items.append(_line(f'x{extra}', x0, x0 + rng.choice((25, 120, 400, 640)), rng.randint(20, 760), rng.choice((15, 15, 40))))
            for rtl in (False, True):
                regions = module.reading_regions([dict(item) for item in items], rtl)
                self.assertTrue(all(regions), trial)
                self.assertEqual(sorted(entry['text'] for region in regions for entry in region), sorted(item['text'] for item in items), trial)

    def test_coordinates_that_are_not_finite_keep_the_line_order(self):
        module = _load_module()
        items = self.column('left', 50, 330, 8) + self.column('right', 370, 650, 8) + [_line('Spanner', 40, 700, 0)]
        items[-1]['box'][1] = float('nan')
        self.assertEqual(len(module.reading_regions([{'box': item['box']} for item in items])), 1)
        self.assertEqual(len(module.assemble(items, False)[1].split()), 3 * 16 + 1)


if __name__ == '__main__':
    unittest.main()
