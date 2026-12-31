#!/usr/bin/env python3
"""Offline OCR for customer rasters and PDF pages (protocol docslurp-ocr@1).

Runs PaddleOCR PP-OCRv6 det + rec models through RapidOCR on onnxruntime (CPU).
This is the one fixed OCR program: the worker host and the isolation guest both
call it with the same arguments. It runs inside the isolation boundary and treats
every input byte as hostile.

Guarantees:
- No network. Sockets are disabled before any third-party import and every
    RapidOCR download entry point is replaced with a refusal. Models load only by
    explicit path after their size and sha256 match worker/ocr-models.json.
- The text-line orientation classifier (cls) is never loaded: it corrupts
    Korean/Arabic/Cyrillic lines.
- Rasters are capped (bytes, pixels, side length, frame count) before decode and
    downscaled to --max-long-edge before OCR (default 2000 px keeps RSS bounded).

Exit codes: 0 ok, 2 usage, 3 model refused (also self-test failure),
4 input refused, 5 internal error. Errors print one JSON line on stderr and
leave --output untouched; messages never contain customer bytes.

Usage:
    python3 -I docslurp_ocr.py --input PATH --kind image|pdf --output RESULT.json \\
            --models DIR --manifest worker/ocr-models.json --recognisers multi[,korean,...]
    python3 -I docslurp_ocr.py --self-test --models DIR --manifest worker/ocr-models.json
"""
import argparse
import bisect
import hashlib
import json
import math
import os
import re
import resource
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import time
import warnings

PROTOCOL = 'docslurp-ocr@1'
EXIT_USAGE = 2
EXIT_MODEL_REFUSED = 3
EXIT_INPUT_REFUSED = 4
EXIT_INTERNAL = 5

# Container formats Pillow may open. Everything else (EPS, PSD, ICO, PDF, SVG...)
# is refused before a decoder runs.
ALLOWED_IMAGE_FORMATS = ('PNG', 'JPEG', 'WEBP', 'TIFF', 'BMP', 'GIF')
MAX_SIDE = 30000
# Hard bound on how far we walk a multi-frame container (TIFF IFD chain, GIF),
# whatever --pages asks for. Walking is sequential, so this bounds the work.
MAX_FRAME_INDEX = 2048
# PDF pages are rendered one by one by number (pdftoppm -f/-l), never walked, so they are bounded by the
# document page cap instead (the ocr-result schema's frame bound).
MAX_PDF_PAGE = 100_000
# Most pages one --pages list may name (keeps argv and the job bounded; --max-frames caps the work).
MAX_PAGES_LISTED = 2048
MAX_TEXT_BYTES = 1024 * 1024
MAX_LINES = 20000
MAX_OUTPUT_BYTES = 64 * 1024 * 1024
MAX_MANIFEST_BYTES = 1024 * 1024
PDF_PAGE_TIMEOUT_S = 120
# RapidOCR's default: recognitions below this score are dropped from the text.
TEXT_SCORE = 0.5
# A page the orientation model calls upside down is read both ways. The half turn is kept only when the turned read
# holds this many characters at a confident mean, this many times the confidence-weighted characters of the unturned read, and a mean
# confidence higher by this much: an upright page in a script the model misjudges reads no better turned over.
UPSIDE_DOWN_MIN_CHARS = 20
UPSIDE_DOWN_MIN_GAIN = 1.5
UPSIDE_DOWN_MIN_MEAN_GAIN = 0.05
# The turned read must also be a confident one in its own right: two poor reads of a page no recogniser can read
# (a script without a bundled recogniser, a photograph) never justify a turn.
UPSIDE_DOWN_MIN_MEAN = 0.8
OCR_ORIENTATION_MODEL_SHA256 = 'af9a0a4f317ff0709ce752067807f819cb15d883f8ecad89f28df1c6ee2d9c92'
# Below this share of letters and digits (of the non-space characters read), a recogniser's read looks like the
# wrong script and the next recogniser in the plan is tried, whatever its confidence.
MIN_LETTER_SHARE = 0.5
# Never created and never read: RapidOCR needs a model_root_dir, but every
# model is passed by explicit path and the dict-download branch is refused.
UNUSED_MODEL_ROOT = '/nonexistent/docslurp-ocr-unused'

# Recogniser family -> (RapidOCR Rec.lang_type, model type). lang_type only
# selects RTL reordering (arabic) and the refused download route.
FAMILIES = {
    'multi': ('ch', 'small'),
    'korean': ('korean', 'mobile'),
    'eslav': ('eslav', 'mobile'),
    'arabic': ('arabic', 'mobile'),
    'devanagari': ('devanagari', 'mobile'),
    'greek': ('el', 'mobile'),
    'thai': ('th', 'mobile'),
}
RTL_FAMILIES = {'arabic'}


class Refusal(Exception):
    """A refusal reported as one JSON line on stderr with a fixed exit code."""

    def __init__(self, code, error, reason, **extra):
        super().__init__(reason)
        self.code = code
        self.payload = {'error': error, 'reason': reason, **extra}


class ModelRefused(Refusal):
    def __init__(self, reason, model=None):
        super().__init__(EXIT_MODEL_REFUSED, 'model-refused', reason, model=model)


class InputRefused(Refusal):
    def __init__(self, reason):
        super().__init__(EXIT_INPUT_REFUSED, 'input-refused', reason)


class UsageError(Refusal):
    def __init__(self, reason):
        super().__init__(EXIT_USAGE, 'usage', reason)


# --- network guard -----------------------------------------------------------

def _network_refused(*_args, **_kwargs):
    raise OSError('network disabled in docslurp-ocr')


class _NoSocket(socket.socket):
    """Subclassable stand-in (ssl subclasses socket.socket) that never opens."""

    def __init__(self, *_args, **_kwargs):
        _network_refused()


def install_network_guard():
    """Make sockets unusable for the rest of the process. Call before importing
    any third-party package so that nothing captures the real constructors."""
    os.environ['HF_HUB_OFFLINE'] = '1'
    os.environ['NO_PROXY'] = '*'
    os.environ['no_proxy'] = '*'
    for name in ('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'):
        os.environ.pop(name, None)
    import _socket
    socket.socket = _NoSocket
    socket.SocketType = _NoSocket
    _socket.socket = _NoSocket
    for name in ('create_connection', 'create_server', 'getaddrinfo', 'gethostbyname',
                              'gethostbyname_ex', 'gethostbyaddr', 'fromfd', 'socketpair'):
        if hasattr(socket, name):
            setattr(socket, name, _network_refused)
    for name in ('getaddrinfo', 'gethostbyname', 'gethostbyname_ex', 'gethostbyaddr'):
        if hasattr(_socket, name):
            setattr(_socket, name, _network_refused)


def _download_refused(*_args, **_kwargs):
    raise ModelRefused('download-attempted')


def import_ocr_runtime(threads=1):
    """Import numpy/Pillow/onnxruntime/RapidOCR with the network guard in place
    and every RapidOCR download path replaced by a refusal. Returns a namespace."""
    install_network_guard()
    os.environ['OMP_NUM_THREADS'] = str(threads)
    os.environ['OPENBLAS_NUM_THREADS'] = '1'
    import numpy as np
    import onnxruntime
    from PIL import Image, ImageFile, ImageSequence
    import rapidocr
    from rapidocr import RapidOCR
    from rapidocr.utils import download_file, download_models
    from rapidocr.utils.process_img import map_boxes_to_original
    from rapidocr.utils.typings import EngineType, LangRec, ModelType, OCRVersion
    import rapidocr.main as rapidocr_main
    from rapidocr.main import RapidOCRError
    from rapidocr.ch_ppocr_rec import TextRecInput
    # Every engine (onnxruntime, openvino, paddle, torch, mnn) and the rec dict
    # fallback route through DownloadFile; patch the class, not a module copy.
    download_file.DownloadFile.run = classmethod(_download_refused)
    download_file.DownloadFile._make_http_request = classmethod(_download_refused)
    download_models.download_models = _download_refused
    rapidocr_main.download_models = _download_refused
    try:
        import requests
        requests.get = requests.post = requests.request = _download_refused
        requests.Session.request = _download_refused
    except ImportError:
        pass
    version = getattr(rapidocr, '__version__', None)
    if version is None:
        from rapidocr._version import __version__ as version
    return argparse.Namespace(
        np=np, ort=onnxruntime, Image=Image, ImageFile=ImageFile, ImageSequence=ImageSequence,
        RapidOCR=RapidOCR, RapidOCRError=RapidOCRError, TextRecInput=TextRecInput, map_boxes_to_original=map_boxes_to_original, EngineType=EngineType,
        LangRec=LangRec, ModelType=ModelType, OCRVersion=OCRVersion,
        rapidocr_version=version, download_file=download_file)


# --- manifest and model verification -----------------------------------------

_HEX64 = re.compile(r'^[0-9a-f]{64}$')
_MODEL_ID = re.compile(r'^[a-z0-9][a-z0-9.-]{0,63}$')
_MODEL_FILE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.onnx$')


def _regular_file_or_none(path):
    try:
        st = os.lstat(path)
    except OSError:
        return None
    return st if stat.S_ISREG(st.st_mode) else None


def load_manifest(path):
    st = _regular_file_or_none(path)
    if st is None or st.st_size > MAX_MANIFEST_BYTES:
        raise ModelRefused('manifest-unreadable')
    try:
        with open(path, 'rb') as handle:
            data = json.loads(handle.read(MAX_MANIFEST_BYTES + 1))
    except (OSError, ValueError):
        raise ModelRefused('manifest-unreadable') from None
    try:
        if data['schemaVersion'] != 1 or data['engine']['name'] != 'rapidocr':
            raise ModelRefused('manifest-invalid')
        if not isinstance(data['engine']['version'], str):
            raise ModelRefused('manifest-invalid')
        det, recs, ids = None, {}, set()
        for entry in data['models']:
            ok = (
                isinstance(entry['id'], str) and _MODEL_ID.match(entry['id'])
                and entry['id'] not in ids
                and isinstance(entry['file'], str) and _MODEL_FILE.match(entry['file'])
                and isinstance(entry['sha256'], str) and _HEX64.match(entry['sha256'])
                and isinstance(entry['bytes'], int) and 0 < entry['bytes'] <= 512 * 1024 * 1024
                and entry['ocrVersion'] in ('PP-OCRv5', 'PP-OCRv6')
            )
            if not ok:
                raise ModelRefused('manifest-invalid', entry.get('id') if isinstance(entry, dict) else None)
            ids.add(entry['id'])
            if entry['role'] == 'det' and entry['family'] is None and det is None:
                det = entry
            elif entry['role'] == 'rec' and entry['family'] in FAMILIES and entry['family'] not in recs:
                recs[entry['family']] = entry
            else:
                raise ModelRefused('manifest-invalid', entry['id'])
        if det is None:
            raise ModelRefused('manifest-invalid')
    except (KeyError, TypeError, AttributeError):
        raise ModelRefused('manifest-invalid') from None
    return {'engine': data['engine'], 'det': det, 'recs': recs}


