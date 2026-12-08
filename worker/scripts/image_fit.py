#!/usr/bin/env python3
"""Downscale and re-encode one uploaded raster for a vision read. Runs only inside the isolation boundary.

A phone photo or scan saved as a 25-100 MB PNG or JPEG is too large to send to a vision model as uploaded. This module
decodes it under the OCR CLI's own caps (docslurp_ocr.py: format allow-list, side, pixel and byte limits, the bounded
single-scan JPEG check, DCT-domain JPEG downscale, EXIF orientation) and writes one baseline JPEG whose long edge is at
most --max-long-edge and whose size is at most --max-bytes, lowering quality and then the edge until it fits.

Memory stays bounded: a JPEG decodes at 1/2, 1/4 or 1/8 scale; any other format is reduced by an integer factor in its
own mode before it is flattened to RGB, so the full-size frame is never copied. Every input byte is hostile: any decode
problem is an input refusal (exit 4, one JSON line on stderr naming a fixed reason, never customer bytes).

Usage (tests and tools; the guest imports `fit` directly):
    python3 -I image_fit.py --input PATH --output OUT.jpg --max-long-edge 3072 --max-bytes 4194304
"""
import argparse
import importlib.util
import io
import json
import os
import stat
import sys
import time
from pathlib import Path
from types import SimpleNamespace

PROTOCOL = 'docslurp-image-fit@1'
# Decoded at full size (PNG, WebP, TIFF, BMP, GIF): 52 MP covers a 50 MP phone sensor (8160x6120). Measured peak RSS
# (Pillow 13, 2026-12-08): 64 MP RGBA PNG 590 MB, 48 MP RGB PNG 332 MB, 48 MP JPEG 149 MB. A single-scan sequential JPEG
# decodes at reduced scale and may declare up to 200 MP; a progressive or multi-scan JPEG keeps the full-size cap.
MAX_PIXELS = 52_000_000
MAX_JPEG_PIXELS = 200_000_000
MAX_INPUT_BYTES = 100 * 1024 * 1024
MIN_LONG_EDGE = 256
MAX_LONG_EDGE = 4000
MIN_OUTPUT_BYTES = 64 * 1024
MAX_OUTPUT_BYTES = 16 * 1024 * 1024
QUALITIES = (85, 75, 65)
EDGE_STEP = 0.8


def _ocr_module():
    """docslurp_ocr.py beside this file, loaded once by path (no sys.path search)."""
    if 'docslurp_ocr' in sys.modules:
        return sys.modules['docslurp_ocr']
    path = Path(__file__).with_name('docslurp_ocr.py')
    spec = importlib.util.spec_from_file_location('docslurp_ocr', path)
    module = importlib.util.module_from_spec(spec)
    sys.modules['docslurp_ocr'] = module
    spec.loader.exec_module(module)
    return module


