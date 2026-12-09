"""Checks the page images pdftoppm just wrote, inside the same VM command (CommandRunner.renderPdfPageRange).

Each `<prefix>-<page>.<ext>` must be one complete image of the planned format: its chunk or segment structure ends exactly
at the end of the file (PNG: IHDR .. IDAT .. IEND; JPEG: SOI .. frame, scan data .. EOI), Pillow decodes every pixel of
it without a truncation error, and its decoded size is within the planned long edge. Any failure exits 1, so the command
fails and the host never receives a partial image as a success. Run with `python3 -I -c "$(cat render_check.py)"` style
inline text (the VM image needs no new file): argv is prefix, ext (png | jpg), max edge.
"""
import glob
import io
import os
import struct
import subprocess
import sys

from PIL import Image, ImageFile

ImageFile.LOAD_TRUNCATED_IMAGES = False
Image.MAX_IMAGE_PIXELS = 16_000_000
MAX_BYTES = 64 * 1024 * 1024


def png_complete(b):
    if b[:8] != b'\x89PNG\r\n\x1a\n':
        return False
    pos, idat, first = 8, False, True
    while pos + 12 <= len(b):
        n, kind = struct.unpack('>I4s', b[pos:pos + 8])
        end = pos + 12 + n
        if end > len(b) or (first and kind != b'IHDR'):
            return False
        first = False
        idat = idat or kind == b'IDAT'
        if kind == b'IEND':
            return idat and end == len(b)
        pos = end
    return False


def jpeg_complete(b):
    if b[:2] != b'\xff\xd8':
        return False
    pos, scans, frame = 2, 0, False
    while pos + 2 <= len(b):
        if b[pos] != 0xFF:
            return False
        marker = b[pos + 1]
        if marker == 0xFF:
            pos += 1
            continue
        if marker == 0xD9:
            return frame and scans > 0 and pos + 2 == len(b)
        if 0xD0 <= marker <= 0xD7 or marker == 0x01:
            pos += 2
            continue
        if pos + 4 > len(b):
            return False
        n = struct.unpack('>H', b[pos + 2:pos + 4])[0]
        if n < 2 or pos + 2 + n > len(b):
            return False
        frame = frame or (0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC))
        pos += 2 + n
        if marker == 0xDA:
            if not frame:
                return False
            scans += 1
            scan_start = pos
            while True:
                pos = b.find(b'\xff', pos)
                if pos < 0 or pos + 1 >= len(b):
                    return False
                following = b[pos + 1]
                if following == 0x00 or 0xD0 <= following <= 0xD7:
                    pos += 2
                elif following == 0xFF:
                    pos += 1
                else:
                    break
            if pos == scan_start:  # a scan header followed straight by a marker carries no image data
                return False
    return False


def check(path, ext, edge):
    if os.path.islink(path) or not os.path.isfile(path) or os.path.getsize(path) > MAX_BYTES:
        return 'not a bounded regular file'
    with open(path, 'rb') as handle:
        data = handle.read(MAX_BYTES + 1)
    if not (png_complete(data) if ext == 'png' else jpeg_complete(data)):
        return 'incomplete image structure'
    with Image.open(io.BytesIO(data)) as image:
        if image.format != ('PNG' if ext == 'png' else 'JPEG'):
            return f'decoded as {image.format}'
        width, height = image.size
        if width < 1 or height < 1 or max(width, height) > edge + 1 or min(width, height) > edge:
            return f'decoded size {width}x{height} out of range'
        if ext == 'png':
            image.load()
            return None
    # Every macroblock decoded, any corruption or early end an error: the JPEG demuxer only, read from the file itself.
    result = subprocess.run(
        ['ffmpeg', '-nostdin', '-hide_banner', '-v', 'error', '-err_detect', 'explode', '-xerror',
         '-f', 'jpeg_pipe', '-i', path, '-f', 'null', '-'],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=30, check=False)
    if result.returncode != 0 or result.stderr.strip():
        return 'JPEG decode failed: ' + result.stderr.decode('utf-8', 'replace').strip()[:160]
    return None


def main(argv):
    prefix, ext, edge = argv[1], argv[2], int(argv[3])
    if ext not in ('png', 'jpg') or not 1 <= edge <= 4000:
        print('render check: invalid arguments', file=sys.stderr)
        return 2
    files = sorted(glob.glob(glob.escape(prefix) + '-*.' + ext))
    if not files:
        print('render check: no page image written', file=sys.stderr)
        return 1
    for path in files:
        try:
            problem = check(path, ext, edge)
        except Exception as error:  # Pillow's decode errors: truncated data, bad Huffman tables, broken zlib streams
            problem = f'{type(error).__name__}: {error}'[:200]
        if problem:
            print(f'render check: {os.path.basename(path)}: {problem}', file=sys.stderr)
            return 1
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