class VerifiedModel:
    """A model file whose bytes matched the manifest. The verified descriptor is
    kept open and handed to onnxruntime as /proc/self/fd/N, so a path swapped
    after verification cannot be loaded instead."""

    def __init__(self, entry, fd, path):
        self.entry = entry
        self.fd = fd
        proc_path = f'/proc/self/fd/{fd}'
        self.load_path = proc_path if os.path.exists(proc_path) else path


def verify_model(models_dir, entry):
    path = os.path.join(models_dir, entry['file'])
    model_id = entry['id']
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        raise ModelRefused('missing', model_id) from None
    except OSError:
        raise ModelRefused('unreadable', model_id) from None
    if not stat.S_ISREG(st.st_mode):
        raise ModelRefused('not-regular-file', model_id)
    if st.st_size != entry['bytes']:
        raise ModelRefused('size-mismatch', model_id)
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError:
        raise ModelRefused('unreadable', model_id) from None
    fst = os.fstat(fd)
    if (fst.st_dev, fst.st_ino) != (st.st_dev, st.st_ino) or fst.st_size != entry['bytes']:
        os.close(fd)
        raise ModelRefused('changed-during-verify', model_id)
    digest = hashlib.sha256()
    while True:
        chunk = os.read(fd, 1 << 20)
        if not chunk:
            break
        digest.update(chunk)
    if digest.hexdigest() != entry['sha256']:
        os.close(fd)
        raise ModelRefused('sha256-mismatch', model_id)
    os.lseek(fd, 0, os.SEEK_SET)
    return VerifiedModel(entry, fd, path)


def rtl_available():
    try:
        from bidi.algorithm import get_display  # noqa: F401
    except ImportError:
        return False
    return True


# --- OCR engines --------------------------------------------------------------

class OcrEngines:
    """One RapidOCR instance per recogniser family, built lazily. Detection runs
    once per frame on the first engine; other families only run recognition on
    the same crops, so their det sessions are never loaded."""

    def __init__(self, rt, det, recs, threads, max_long_edge):
        self.rt = rt
        self.det = det
        self.recs = recs
        self.threads = threads
        self.max_long_edge = max_long_edge
        self.engines = {}
        self.det_engine = None
        self.used = [det.entry]

    def params(self, family):
        rt, rec = self.rt, self.recs[family]
        lang, model_type = FAMILIES[family]
        return {
            'Global.use_det': True,
            'Global.use_cls': False,
            'Global.use_rec': True,
            'Global.text_score': TEXT_SCORE,
            'Global.max_side_len': self.max_long_edge,
            'Global.log_level': 'warning',
            'Global.model_root_dir': UNUSED_MODEL_ROOT,
            'Det.engine_type': rt.EngineType.ONNXRUNTIME,
            'Det.ocr_version': rt.OCRVersion(self.det.entry['ocrVersion']),
            'Det.model_type': rt.ModelType.SMALL,
            'Det.model_path': self.det.load_path,
            'Rec.engine_type': rt.EngineType.ONNXRUNTIME,
            'Rec.ocr_version': rt.OCRVersion(rec.entry['ocrVersion']),
            'Rec.model_type': rt.ModelType(model_type),
            'Rec.lang_type': rt.LangRec(lang),
            'Rec.model_path': rec.load_path,
            # Never used (cls stays off); point it at nothing loadable.
            'Cls.model_path': UNUSED_MODEL_ROOT + '/cls.onnx',
            'EngineConfig.onnxruntime.intra_op_num_threads': self.threads,
            'EngineConfig.onnxruntime.inter_op_num_threads': 1,
        }

    def engine(self, family):
        if family in self.engines:
            return self.engines[family]
        rec = self.recs[family]
        try:
            engine = self.rt.RapidOCR(params=self.params(family))
            if engine.cfg.Global.use_cls or engine.use_cls:
                raise ModelRefused('cls-enabled', rec.entry['id'])
            # Load the recogniser now so a model without an embedded character list
            # is refused here (its dict-download fallback raises ModelRefused).
            text_rec = engine._load_rec_model()
        except ModelRefused as error:
            if error.payload['reason'] == 'download-attempted':
                raise ModelRefused('dict-missing', rec.entry['id']) from None
            raise
        except Exception:
            raise ModelRefused('engine-load-failed', rec.entry['id']) from None
        if not text_rec.session.have_key():
            raise ModelRefused('dict-missing', rec.entry['id'])
        if engine.text_cls is not None:
            raise ModelRefused('cls-loaded', rec.entry['id'])
        self.engines[family] = engine
        self.used.append(rec.entry)
        if self.det_engine is None:
            self.det_engine = engine
        return engine

    def detect(self, bgr, first_family):
        """Returns (crops, boxes as Nx4x2 in frame coordinates) or ([], None)."""
        engine = self.det_engine or self.engine(first_family)
        img, op_record = engine.preprocess_img(bgr)
        try:
            crops, det_res = engine.detect_and_crop(img, op_record)
        except self.rt.RapidOCRError:  # raised when nothing is detected
            return [], None
        if not crops:
            return [], None
        boxes = self.rt.map_boxes_to_original(
            self.rt.np.array(det_res.boxes, dtype='float32'), op_record, bgr.shape[0], bgr.shape[1])
        return crops, boxes

    def recognise(self, family, crops):
        text_rec = self.engine(family).text_rec
        result = text_rec(self.rt.TextRecInput(img=crops, return_word_box=False))
        return list(result.txts or ()), [float(s) for s in (result.scores or ())]


# --- text assembly ------------------------------------------------------------

def _spaceless(ch):
    code = ord(ch)
    return (
        0x0E00 <= code <= 0x0E7F  # Thai
        or 0x3000 <= code <= 0x30FF  # CJK punctuation, Hiragana, Katakana
        or 0x31F0 <= code <= 0x31FF
        or 0x3400 <= code <= 0x4DBF
        or 0x4E00 <= code <= 0x9FFF
        or 0xF900 <= code <= 0xFAFF
        or 0xFF00 <= code <= 0xFFEF  # full-width forms
        or 0x20000 <= code <= 0x3FFFF
    )


def _join(left, right):
    if not left:
        return right
    if left[-1].isspace() or (right and right[0].isspace()):
        return left + right
    if right and _spaceless(left[-1]) and _spaceless(right[0]):
        return left + right
    return left + ' ' + right


# Text lines tilted less than this are read as level (the boxes group as they are: under a degree, a line drifts less
# than the grouping tolerance); more than SKEW_MAX_DEGREES is not a tilt but rotated text (a vertical label), which never
# sets the page's angle.
SKEW_MIN_DEGREES = 1.0
SKEW_MAX_DEGREES = 20.0
# The page's tilt is read from boxes at least this many times wider than tall (a word's top edge is a short baseline).
SKEW_MIN_ASPECT = 2.0
# A tilt needs this many such boxes, agreeing to within SKEW_MAX_SPREAD degrees between their quartiles: a photo taken at
# an angle tilts every line alike, while math, italics and figure labels on a level page give scattered angles.
SKEW_MIN_BOXES = 8
SKEW_MAX_SPREAD = 1.5


def _quad_angle(quad):
    """Angle in degrees of a detected box's top edge (its first two corners), with its width and height, or None."""
    try:
        (x0, y0), (x1, y1), (x2, y2), (x3, y3) = [(float(p[0]), float(p[1])) for p in quad]
    except (TypeError, ValueError):
        return None
    width = math.hypot(x1 - x0, y1 - y0)
    height = (math.hypot(x3 - x0, y3 - y0) + math.hypot(x2 - x1, y2 - y1)) / 2
    if width <= 0 or height <= 0:
        return None
    return math.degrees(math.atan2(y1 - y0, x1 - x0)), width, height


def _level_points(quad):
    """A detected box's four corners as finite floats, or None when the quad is malformed."""
    try:
        points = [(float(p[0]), float(p[1])) for p in quad]
    except (TypeError, ValueError, IndexError):
        return None
    if len(points) != 4 or not all(math.isfinite(v) for point in points for v in point):
        return None
    return points