def _reduced_rgb(rt, ocr, image, target, exif_method):
    """The first frame at `target` size (before EXIF transposition) as 8-bit RGB, without a full-size RGB copy."""
    Image = rt.Image
    width, height = image.size
    if image.format == 'JPEG' and (width, height) != target:
        image.draft('RGB', target)
    image.load()
    frame = image
    if frame.mode == 'P' or frame.mode == '1':
        # Palette and bilevel frames flatten first (1 byte per pixel at most; reduce() does not take them).
        frame = ocr._to_rgb(rt, frame)
    factor = min(frame.width // target[0], frame.height // target[1])
    if factor >= 2:
        try:
            frame = frame.reduce(factor)
        except ValueError:
            frame = ocr._to_rgb(rt, frame).reduce(factor)
    frame = ocr._to_rgb(rt, frame)
    if frame.size != target:
        frame = frame.resize(target, Image.Resampling.LANCZOS)
    if exif_method:
        frame = frame.transpose(getattr(Image.Transpose, exif_method))
    # A small RGB frame may still be the opened image itself, which the caller closes.
    return frame.copy() if frame is image else frame


def _encode(rt, frame, max_long_edge, max_bytes):
    """Baseline JPEG at the highest quality, then the largest edge, that fits `max_bytes`."""
    Image = rt.Image
    edge = max_long_edge
    while True:
        if max(frame.size) > edge:
            scale = edge / max(frame.size)
            frame = frame.resize((max(1, round(frame.width * scale)), max(1, round(frame.height * scale))), Image.Resampling.LANCZOS)
        for quality in QUALITIES:
            buffer = io.BytesIO()
            frame.save(buffer, format='JPEG', quality=quality, optimize=True, progressive=False)
            data = buffer.getvalue()
            if len(data) <= max_bytes:
                return data, frame.size, quality
        edge = int(max(frame.size) * EDGE_STEP)
        if edge < MIN_LONG_EDGE:
            raise _ocr_module().InputRefused('output-too-large')


def fit(source, output, max_long_edge, max_bytes):
    """Write the fitted JPEG to `output` and return its record. Raises docslurp_ocr.InputRefused for a refused input."""
    ocr = _ocr_module()
    if not (isinstance(max_long_edge, int) and MIN_LONG_EDGE <= max_long_edge <= MAX_LONG_EDGE):
        raise ocr.UsageError('max-long-edge')
    if not (isinstance(max_bytes, int) and MIN_OUTPUT_BYTES <= max_bytes <= MAX_OUTPUT_BYTES):
        raise ocr.UsageError('max-bytes')
    from PIL import Image
    try:
        import numpy as np  # only 16-bit and float frames need it (docslurp_ocr._to_rgb)
    except ImportError:  # pragma: no cover - the guest image has numpy
        np = None
    rt = SimpleNamespace(Image=Image, np=np)
    Image.MAX_IMAGE_PIXELS = max(MAX_PIXELS, MAX_JPEG_PIXELS)
    started = time.monotonic()
    fd = os.open(source, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
    with os.fdopen(fd, 'rb') as fileobj:
        info = os.fstat(fileobj.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ocr.InputRefused('not-a-file')
        if info.st_size > MAX_INPUT_BYTES:
            raise ocr.InputRefused('too-large')
        image = ocr.open_image(rt, fileobj, MAX_PIXELS, MAX_JPEG_PIXELS)
        try:
            ocr._check_size(image.size, image.docslurp_pixel_limit)
            exif_method = ocr._exif_method(image)
            width, height = image.size
            source_size = (height, width) if exif_method in ('TRANSPOSE', 'TRANSVERSE', 'ROTATE_90', 'ROTATE_270') else (width, height)
            target = ocr._target_size(width, height, max_long_edge)
            frame = _reduced_rgb(rt, ocr, image, target, exif_method)
        except ocr.Refusal:
            raise
        except (Image.DecompressionBombError, Image.DecompressionBombWarning):
            raise ocr.InputRefused('too-many-pixels') from None
        except MemoryError:
            raise ocr.InputRefused('too-large') from None
        except Exception:
            raise ocr.InputRefused('decode-failed') from None
        finally:
            image.close()
    data, size, quality = _encode(rt, frame, max_long_edge, max_bytes)
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0)
    with os.fdopen(os.open(output, flags, 0o600), 'wb') as out:
        out.write(data)
    return {'mimeType': 'image/jpeg', 'width': size[0], 'height': size[1], 'sourceWidth': source_size[0],
            'sourceHeight': source_size[1], 'bytes': len(data), 'quality': quality,
            'elapsedMs': round((time.monotonic() - started) * 1000)}


def main(argv=None):
    parser = argparse.ArgumentParser(description='Downscale one uploaded raster to a bounded JPEG (isolation boundary only).')
    parser.add_argument('--input', required=True)
    parser.add_argument('--output', required=True)
    parser.add_argument('--max-long-edge', type=int, default=3072)
    parser.add_argument('--max-bytes', type=int, default=4 * 1024 * 1024)
    args = parser.parse_args(argv)
    ocr = _ocr_module()
    try:
        record = fit(args.input, args.output, args.max_long_edge, args.max_bytes)
    except ocr.Refusal as refusal:
        print(json.dumps({'protocol': PROTOCOL, **refusal.payload}), file=sys.stderr)
        return refusal.code
    print(json.dumps({'protocol': PROTOCOL, **record}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