def page_skew(items):
    """The page's text tilt in degrees (median top-edge angle of wide detected boxes), or 0.0 when the text reads level,
    too few boxes say, they are not most of the page's boxes, any box lacks a usable quad, or the boxes disagree with any
    tilt (rotated labels, math)."""
    angles = []
    for item in items:
        quad = item.get('quad')
        # Every box is turned back by the tilt, so every box needs its corners: otherwise the page reads as level.
        if quad is None or _level_points(quad) is None:
            return 0.0
        measured = _quad_angle(quad)
        if measured is None:
            continue
        angle, width, height = measured
        if width >= SKEW_MIN_ASPECT * height and abs(angle) <= SKEW_MAX_DEGREES:
            angles.append(angle)
    # Tilted boxes must be most of the page's boxes (a tilted inset on a level page does not turn the page).
    if len(angles) < SKEW_MIN_BOXES or 2 * len(angles) < len(items):
        return 0.0
    angles.sort()
    count = len(angles)
    if angles[(3 * count) // 4] - angles[count // 4] > SKEW_MAX_SPREAD:
        return 0.0
    median = angles[count // 2]
    return median if abs(median) >= SKEW_MIN_DEGREES else 0.0


def _placement(item, cos, sin):
    """An item's horizontal sort key, vertical centre, height and box in the level frame (the page turned back by its
    skew). A level page keeps the upright box: its left edge orders a line, as it always has."""
    points = _level_points(item['quad']) if sin != 0.0 and item.get('quad') is not None else None
    if points is None:
        x0, y0, x1, y1 = item['box']
        return x0, (y0 + y1) / 2, max(1.0, y1 - y0), [x0, y0, x1, y1]
    level = [(x * cos + y * sin, -x * sin + y * cos) for x, y in points]
    cx = sum(p[0] for p in level) / len(level)
    cy = sum(p[1] for p in level) / len(level)
    xs, ys = [p[0] for p in level], [p[1] for p in level]
    height = max(1.0, max(ys) - min(ys))
    return cx, cy, height, [min(xs), min(ys), max(xs), max(ys)]


def _read_lines(placed, rtl, skew):
    """One region's boxes as visual lines: top-to-bottom by centre, merged when centres sit within half a line height,
    each line left-to-right (right-to-left for RTL). Returns (lines, text); a vertical gap above ~0.8 line heights
    starts a new paragraph."""
    placed = sorted(placed, key=lambda it: (it['cy'], it['cx']))
    rows = []
    for entry in placed:
        cy, height = entry['cy'], entry['height']
        row = rows[-1] if rows else None
        if row is not None and abs(cy - row['cy']) <= 0.5 * min(height, row['height']):
            row['items'].append(entry)
            count = len(row['items'])
            row['cy'] += (cy - row['cy']) / count
            row['height'] += (height - row['height']) / count
            row['top'] = min(row['top'], cy - height / 2)
            row['bottom'] = max(row['bottom'], cy + height / 2)
        else:
            rows.append({'cy': cy, 'height': height, 'items': [entry], 'top': cy - height / 2, 'bottom': cy + height / 2})
    lines = []
    for row in rows:
        members = [entry['item'] for entry in sorted(row['items'], key=lambda entry: entry['cx'], reverse=rtl)]
        text = ''
        for member in members:
            text = _join(text, member['text'])
        lines.append({
            'text': text,
            'confidence': round(sum(m['confidence'] for m in members) / len(members), 4),
            'box': [
                min(m['box'][0] for m in members), min(m['box'][1] for m in members),
                max(m['box'][2] for m in members), max(m['box'][3] for m in members),
            ],
        })
    # Paragraph gaps are measured in the level frame (on a tilted page the upright boxes of neighbouring lines overlap).
    extents = [(row['top'], row['bottom']) for row in rows] if skew else [(line['box'][1], line['box'][3]) for line in lines]
    heights = sorted(bottom - top for top, bottom in extents)
    median_height = max(1, heights[len(heights) // 2])
    parts = []
    for index, line in enumerate(lines):
        if index:
            gap = extents[index][0] - extents[index - 1][1]
            parts.append('\n\n' if gap > 0.8 * median_height else '\n')
        parts.append(line['text'])
    return lines, ''.join(parts)


# --- column reading order -------------------------------------------------------
# Boxes are grouped into reading regions before they are grouped into lines: a page of parallel columns (a two-page
# spread, a newsletter, a three-column notice) reads each column top to bottom instead of interleaving the columns line
# by line. Every distance is measured in the page's median box height, so nothing depends on resolution, language or
# document. A page with no accepted gutter stays one region and reads exactly as before.
COLUMN_MIN_BOXES = 4         # a column holds at least this many boxes
COLUMN_MIN_ASPECT = 6.0      # a column's median box is at least this many heights wide: prose lines, not table cells
COLUMN_MAX_SHORT = 0.4       # at most this share of a column's boxes is shorter than COLUMN_SHORT_WIDTH heights
COLUMN_SHORT_WIDTH = 3.0
GUTTER_MIN_WIDTH = 0.7       # a gutter is at least this many heights wide
GUTTER_MAX_CROSSING = 0.08   # share of boxes that may cross a gutter (full-width headings); they split the region in bands
ROW_GAP = 0.6                # a vertical gap this many heights tall across every column is a row boundary
ROW_MIN_BOUNDARIES = 2       # this many row boundaries make candidate columns a grid of rows (a table): read row by row
BAND_GAP = 3.0               # a full-width vertical gap this many heights tall separates independent bands
GUTTER_TRIM = 0.25           # closely set columns: each side of a box is drawn in by this many heights (detection pads boxes)
JUSTIFIED_SLACK = 1.0        # a line ends at a gutter when it stops within this many heights of it
GRID_MIN_SHARED = 0.5        # in a grid, the row boundaries are at least this share of the breaks the busiest column has
GRID_MIN_ALIGNED = 0.75      # in a grid, the cells of at least this share of the rows start or centre on the same line
GRID_ALIGN = 0.5             # cells start (or centre) on the same line when they are within this many heights
APART_GAP = 1.5              # a full-width gap this many heights tall sets a block or a running header or footer apart
EDGE_LEVEL = 2.0             # columns start (or end) level when their first (last) lines are within this many heights
FORM_MIN_PARAGRAPH = 12      # a paragraph beside a form holds at least this many lines,
FORM_MIN_ASPECT = 12.0       # each at least this many heights wide at the median
FORM_ALIGN = 0.2             # a field sits on a paragraph line when their centres are within this many heights
FORM_MAX_ALIGNED = 0.5       # a form reads apart from a paragraph when at most this share of its fields sits on its lines
ORDER_MAX_DEPTH = 6
# Past this many boxes a page keeps the line-by-line order: the gutter search is quadratic in the boxes allowed to cross.
ORDER_MAX_BOXES = 4000


def _extent(entry, trim):
    """A box's left and right edges drawn in by `trim` on each side (to its centre when it is narrower than that)."""
    x0, x1 = entry['box'][0] + trim, entry['box'][2] - trim
    return (x0, x1) if x0 <= x1 else ((x0 + x1) / 2,) * 2


def _gutters(entries, crossing, height, trim=0.0):
    """Gutter cores: in each stretch of x covered by at most `crossing` boxes, the widest part at the lowest coverage
    that is at least GUTTER_MIN_WIDTH heights wide, kept when COLUMN_MIN_BOXES boxes lie wholly on each side of it.
    Boxes count with their sides drawn in by `trim`."""
    events = []
    extents = [_extent(entry, trim) for entry in entries]
    for x0, x1 in extents:
        events.append((x0, 1))
        events.append((x1, -1))
    events.sort(key=lambda event: (event[0], -event[1]))
    lefts = sorted(x0 for x0, _ in extents)
    rights = sorted(x1 for _, x1 in extents)
    segments = []
    cover = 0
    for index, (x, delta) in enumerate(events[:-1]):
        cover += delta
        following = events[index + 1][0]
        if following > x:
            segments.append((x, following, cover))
    gutters = []
    index = 0
    while index < len(segments):
        if segments[index][2] > crossing:
            index += 1
            continue
        end = index
        while end < len(segments) and segments[end][2] <= crossing:
            end += 1
        group = segments[index:end]
        index = end
        best = None
        for level in sorted({segment[2] for segment in group}):
            current = None
            for start, stop, covered in group + [(None, None, crossing + 1)]:
                if covered <= level:
                    current = (current[0], stop) if current else (start, stop)
                    continue
                if current and current[1] - current[0] >= GUTTER_MIN_WIDTH * height and (
                        best is None or current[1] - current[0] > best[1] - best[0]):
                    best = current
                current = None
            if best:
                break
        if not best:
            continue
        left, right = best
        if (bisect.bisect_right(rights, left) >= COLUMN_MIN_BOXES
                and len(lefts) - bisect.bisect_left(lefts, right) >= COLUMN_MIN_BOXES):
            gutters.append(best)
    return gutters


def _median(values):
    ordered = sorted(values)
    count = len(ordered)
    return ordered[count // 2] if count % 2 else (ordered[count // 2 - 1] + ordered[count // 2]) / 2


def _is_prose(column, height):
    """Whether a column's boxes are lines of running text: wide at the median, with few short ones."""
    widths = [entry['box'][2] - entry['box'][0] for entry in column]
    return (_median(widths) >= COLUMN_MIN_ASPECT * height
            and sum(width < COLUMN_SHORT_WIDTH * height for width in widths) <= COLUMN_MAX_SHORT * len(widths))


def _columns(entries, height, crossing, narrow=False, rtl=False):
    """(columns left to right, boxes crossing a gutter) when the region splits into prose columns, else None.

    `narrow` looks for the gutters of closely set columns, which padded boxes all but close and marks in the gutter
    (line numbers) cover: gutters are sought among the lines only (short boxes fall to the nearer column), with each
    box's sides drawn in. Such a gutter is trusted only between justified columns: most lines of the column before it
    end at it, as running text does and a table's cells do not."""
    trim = GUTTER_TRIM * height if narrow else 0.0
    lines = [entry for entry in entries if entry['box'][2] - entry['box'][0] >= COLUMN_SHORT_WIDTH * height] if narrow else entries
    gutters = _gutters(lines, min(crossing, int(GUTTER_MAX_CROSSING * len(lines))), height, trim) if lines else []
    if not gutters:
        return None
    # Gutters are disjoint and in x order: a box crosses one when the first gutter starting right of its left edge ends
    # before its right edge.
    starts = [left for left, _ in gutters]
    cuts = [(left + right) / 2 for left, right in gutters]
    spanning = []
    columns = [[] for _ in range(len(cuts) + 1)]
    for entry in entries:
        x0, x1 = _extent(entry, trim)
        first = bisect.bisect_right(starts, x0)
        if first < len(gutters) and gutters[first][1] < x1 and (not narrow or entry['box'][2] - entry['box'][0] >= COLUMN_SHORT_WIDTH * height):
            spanning.append(entry)
        else:
            columns[bisect.bisect_left(cuts, (x0 + x1) / 2)].append(entry)
    if narrow:
        if not all(columns):
            return None
        for index, (left, right) in enumerate(gutters):
            # The ragged side of the column that ends at the gutter (the one that starts at it, right to left).
            ends = [right - _extent(entry, trim)[0] if rtl else _extent(entry, trim)[1] - left
                    for entry in columns[index + 1 if rtl else index] if entry['box'][2] - entry['box'][0] >= COLUMN_SHORT_WIDTH * height]
            if 2 * sum(-JUSTIFIED_SLACK * height <= end for end in ends) < len(ends) or not ends:
                return None
        # Justified columns set on one baseline grid pair line for line, and so do a closely set table's rows. Text
        # justified in every column also fills the last one (the first, right to left), whose far side no gutter
        # checks: when every line pairs across the gutters and most lines of that column stop short of its far edge,
        # the cells are ragged (a table's), and the rows stay rows.
        wide = [[entry for entry in column if entry['box'][2] - entry['box'][0] >= COLUMN_SHORT_WIDTH * height] for column in columns]
        if all(wide) and _lines_pair(wide, height):
            last = wide[0 if rtl else -1]
            edge = min(entry['box'][0] for entry in last) if rtl else max(entry['box'][2] for entry in last)
            reach = sum(abs(edge - entry['box'][0 if rtl else 2]) <= JUSTIFIED_SLACK * height for entry in last)
            if 2 * reach < len(last):
                return None
    # A gutter next to an empty column (one only crossing boxes sat beside) is no gutter.
    columns = [column for column in columns if column]
    if len(columns) < 2:
        return None
    if any(len(column) < COLUMN_MIN_BOXES for column in columns):
        return None
    prose = [_is_prose(column, height) for column in columns]
    if not all(prose):
        # A form (short labels and fields) beside a paragraph reads apart from it only on clear evidence: one clean
        # division, a long dense paragraph, and fields that sit off the paragraph's lines. Labels that sit on the lines
        # they label (a numbered list, a glossary, a list of references with hanging numbers) stay with those lines.
        if spanning:
            return None
        if len(columns) == 2 and sum(prose) == 1:
            paragraph = columns[prose.index(True)]
            fields = columns[prose.index(False)]
        elif len(columns) == 3 and not prose[1] and prose[0] and prose[2]:
            # A label column and its sparse amounts belong together. Only the much longer, denser paragraph on the
            # other side is read apart.
            left, middle, right = columns
            paragraph, labels = sorted((left, right), key=len, reverse=True)
            if len(paragraph) < 1.5 * len(labels) or len(middle) > (len(paragraph) + 1) // 2:
                return None
            fields = labels + middle
            columns = [paragraph, fields] if paragraph is left else [fields, paragraph]
        else:
            return None
        if len(paragraph) < FORM_MIN_PARAGRAPH or _median([e['box'][2] - e['box'][0] for e in paragraph]) < FORM_MIN_ASPECT * height:
            return None
        lines = sorted(_centre_y(entry) for entry in paragraph)
        on_a_line = 0
        for entry in fields:
            centre = _centre_y(entry)
            at = bisect.bisect_left(lines, centre - FORM_ALIGN * height)
            on_a_line += at < len(lines) and lines[at] <= centre + FORM_ALIGN * height
        if on_a_line > FORM_MAX_ALIGNED * len(fields):
            return None
    return columns, spanning


def _split_at_gaps(entries, gap):
    """The entries in top-to-bottom bands separated by full-width vertical gaps of at least `gap`."""
    ordered = sorted(entries, key=lambda entry: entry['box'][1])
    bands = [[ordered[0]]]
    bottom = ordered[0]['box'][3]
    for entry in ordered[1:]:
        if entry['box'][1] - bottom >= gap:
            bands.append([])
        bands[-1].append(entry)
        bottom = max(bottom, entry['box'][3])
    return bands


def _centre_y(entry):
    return (entry['box'][1] + entry['box'][3]) / 2


def _assign_to_rows(entries, rows):
    """Every entry of a region (crossing boxes included) in the row whose vertical extent is nearest its centre (the
    upper row when two are as near). `rows` come from _split_at_gaps: top to bottom, with a gap between neighbours, so
    the nearest row is the last one starting at or above the centre, or the one after it."""
    tops = [min(entry['box'][1] for entry in row) for row in rows]
    bottoms = [max(entry['box'][3] for entry in row) for row in rows]
    assigned = [[] for _ in rows]
    for entry in entries:
        centre = _centre_y(entry)
        at = max(0, bisect.bisect_right(tops, centre) - 1)
        if centre > bottoms[at] and at + 1 < len(rows) and tops[at + 1] - centre < centre - bottoms[at]:
            at += 1
        assigned[at].append(entry)
    return [row for row in assigned if row]


def _flatten(parts):
    return [region for part in parts for region in part]


def _column_index(columns):
    """Each box's column, by the box's identity."""
    return {id(entry): index for index, column in enumerate(columns) for entry in column}


def _is_grid(columns, rows, height, column_of=None):
    """Whether candidate columns are a table's columns: `rows` are their boxes split at the gaps that cross every column
    at once. A table breaks where its rows do and nowhere else, and each row's cells start (or centre) on one line.
    Columns of running text that merely pause together a few times break more often on their own and fall out of line:
    they read one after another."""
    boundaries = len(rows) - 1
    if boundaries < ROW_MIN_BOUNDARIES:
        return False
    if boundaries < GRID_MIN_SHARED * max(len(_split_at_gaps(column, ROW_GAP * height)) - 1 for column in columns):
        return False
    if column_of is None:
        column_of = _column_index(columns)
    shared = aligned = 0
    for row in rows:
        cells = {}
        for entry in row:
            top, bottom = cells.get(column_of[id(entry)], (entry['box'][1], entry['box'][3]))
            cells[column_of[id(entry)]] = (min(top, entry['box'][1]), max(bottom, entry['box'][3]))
        if len(cells) < 2:
            continue
        shared += 1
        tops = [top for top, _ in cells.values()]
        centres = [(top + bottom) / 2 for top, bottom in cells.values()]
        aligned += min(max(tops) - min(tops), max(centres) - min(centres)) <= GRID_ALIGN * height
    return aligned >= GRID_MIN_ALIGNED * shared


def _row_cells(row, column_of, rtl):
    """A grid row as (crossing boxes above its cells, its cells in reading order, crossing boxes below or among them),
    or None when one column fills the row. `column_of` is the region's _column_index, built once for all its rows."""
    cells, crossing = {}, []
    for entry in row:
        if id(entry) in column_of:
            cells.setdefault(column_of[id(entry)], []).append(entry)
        else:
            crossing.append(entry)
    if len(cells) < 2:
        return None
    top = min(entry['box'][1] for cell in cells.values() for entry in cell)
    above = [entry for entry in crossing if _centre_y(entry) < top]
    below = [entry for entry in crossing if _centre_y(entry) >= top]
    return above, [cells[index] for index in sorted(cells, reverse=rtl)], below


def _lines_pair(cells, height):
    """Whether every box of every cell has a box on its line (centres within GRID_ALIGN heights) in every other cell."""
    centres = [sorted(_centre_y(entry) for entry in cell) for cell in cells]
    for index, own in enumerate(centres):
        for other in centres[:index] + centres[index + 1:]:
            for centre in own:
                at = bisect.bisect_left(other, centre - GRID_ALIGN * height)
                if at == len(other) or other[at] > centre + GRID_ALIGN * height:
                    return False
    return True


def _is_line(entries):
    """Whether the boxes sit on one visual line: together no taller than one and a half times the tallest of them."""
    top = min(entry['box'][1] for entry in entries)
    bottom = max(entry['box'][3] for entry in entries)
    return bottom - top <= 1.5 * max(entry['box'][3] - entry['box'][1] for entry in entries)


def _is_furniture(strip, columns, column_of, height, foot):
    """Whether a line set apart at the page's top (its foot, with `foot`) belongs to the page and not to one column. It
    does when it reaches more than one column (it crosses a gutter, or its pieces sit over different columns), or when
    the columns start (end) level: the column it sits over begins (stops) within EDGE_LEVEL heights of the first
    (last) other column. Over a column that starts higher (under one that runs longer) than every other, it is that
    column's own line: a heading, a footnote."""
    over = {column_of.get(id(entry)) for entry in strip}
    if len(over) != 1 or None in over:
        return True
    own = over.pop()
    mine = {id(entry) for entry in strip}
    edges = {}
    for index, column in enumerate(columns):
        rest = [entry['box'][3 if foot else 1] for entry in column if id(entry) not in mine]
        if rest:
            edges[index] = max(rest) if foot else min(rest)
    if own not in edges or len(edges) < 2:
        return True
    others = [edge for index, edge in edges.items() if index != own]
    lead = edges[own] - max(others) if foot else min(others) - edges[own]
    return lead <= EDGE_LEVEL * height


def _edge_strips(entries, height, columns):
    """(top line or None, body, bottom line or None): a single line set apart from everything else on the page by a
    full-width gap, at its top or its foot (a running header, a footer, a page number). It reads in place, before or
    after the columns, instead of opening or closing whichever column it happens to sit above or below. A line that
    belongs to one of `columns` (see _is_furniture) stays in the body, and reads with its column."""
    bands = _split_at_gaps(entries, APART_GAP * height)
    column_of = _column_index(columns) if len(bands) > 1 else {}
    top = bands[0] if len(bands) > 1 and _is_line(bands[0]) and _is_furniture(bands[0], columns, column_of, height, False) else None
    bottom = (bands[-1] if len(bands) > (2 if top else 1) and _is_line(bands[-1])
              and _is_furniture(bands[-1], columns, column_of, height, True) else None)
    body = [entry for band in bands[(1 if top else 0):(len(bands) - 1 if bottom else len(bands))] for entry in band]
    return top, body, bottom


def _column_groups(columns, spanning):
    """Neighbouring columns joined by a box that crosses the gutter between them, as lists of column indexes left to
    right. A box crossing one gutter says nothing about the columns beyond the next gutter."""
    extents = [(min(entry['box'][0] for entry in column), max(entry['box'][2] for entry in column)) for column in columns]
    joined = [False] * (len(columns) - 1)
    for entry in spanning:
        touched = [index for index, (left, right) in enumerate(extents) if entry['box'][0] < right and entry['box'][2] > left]
        if len(touched) < 2:
            return [list(range(len(columns)))]   # a crossing box that cannot be placed joins every column, as before
        for index in range(touched[0], touched[-1]):
            joined[index] = True
    groups = [[0]]
    for index, together in enumerate(joined):
        if together:
            groups[-1].append(index + 1)
        else:
            groups.append([index + 1])
    return groups


def _band_regions(band, column_of, rtl, height, depth):
    """A band between crossing boxes in reading order. The band is searched afresh (it may hold a table, or finer
    columns). Where that leaves boxes of several of the region's columns in one region, the columns the whole region
    already showed (`column_of`, numbered left to right) still stand, provided each holds running text there and
    they are not a table's rows."""
    regions = []
    for region in reading_regions(band, rtl, height, depth + 1):
        parts = {}
        for entry in region:
            parts.setdefault(column_of[id(entry)], []).append(entry)
        parts = [parts[index] for index in sorted(parts, reverse=rtl)]   # columns in reading order
        if (len(parts) < 2 or any(len(part) < COLUMN_MIN_BOXES or not _is_prose(part, height) for part in parts)
                or _is_grid(parts, _split_at_gaps(region, ROW_GAP * height), height)):
            regions.append(region)
        else:
            regions += _flatten(reading_regions(part, rtl, height, depth + 1) for part in parts)
    return regions


def reading_regions(entries, rtl=False, height=None, depth=0, paired_stay_rows=False):
    """The page's boxes as a list of regions in reading order; each region is then read line by line. `entries` carry a
    level-frame 'box' [x0, y0, x1, y1]. Columns read left to right (right to left for RTL scripts). With
    `paired_stay_rows`, columns whose lines all pair up across the gutter stay one region (they may be a table's rows)."""
    if len(entries) < 2 * COLUMN_MIN_BOXES or depth > ORDER_MAX_DEPTH or len(entries) > ORDER_MAX_BOXES:
        return [entries] if entries else []
    if depth == 0 and not all(math.isfinite(v) for entry in entries for v in entry['box']):
        return [entries]   # coordinates that cannot be compared keep the line-by-line order
    if height is None:
        height = max(1.0, _median([entry['box'][3] - entry['box'][1] for entry in entries]))
    # Bands separated by a wide full-width gap first: a grid of panels reads row by row.
    bands = _split_at_gaps(entries, BAND_GAP * height)
    if len(bands) > 1:
        parts = [reading_regions(band, rtl, height, depth + 1) for band in bands]
        if any(len(part) > 1 for part in parts):
            return _flatten(parts)
    crossing = int(GUTTER_MAX_CROSSING * len(entries))
    found = _columns(entries, height, 0)
    if found is None and crossing:
        found = _columns(entries, height, crossing)
    if found is None:
        found = _columns(entries, height, crossing, True, rtl)
    if found is None:
        # No columns across the whole region: a block set apart by a smaller gap (a table over two columns, a figure
        # and its paragraph under a heading) may still hold some. The split is kept only when it finds them, and never
        # for columns that could as well be a table's rows.
        bands = _split_at_gaps(entries, APART_GAP * height)
        if len(bands) > 1:
            parts = [reading_regions(band, rtl, height, depth + 1, True) for band in bands]
            if any(len(part) > 1 for part in parts):
                return _flatten(parts)
        return [entries]
    columns, spanning = found
    if paired_stay_rows and _lines_pair(columns, height):
        return [entries]
    inside = [entry for column in columns for entry in column]
    rows = _split_at_gaps(inside, ROW_GAP * height)
    column_of = _column_index(columns)
    grid = _is_grid(columns, rows, height, column_of)
    # More boxes cross the gutters than one gutter may be crossed by: the columns do not run the length of the region (a
    # page of panels, each with its own columns). Where the columns pause together, each part is searched on its own.
    panels = not grid and len(rows) > 1 and len(spanning) > crossing
    if grid or panels:
        # Rows that break across every column at once are a table's rows: keep them, look for columns only inside a row.
        assigned = _assign_to_rows(entries, rows)
        parts = [reading_regions(row, rtl, height, depth + 1) for row in assigned]
        split = [] if panels else [_row_cells(row, column_of, rtl) for row in assigned]
        if any(found and not _lines_pair(found[1], height) for found in split):
            # Some row's cells wrap on their own, so the cells hold running text: every row of several lines reads cell
            # by cell. While every row's lines pair up across the columns, the lines may be the rows: they stay as read.
            for index, found in enumerate(split):
                if found and len(parts[index]) == 1 and not _is_line([entry for cell in found[1] for entry in cell]):
                    above, cells, below = found
                    parts[index] = ([above] if above else []) + cells + ([below] if below else [])
        if all(len(part) == 1 for part in parts):
            return [entries]
        return _flatten(parts)
    if depth == 0:
        top, body, bottom = _edge_strips(entries, height, columns)
        if top or bottom:
            return ([top] if top else []) + reading_regions(body, rtl, height, depth + 1) + ([bottom] if bottom else [])
    groups = _column_groups(columns, spanning) if spanning else [[index] for index in range(len(columns))]
    if rtl:
        groups = [group[::-1] for group in reversed(groups)]
    regions = []
    for group in groups:
        # Columns no crossing box reaches read in full, in their place among the rest.
        if len(group) == 1:
            regions += reading_regions(columns[group[0]], rtl, height, depth + 1)
            continue
        inside = [entry for index in group for entry in columns[index]]
        left = min(entry['box'][0] for entry in inside)
        right = max(entry['box'][2] for entry in inside)
        # Boxes crossing a gutter (headings, full-width figures' captions) cut the columns they join into bands read in
        # turn.
        crossing = sorted((entry for entry in spanning if len(groups) == 1 or (entry['box'][0] < right and entry['box'][2] > left)),
                          key=lambda entry: (entry['box'][1], entry['box'][0]))
        crossing_ids = {id(entry) for entry in crossing}
        # Each box falls in the band above the first crossing box whose centre is below its own. A crossing box whose
        # centre is above that of one before it (a tall box beside a short one) closes an empty band.
        edges = []
        for spanner in crossing:
            edges.append(max(_centre_y(spanner), edges[-1] if edges else float('-inf')))
        bands = [[] for _ in range(len(crossing) + 1)]
        for entry in inside:
            bands[bisect.bisect_right(edges, _centre_y(entry))].append(entry)
        for band, spanner in zip(bands, crossing + [None]):
            if band:
                regions += _band_regions(band, column_of, rtl, height, depth)
            if spanner:
                if regions and len(regions[-1]) == 1 and id(regions[-1][0]) in crossing_ids:
                    regions[-1] = regions[-1] + [spanner]   # consecutive crossing boxes read together
                else:
                    regions.append([spanner])
    return regions


def assemble(items, rtl):
    """items: [{'text','confidence','box':[x0,y0,x1,y1]}, optionally 'quad': the detected box's four corners]. Splits
    the page into reading regions (parallel columns read one after another, see reading_regions), then groups each
    region's boxes into visual lines (_read_lines). On a tilted page (a photo taken at an angle) the boxes are placed in
    the level frame first, turned back by the median tilt of their top edges, so a line's last word is not taken for the
    line above. Returns (lines, text); regions are separated by a paragraph break."""
    if not items:
        return [], ''
    skew = page_skew(items)
    cos, sin = (math.cos(math.radians(skew)), math.sin(math.radians(skew))) if skew else (1.0, 0.0)
    placed = []
    for item in items:
        cx, cy, height, box = _placement(item, cos, sin)
        placed.append({'item': item, 'cx': cx, 'cy': cy, 'height': height, 'box': box})
    lines, texts = [], []
    for region in reading_regions(placed, rtl):
        region_lines, text = _read_lines(region, rtl, skew)
        lines += region_lines
        texts.append(text)
    return lines, '\n\n'.join(texts)


def clamp_text(text):
    encoded = text.encode('utf-8')
    if len(encoded) <= MAX_TEXT_BYTES:
        return text, False
    return encoded[:MAX_TEXT_BYTES].decode('utf-8', errors='ignore'), True


# --- raster loading -----------------------------------------------------------

EXIF_TRANSPOSE = {2: 'FLIP_LEFT_RIGHT', 3: 'ROTATE_180', 4: 'FLIP_TOP_BOTTOM', 5: 'TRANSPOSE',
                                    6: 'ROTATE_270', 7: 'TRANSVERSE', 8: 'ROTATE_90'}


def _check_size(size, max_pixels):
    width, height = size
    if not (1 <= width <= MAX_SIDE and 1 <= height <= MAX_SIDE):
        raise InputRefused('dimensions-out-of-range')
    if width * height > max_pixels:
        raise InputRefused('too-many-pixels')


def _target_size(width, height, max_long_edge):
    long_edge = max(width, height)
    if long_edge <= max_long_edge:
        return width, height
    scale = max_long_edge / long_edge
    return max(1, round(width * scale)), max(1, round(height * scale))


def _to_rgb(rt, frame):
    """Flatten any decoded mode to 8-bit RGB; transparency composites on white."""
    Image, np = rt.Image, rt.np
    mode = frame.mode
    if mode in ('I', 'F') or mode.startswith('I;16'):
        array = np.asarray(frame, dtype=np.float64)
        low, high = float(array.min()), float(array.max())
        span = high - low if high > low else 1.0
        gray = ((array - low) * (255.0 / span)).clip(0, 255).astype(np.uint8)
        return Image.fromarray(gray, 'L').convert('RGB')
    if mode == 'P' and 'transparency' in frame.info:
        frame = frame.convert('RGBA')
        mode = 'RGBA'
    if mode in ('RGBA', 'LA', 'PA', 'RGBa', 'La'):
        rgba = frame.convert('RGBA')
        background = Image.new('RGBA', rgba.size, (255, 255, 255, 255))
        return Image.alpha_composite(background, rgba).convert('RGB')
    return frame if mode == 'RGB' else frame.convert('RGB')


def _decode_frame(rt, image, first_frame, max_long_edge, exif_method):
    Image = rt.Image
    width, height = image.size
    target = _target_size(width, height, max_long_edge)
    if image.format == 'JPEG' and first_frame and target != (width, height):
        # DCT-domain downscale: decodes at 1/2, 1/4 or 1/8 size, never below target.
        image.draft('RGB', target)
    image.load()
    frame = _to_rgb(rt, image)
    factor = min(frame.width // target[0], frame.height // target[1])
    if factor >= 2:
        frame = frame.reduce(factor)
    if frame.size != target:
        frame = frame.resize(target, Image.Resampling.LANCZOS)
    if exif_method:
        frame = frame.transpose(getattr(Image.Transpose, exif_method))
    return frame


def _exif_method(image):
    try:
        orientation = image.getexif().get(0x0112, 1)
    except Exception:
        return None
    return EXIF_TRANSPOSE.get(orientation) if isinstance(orientation, int) else None


JPEG_SEQUENTIAL_SOF = (0xC0, 0xC1)
JPEG_SCAN_CHUNK = 1 << 20
# The end of entropy-coded data: 0xFF followed by a byte other than a stuffed 0x00, a restart marker or another 0xFF.
JPEG_SCAN_END = re.compile(rb'\xff[^\x00\xd0-\xd7\xff]')


def jpeg_is_single_scan_sequential(fileobj):
    """True only for a sequential (SOF0/SOF1) JPEG whose one scan interleaves every component. Only such a file decodes
    at reduced scale in bounded memory: a progressive or multi-scan JPEG keeps every full-resolution DCT coefficient
    until its last scan (~2 bytes per pixel per component), whatever the draft scale. Reads markers only, in chunks;
    anything unexpected is False (the full-size cap applies). The file position is restored."""
    start = fileobj.tell()
    try:
        fileobj.seek(0)
        if fileobj.read(2) != b'\xff\xd8':
            return False
        frame_components = None
        scans = 0
        while True:
            marker = fileobj.read(2)
            if len(marker) != 2 or marker[0] != 0xFF:
                return False
            code = marker[1]
            if code == 0xFF:  # fill byte
                fileobj.seek(-1, os.SEEK_CUR)
                continue
            if code == 0xD9:  # EOI
                return frame_components is not None and scans == 1
            if 0xD0 <= code <= 0xD7 or code == 0x01:
                continue
            length_bytes = fileobj.read(2)
            if len(length_bytes) != 2:
                return False
            length = struct.unpack('>H', length_bytes)[0]
            if length < 2:
                return False
            body = fileobj.read(length - 2)
            if len(body) != length - 2:
                return False
            if 0xC0 <= code <= 0xCF and code not in (0xC4, 0xC8, 0xCC):
                if code not in JPEG_SEQUENTIAL_SOF or frame_components is not None or len(body) < 6:
                    return False
                frame_components = body[5]
            elif code == 0xDA:
                scans += 1
                if frame_components is None or scans > 1 or not body or body[0] != frame_components:
                    return False
                # Skip the entropy-coded data up to the next marker (0xFF not followed by 0x00 or a restart marker).
                while True:
                    chunk_start = fileobj.tell()
                    chunk = fileobj.read(JPEG_SCAN_CHUNK)
                    if len(chunk) < 2:
                        return False
                    # One C-level search per chunk: crafted 0xFF fill never costs a Python step per byte.
                    found = JPEG_SCAN_END.search(chunk)
                    if found is not None:
                        fileobj.seek(chunk_start + found.start())
                        break
                    # Keep a trailing 0xFF for the next chunk.
                    fileobj.seek(chunk_start + len(chunk) - 1)
    except (OSError, ValueError):
        return False
    finally:
        fileobj.seek(start)


def pixel_limit(image_format, max_pixels, max_jpeg_pixels, single_scan=False):
    """A single-scan sequential JPEG decodes in the DCT domain at 1/2, 1/4 or 1/8 size (_decode_frame's draft), so its
    decoded frame stays small whatever its declared size: it may declare more pixels than formats decoded at full size.
    A progressive or multi-scan JPEG buffers full-resolution coefficients and keeps the full-size cap."""
    return max(max_pixels, max_jpeg_pixels) if image_format == 'JPEG' and single_scan else max_pixels


def open_image(rt, fileobj, max_pixels, max_jpeg_pixels=0):
    Image = rt.Image
    try:
        image = Image.open(fileobj, formats=ALLOWED_IMAGE_FORMATS)
    except (Image.DecompressionBombError, Image.DecompressionBombWarning):
        raise InputRefused('too-many-pixels') from None
    except Image.UnidentifiedImageError:
        raise InputRefused('unsupported-format') from None
    except MemoryError:
        raise InputRefused('too-large') from None
    except Exception:
        raise InputRefused('decode-failed') from None
    if image.format not in ALLOWED_IMAGE_FORMATS:
        raise InputRefused('unsupported-format')
    # Parsed only when the larger JPEG cap could matter: a JPEG within the full-size cap never pays for the scan.
    width, height = image.size
    single_scan = image.format == 'JPEG' and width * height > max_pixels and jpeg_is_single_scan_sequential(fileobj)
    _check_size(image.size, pixel_limit(image.format, max_pixels, max_jpeg_pixels, single_scan))
    image.docslurp_pixel_limit = pixel_limit(image.format, max_pixels, max_jpeg_pixels, single_scan)
    return image


def iter_image_frames(rt, fileobj, args, pages, state):
    """Yields (frame_no, rgb_image, (source_w, source_h)). Walks frames
    sequentially (never n_frames, which walks a whole TIFF IFD chain) and stops
    at --max-frames processed or MAX_FRAME_INDEX walked; state['truncated'] is set
    when more frames remained."""
    image = open_image(rt, fileobj, args.max_pixels, args.max_jpeg_pixels)
    limit = image.docslurp_pixel_limit
    wanted = set(pages) if pages else None
    last_wanted = max(wanted) if wanted else None
    index = processed = 0
    try:
        while True:
            if index:
                try:
                    image.seek(index)
                except EOFError:
                    break
            frame_no = index + 1
            if wanted is None or frame_no in wanted:
                if processed >= args.max_frames:
                    state['truncated'] = True
                    break
                _check_size(image.size, limit)
                exif_method = _exif_method(image)
                source = image.size
                if exif_method in ('TRANSPOSE', 'TRANSVERSE', 'ROTATE_90', 'ROTATE_270'):
                    source = (source[1], source[0])
                yield frame_no, _decode_frame(rt, image, index == 0, args.max_long_edge, exif_method), source
                processed += 1
            index += 1
            if last_wanted is not None and index >= last_wanted:
                break
            if index >= MAX_FRAME_INDEX:
                try:
                    image.seek(index)
                    state['truncated'] = True
                except EOFError:
                    pass
                break
    except Refusal:
        raise
    except (rt.Image.DecompressionBombError, rt.Image.DecompressionBombWarning):
        raise InputRefused('too-many-pixels') from None
    except MemoryError:
        raise InputRefused('too-large') from None
    except Exception:
        raise InputRefused('decode-failed') from None
    finally:
        image.close()


def iter_pdf_frames(rt, args, pages, state, workdir):
    if len(pages) > args.max_frames:
        state['truncated'] = True
        pages = pages[:args.max_frames]
    env = {'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'}
    for page in pages:
        prefix = os.path.join(workdir, f'page-{page:05d}')
        command = [args.pdftoppm, '-r', str(args.pdf_dpi), '-f', str(page), '-l', str(page),
                              '-png', '-singlefile', '-scale-to', str(args.max_long_edge), args.input, prefix]
        try:
            result = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                                            stderr=subprocess.DEVNULL, env=env, timeout=PDF_PAGE_TIMEOUT_S,
                                                            check=False)
        except subprocess.TimeoutExpired:
            raise InputRefused('pdf-render-timeout') from None
        except OSError:
            raise UsageError('pdftoppm-unavailable') from None
        png = prefix + '.png'
        if result.returncode != 0 or _regular_file_or_none(png) is None:
            raise InputRefused('pdf-render-failed')
        with open(png, 'rb') as handle:
            for _frame, rgb, source in iter_image_frames(rt, handle, args, None, {}):
                yield page, rgb, source
                break
        os.unlink(png)


# --- per-frame OCR -------------------------------------------------------------

def is_blank(rt, rgb):
    sample = rgb.convert('L')
    sample.thumbnail((256, 256))
    return float(rt.np.asarray(sample, dtype=rt.np.float32).std()) < 2.0


def letter_share(items):
    """Share of letters and digits among the non-space characters a recogniser kept (1.0 when it kept none)."""
    total = letters = 0
    for item in items:
        for char in item['text']:
            if char.isspace():
                continue
            total += 1
            if char.isalnum():
                letters += 1
    return letters / total if total else 1.0


def _attempt_rank(attempt):
    # A read with text that is mostly letters beats an empty or mostly-punctuation read; confidence breaks ties.
    return (attempt['_plausible'], attempt['meanConfidence'] if attempt['meanConfidence'] is not None else -1)


def ocr_frame(rt, engines, rgb, families, args):
    np = rt.np
    bgr = np.ascontiguousarray(np.asarray(rgb, dtype=np.uint8)[:, :, ::-1])
    crops, boxes = engines.detect(bgr, families[0])
    if not crops:
        return None, [], [], '', None, False
    crops = crops[:MAX_LINES]
    rects, quads = [], []
    for quad in boxes[:len(crops)]:
        xs, ys = quad[:, 0], quad[:, 1]
        rects.append([int(math.floor(xs.min())), int(math.floor(ys.min())),
                                    int(math.ceil(xs.max())), int(math.ceil(ys.max()))])
        quads.append([[float(x), float(y)] for x, y in quad[:4]])
    attempts, best = [], None
    for family in families[:args.max_attempts]:
        txts, scores = engines.recognise(family, crops)
        scores = [s if math.isfinite(s) else 0.0 for s in scores]
        # Mean over every detected region (dropped low-score ones included), so a
        # wrong-script recogniser cannot look confident by filtering itself.
        mean = round(sum(scores) / len(scores), 4) if scores else None
        items = [
            {'text': txt.strip(), 'confidence': round(score, 4), 'box': rect, 'quad': quad}
            for txt, score, rect, quad in zip(txts, scores, rects, quads)
            if txt.strip() and score >= TEXT_SCORE
        ]
        # A recogniser for the wrong script can read detected text confidently as punctuation or as nothing at all
        # (the general model reads Cyrillic that way): such a read is never accepted while another recogniser
        # remains to try.
        plausible = bool(items) and letter_share(items) >= MIN_LETTER_SHARE
        attempts.append({'recogniser': family, 'meanConfidence': mean, 'lines': len(items), '_items': items, '_plausible': plausible})
        if best is None or _attempt_rank(attempts[-1]) > _attempt_rank(best):
            best = attempts[-1]
        if mean is not None and mean >= args.retry_below and plausible:
            break
    lines, text = assemble(best['_items'], best['recogniser'] in RTL_FAMILIES)
    text, truncated = clamp_text(text)
    for attempt in attempts:
        del attempt['_items'], attempt['_plausible']
    return best['recogniser'], attempts, lines, text, best['meanConfidence'], truncated


# --- output -------------------------------------------------------------------

def check_image_dir(path):
    try:
        st = os.lstat(path)
    except OSError:
        raise UsageError('image-dir-missing') from None
    if not stat.S_ISDIR(st.st_mode):
        raise UsageError('image-dir-not-directory')
    if os.listdir(path):
        raise UsageError('image-dir-not-empty')


def write_png(rgb, directory, name, max_edge=0, max_bytes=0):
    """Fit only the reader copy, while OCR pixels are resident. Leave recognition and line coordinates intact."""
    fd = os.open(os.path.join(directory, name),
                              os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o644)
    with os.fdopen(fd, 'wb') as handle:
        from PIL import Image
        edge = min(max(rgb.size), max_edge or max(rgb.size))
        # Preserve the small-print floor. If the reader cannot take that PNG, its send guard skips
        # the read but the independently guarded hosted escalation still has a usable frame.
        for attempt in range(3):
            size = _target_size(*rgb.size, edge)
            image = rgb if size == rgb.size else rgb.resize(size, Image.Resampling.LANCZOS)
            handle.seek(0)
            handle.truncate()
            image.save(handle, format='PNG')
            length = handle.tell()
            if not max_bytes or length <= max_bytes:
                return image.size
            if edge <= 1200:
                return image.size
            edge = 1200 if attempt else max(1200, int(edge * math.sqrt(max_bytes / length) * 0.9))


# A rendition is raw 8-bit RGB behind a fixed header, never an encoded image: the host builds its pixels from these bytes
# without running any image decoder (no PNG, ICC, EXIF or text chunks to parse). Header: magic, width, height (u32 BE).
RENDITION_MAGIC = b'DSRGB1\n\0'
RENDITION_HEADER_BYTES = len(RENDITION_MAGIC) + 8


def write_rendition(rt, rgb, directory, frame_no, max_edge, max_bytes):
    """The frame's rendition (raw RGB, long edge <= max_edge), or None when it would exceed max_bytes."""
    width, height = rgb.size
    scale = min(1.0, max_edge / max(width, height))
    image = rgb if scale >= 1.0 else rgb.resize((max(1, round(width * scale)), max(1, round(height * scale))), rt.Image.LANCZOS)
    image = image.convert('RGB')
    pixels = image.tobytes()
    width, height = image.size
    if len(pixels) != width * height * 3 or RENDITION_HEADER_BYTES + len(pixels) > max_bytes:
        return None
    name = f'rendition-{frame_no:04d}.rgb'
    fd = os.open(os.path.join(directory, name), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o644)
    with os.fdopen(fd, 'wb') as handle:
        handle.write(RENDITION_MAGIC + struct.pack('>II', width, height))
        handle.write(pixels)
    return name


# Table rulings: long dark horizontal and vertical strokes on a grey copy of the frame (at most 2000 px a side). A ruled or three-line
# table draws two or more page-wide rules; prose seldom does. Counts only (no geometry), for the host's table routing.
RULINGS_LONG_EDGE = 2000
RULINGS_DARK = 160
RULINGS_H_SHARE = 0.25  # a horizontal rule spans at least a quarter of the frame's width
RULINGS_V_SHARE = 0.08  # a vertical rule spans at least 8% of its height
RULINGS_MAX = 1000


def _ruled_bands(np, dark, share):
    """Bands of consecutive rows whose longest dark run is at least `share` of the row: one per drawn rule."""
    rows, width = dark.shape
    if rows == 0 or width == 0:
        return 0
    pos = np.arange(width)
    last_light = np.maximum.accumulate(np.where(dark, -1, pos), axis=1)
    ruled = (pos - last_light).max(axis=1) >= share * width
    starts = int(np.count_nonzero(ruled[1:] & ~ruled[:-1])) + int(ruled[0])
    return min(starts, RULINGS_MAX)


def table_rulings(rt, rgb):
    """{'horizontal': n, 'vertical': n}: the frame's long ruling strokes, counted on a bounded grey copy."""
    grey = rgb.convert('L')
    width, height = grey.size
    scale = min(1.0, RULINGS_LONG_EDGE / max(width, height, 1))
    if scale < 1.0:
        grey = grey.resize((max(1, round(width * scale)), max(1, round(height * scale))), rt.Image.BILINEAR)
    dark = rt.np.asarray(grey, dtype=rt.np.uint8) < RULINGS_DARK
    return {'horizontal': _ruled_bands(rt.np, dark, RULINGS_H_SHARE), 'vertical': _ruled_bands(rt.np, dark.T, RULINGS_V_SHARE)}


def write_result_atomically(path, payload):
    data = json.dumps(payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    if len(data) > MAX_OUTPUT_BYTES:
        # Keep the text; drop per-line geometry, which is the bulk.
        for frame in payload['frames']:
            frame['lines'] = []
        payload['linesDropped'] = True
        data = json.dumps(payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        if len(data) > MAX_OUTPUT_BYTES:
            raise Refusal(EXIT_INTERNAL, 'output-too-large', 'output-too-large')
    directory = os.path.dirname(os.path.abspath(path))
    fd, temp = tempfile.mkstemp(prefix='.docslurp-ocr-', suffix='.tmp', dir=directory)
    try:
        with os.fdopen(fd, 'wb') as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, path)
    except BaseException:
        try:
            os.unlink(temp)
        except OSError:
            pass
        raise


def usage_stats():
    own = resource.getrusage(resource.RUSAGE_SELF)
    children = resource.getrusage(resource.RUSAGE_CHILDREN)
    cpu = own.ru_utime + own.ru_stime + children.ru_utime + children.ru_stime
    # Linux reports ru_maxrss in KiB. The sum is an upper bound across processes.
    return {'peakRssKb': int(own.ru_maxrss + children.ru_maxrss), 'cpuMs': int(cpu * 1000)}


# --- CLI ----------------------------------------------------------------------

def _csv(value):
    return [part.strip() for part in value.split(',') if part.strip()] if value else []


def _pages(value):
    try:
        pages = [int(part) for part in _csv(value)]
    except ValueError:
        raise argparse.ArgumentTypeError('pages must be comma-separated integers') from None
    if not pages or len(pages) > MAX_PAGES_LISTED or any(p < 1 or p > MAX_PDF_PAGE for p in pages):
        raise argparse.ArgumentTypeError(f'pages must be at most {MAX_PAGES_LISTED} numbers within 1..{MAX_PDF_PAGE}')
    return sorted(set(pages))


def _bounded(kind, low, high):
    def parse(value):
        try:
            number = kind(value)
        except ValueError:
            raise argparse.ArgumentTypeError(f'expected {kind.__name__}') from None
        if not low <= number <= high:
            raise argparse.ArgumentTypeError(f'must be within {low}..{high}')
        return number
    return parse


def parse_args(argv):
    parser = argparse.ArgumentParser(description='Offline PP-OCR (RapidOCR/onnxruntime) for one raster or PDF.')
    parser.add_argument('--input')
    parser.add_argument('--kind', choices=('image', 'pdf'))
    parser.add_argument('--output')
    parser.add_argument('--models', required=True)
    parser.add_argument('--manifest', required=True)
    parser.add_argument('--recognisers', type=_csv, default=None)
    parser.add_argument('--max-attempts', type=_bounded(int, 1, len(FAMILIES)), default=3)
    parser.add_argument('--retry-below', type=_bounded(float, 0.0, 1.0), default=0.80)
    parser.add_argument('--pages', type=_pages, default=None)
    parser.add_argument('--max-frames', type=_bounded(int, 1, MAX_FRAME_INDEX), default=64)
    parser.add_argument('--max-long-edge', type=_bounded(int, 32, 8000), default=2000)
    # Decoded at full size (PNG, TIFF, WebP, BMP, GIF). Measured peak RSS with the pinned models (2026-12-06): 64 MP RGBA
    # PNG 1.32 GB, 61 MP RGB PNG 0.81 GB, 100 MP RGBA PNG 2.0 GB; the OCR VM has 2 GiB.
    parser.add_argument('--max-pixels', type=_bounded(int, 1, MAX_SIDE * MAX_SIDE), default=64_000_000)
    # A single-scan sequential JPEG, decoded at reduced scale: a 145 MP photo of a page peaked at 0.61 GB, a 200 MP JPEG
    # at 0.56 GB. A progressive or multi-scan JPEG keeps --max-pixels (it buffers full-resolution coefficients).
    parser.add_argument('--max-jpeg-pixels', type=_bounded(int, 1, MAX_SIDE * MAX_SIDE), default=200_000_000)
    parser.add_argument('--max-input-bytes', type=_bounded(int, 1, 1 << 34), default=104_857_600)
    parser.add_argument('--threads', type=_bounded(int, 1, 64), default=1)
    parser.add_argument('--pdftoppm')
    parser.add_argument('--pdf-dpi', type=_bounded(int, 36, 600), default=150)
    parser.add_argument('--image-dir')
    parser.add_argument('--reader-max-edge', type=_bounded(int, 256, 4000), default=0)
    parser.add_argument('--reader-max-bytes', type=_bounded(int, 65536, 4 * 1024 * 1024), default=0)
    parser.add_argument('--escalate-below', type=_bounded(float, 0.0, 1.0), default=0.80)
    parser.add_argument('--escalate-recognisers', type=_csv, default=[])
    # A bounded, normalized rendition of every frame for visual indexing (the host never decodes the customer's own bytes):
    # rendition-NNNN.rgb (raw RGB, RENDITION_MAGIC header), long edge at most --rendition-max-edge, dropped when larger than
    # --rendition-max-bytes.
    parser.add_argument('--rendition-max-edge', type=_bounded(int, 0, 2048), default=0)
    parser.add_argument('--rendition-max-bytes', type=_bounded(int, 1024, 16 * 1024 * 1024), default=4 * 1024 * 1024)
    parser.add_argument('--normalize-orientation', action='store_true')
    # Per frame, counts of long horizontal and vertical ruling strokes (`rulings`), for the host's table routing.
    parser.add_argument('--table-rulings', action='store_true')
    # Images: decode, bound and write each frame as a normal run would (--image-dir, --table-rulings, --rendition-*), without
    # detection or recognition. Every frame comes back with no recogniser and no text.
    parser.add_argument('--render-only', action='store_true')
    parser.add_argument('--self-test', action='store_true')
    return parser.parse_args(argv)


def resolve_families(args, manifest):
    families = args.recognisers if args.recognisers else (None if args.self_test else ['multi'])
    if families is None:
        families = list(manifest['recs'])
    if len(set(families)) != len(families):
        raise UsageError('duplicate-recogniser')
    for family in families + list(args.escalate_recognisers):
        if family not in FAMILIES:
            raise UsageError('unknown-recogniser')
    for family in families:
        if family not in manifest['recs']:
            raise ModelRefused('not-in-manifest', family)
    return families


def verify_job_models(args, manifest, families):
    if not os.path.isdir(args.models):
        raise ModelRefused('models-dir-missing')
    if RTL_FAMILIES.intersection(families) and not rtl_available():
        raise ModelRefused('rtl-missing', manifest['recs']['arabic']['id'])
    det = verify_model(args.models, manifest['det'])
    recs = {family: verify_model(args.models, manifest['recs'][family]) for family in families}
    return det, recs


def read_mass(lines):
    """Confidence-weighted characters read: a few confident fragments cannot outvote a page of text."""
    return sum(line['confidence'] * len(line['text']) for line in lines)


def keeps_upside_down(upright, turned):
    """Whether the read of the frame turned by 180 degrees replaces the unturned one. Both are ocr_frame results."""
    _, _, lines, _, mean, _ = upright
    _, _, turned_lines, turned_text, turned_mean, _ = turned
    if turned_mean is None or turned_mean < UPSIDE_DOWN_MIN_MEAN or len(turned_text) < UPSIDE_DOWN_MIN_CHARS:
        return False
    return (read_mass(turned_lines) >= UPSIDE_DOWN_MIN_GAIN * max(read_mass(lines), 1.0)
            and turned_mean >= (mean or 0.0) + UPSIDE_DOWN_MIN_MEAN_GAIN)


def read_upright(rt, engines, rgb, families, args, normalizer):
    """The frame as it was read and its ocr_frame result: turned when sideways, and when upside down and it reads better."""
    orientation = None
    if normalizer is not None:
        rgb, orientation, _, _, _ = normalizer(rgb)
    read = ocr_frame(rt, engines, rgb, families, args)
    if orientation == 'upside-down':
        turned = rgb.transpose(rt.Image.Transpose.ROTATE_180)
        turned_read = ocr_frame(rt, engines, turned, families, args)
        if keeps_upside_down(read, turned_read):
            return turned, turned_read
    return rgb, read


def check_engine_version(rt, manifest):
    if rt.rapidocr_version != manifest['engine']['version']:
        raise ModelRefused('engine-version-mismatch')


def self_test(args):
    manifest = load_manifest(args.manifest)
    families = resolve_families(args, manifest)
    det, recs = verify_job_models(args, manifest, families)
    rt = import_ocr_runtime(args.threads)
    check_engine_version(rt, manifest)
    if args.normalize_orientation:
        load_orientation_normalizer()
    print(json.dumps({
        'ok': True,
        'protocol': PROTOCOL,
        'engine': {'name': 'rapidocr', 'version': rt.rapidocr_version, 'onnxruntime': rt.ort.__version__},
        'models': [{'id': m.entry['id'], 'sha256': m.entry['sha256']} for m in [det, *recs.values()]],
        'recognisers': families,
        'rtl': rtl_available(),
    }))


def load_orientation_normalizer():
    import importlib.util

    # Isolated Python excludes the script directory. Load the packaged module
    # by its fixed sibling path, which the parser user cannot write.
    path = os.path.join(os.path.dirname(__file__), 'image_orientation.py')
    spec = importlib.util.spec_from_file_location('image_orientation', path)
    module = importlib.util.module_from_spec(spec)
    try:
        spec.loader.exec_module(module)
        # Page direction alone cannot safely distinguish upside-down pages from
        # some upright right-to-left forms. Sideways pages are corrected here;
        # an upside-down proposal is settled by reading the frame both ways.
        normalizer, _ = module.load_document_orientation(
            expected_digest=OCR_ORIENTATION_MODEL_SHA256, sideways_only=True)
    except (OSError, ValueError):
        raise ModelRefused('orientation-model-invalid') from None
    return normalizer


def run(args):
    for name in ('input', 'kind', 'output'):
        if not getattr(args, name):
            raise UsageError(f'missing-{name}')
    if args.kind == 'pdf' and (not args.pdftoppm or not args.pages):
        raise UsageError('pdf-needs-pdftoppm-and-pages')
    # Image frames are walked sequentially, so they keep the frame-walk bound.
    if args.kind == 'image' and args.pages and max(args.pages) > MAX_FRAME_INDEX:
        raise UsageError('image-frame-out-of-range')
    if args.image_dir:
        check_image_dir(args.image_dir)
    if bool(args.reader_max_edge) != bool(args.reader_max_bytes) or (args.reader_max_edge and not args.image_dir):
        raise UsageError('invalid-reader-png-bounds')
    if args.rendition_max_edge and not args.image_dir:
        raise UsageError('rendition-needs-image-dir')
    if args.render_only and (args.kind != 'image' or not args.image_dir):
        raise UsageError('render-only-needs-image-dir')
    manifest = load_manifest(args.manifest)
    families = resolve_families(args, manifest)
    det, recs = verify_job_models(args, manifest, families)

    # Input guards run before the heavy imports: hostile bytes never reach a
    # decoder when they are oversize, a symlink or not a regular file.
    st = _regular_file_or_none(args.input)
    if st is None:
        raise InputRefused('input-not-regular-file')
    if st.st_size > args.max_input_bytes:
        raise InputRefused('input-too-large')
    if st.st_size == 0:
        raise InputRefused('input-empty')

    rt = import_ocr_runtime(args.threads)
    check_engine_version(rt, manifest)
    # Pillow's own bomb check at open() knows no format yet: the larger cap, then open_image applies the format's own.
    rt.Image.MAX_IMAGE_PIXELS = max(args.max_pixels, args.max_jpeg_pixels)
    rt.ImageFile.LOAD_TRUNCATED_IMAGES = False
    warnings.simplefilter('error', rt.Image.DecompressionBombWarning)
    engines = OcrEngines(rt, det, recs, args.threads, args.max_long_edge)
    escalate = set(args.escalate_recognisers)
    normalizer = load_orientation_normalizer() if args.normalize_orientation else None

    state = {'truncated': False}
    frames = []
    with tempfile.TemporaryDirectory(prefix='docslurp-ocr-') as workdir:
        if args.kind == 'pdf':
            source = iter_pdf_frames(rt, args, args.pages, state, workdir)
            input_handle = None
        else:
            try:
                input_fd = os.open(args.input, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
            except OSError:
                raise InputRefused('input-not-regular-file') from None
            input_handle = os.fdopen(input_fd, 'rb')
            if os.fstat(input_fd).st_size > args.max_input_bytes:
                raise InputRefused('input-too-large')
            source = iter_image_frames(rt, input_handle, args, args.pages, state)
        try:
            started = time.perf_counter()
            for frame_no, rgb, (source_w, source_h) in source:
                blank = is_blank(rt, rgb)
                if blank or args.render_only:
                    # Nothing to read (or not asked to): skip detection, which
                    # also keeps a frame bomb of empty pages cheap.
                    recogniser, attempts, lines, text, mean, text_truncated = None, [], [], '', None, False
                else:
                    rgb, read = read_upright(rt, engines, rgb, families, args, normalizer)
                    recogniser, attempts, lines, text, mean, text_truncated = read
                frame = {
                    'frame': frame_no,
                    'width': rgb.width,
                    'height': rgb.height,
                    'sourceWidth': source_w,
                    'sourceHeight': source_h,
                    'recogniser': recogniser,
                    'attempts': attempts,
                    'text': text,
                    'lines': lines,
                    'meanConfidence': mean,
                    'chars': len(text),
                    'elapsedMs': int((time.perf_counter() - started) * 1000),
                    'image': None,
                }
                if text_truncated:
                    frame['textTruncated'] = True
                if args.image_dir and (
                    (mean is not None and mean < args.escalate_below)
                    or recogniser in escalate
                    or (not text and not blank)
                ):
                    name = f'frame-{frame_no:04d}.png'
                    size = write_png(rgb, args.image_dir, name, args.reader_max_edge, args.reader_max_bytes)
                    if size:
                        frame['image'] = name
                        if size != rgb.size:
                            frame['imageSize'] = {'width': size[0], 'height': size[1]}
                if args.table_rulings:
                    frame['rulings'] = {'horizontal': 0, 'vertical': 0} if blank else table_rulings(rt, rgb)
                if args.rendition_max_edge:
                    frame['rendition'] = write_rendition(rt, rgb, args.image_dir, frame_no, args.rendition_max_edge, args.rendition_max_bytes)
                frames.append(frame)
                started = time.perf_counter()
        finally:
            if input_handle is not None:
                input_handle.close()

    payload = {
        'protocol': PROTOCOL,
        'engine': {'name': 'rapidocr', 'version': rt.rapidocr_version, 'onnxruntime': rt.ort.__version__},
        'models': [{'id': entry['id'], 'sha256': entry['sha256']} for entry in engines.used],
        'truncatedFrames': bool(state['truncated']),
        'frames': frames,
    }
    payload.update(usage_stats())
    write_result_atomically(args.output, payload)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    try:
        if args.self_test:
            self_test(args)
        else:
            run(args)
    except Refusal as refusal:
        print(json.dumps(refusal.payload), file=sys.stderr)
        return refusal.code
    except MemoryError:
        print(json.dumps({'error': 'input-refused', 'reason': 'out-of-memory'}), file=sys.stderr)
        return EXIT_INPUT_REFUSED
    except Exception as error:  # never echo messages: they can quote customer bytes
        print(json.dumps({'error': 'internal', 'reason': type(error).__name__}), file=sys.stderr)
        return EXIT_INTERNAL
    return 0


if __name__ == '__main__':
    sys.exit(main())
