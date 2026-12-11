"""Decodes the page images pdftoppm just wrote, inside the same VM command (CommandRunner.renderPdfPageRange).

The command runs this only when its cheap screen finds the render suspect, or when a full check is asked for (a smaller
render retried for a byte budget, or DOCSLURP_PAGE_RENDER_FULL_CHECK): see PageRenderCheck. Each `<prefix>-<page>.<ext>` must
be one complete image of the planned format: its chunk or segment structure ends exactly at the end of the file (PNG: IHDR ..
IDAT .. IEND; JPEG: SOI .. frame, scan data .. EOI), it decodes in full (Pillow for PNG, ffmpeg's strict decoder for JPEG,
since libjpeg only warns on an early end), and its decoded size is within the planned long edge. Any failure exits 1, so
the command fails and the host never receives a partial image as a success. Run with `python3 -I -c "$(cat
render_check.py)"` style inline text (the VM image needs no new file): argv is prefix, ext (png | jpg), max edge.
"""
import glob
import io
import os
import struct
import subprocess
import sys

MAX_BYTES = 64 * 1024 * 1024
MAX_PIXELS = 16_000_000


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
    """The frame's (width, height) when the segments run SOI .. frame .. non-empty scan(s) .. EOI at the end, else None."""
    if b[:2] != b'\xff\xd8':
        return None
    pos, scans, frame = 2, 0, None
    while pos + 2 <= len(b):
        if b[pos] != 0xFF:
            return None
        marker = b[pos + 1]
        if marker == 0xFF:
            pos += 1
            continue
        if marker == 0xD9:
            return frame if frame and scans > 0 and pos + 2 == len(b) else None
        if 0xD0 <= marker <= 0xD7 or marker == 0x01:
            pos += 2
            continue
        if pos + 4 > len(b):
            return None
        n = struct.unpack('>H', b[pos + 2:pos + 4])[0]
        if n < 2 or pos + 2 + n > len(b):
            return None
        if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC) and n >= 7 and frame is None:
            height, width = struct.unpack('>HH', b[pos + 5:pos + 9])  # SOFn: length, precision, height, width
            frame = (width, height)
        pos += 2 + n
        if marker == 0xDA:
            if not frame:
                return None
            scans += 1
            scan_start = pos
            while True:
                pos = b.find(b'\xff', pos)
                if pos < 0 or pos + 1 >= len(b):
                    return None
                following = b[pos + 1]
                if following == 0x00 or 0xD0 <= following <= 0xD7:
                    pos += 2
                elif following == 0xFF:
                    pos += 1
                else:
                    break
            if pos == scan_start:  # a scan header followed straight by a marker carries no image data
                return None
    return None


def in_range(width, height, edge):
    return 1 <= width and 1 <= height and max(width, height) <= edge + 1 and min(width, height) <= edge and width * height <= MAX_PIXELS


def check(path, ext, edge):
    if os.path.islink(path) or not os.path.isfile(path) or os.path.getsize(path) > MAX_BYTES:
        return 'not a bounded regular file'
    with open(path, 'rb') as handle:
        data = handle.read(MAX_BYTES + 1)
    if ext == 'png':
        if not png_complete(data):
            return 'incomplete image structure'
        from PIL import Image, ImageFile  # only PNG decodes in Python; a JPEG check never pays for the import
        ImageFile.LOAD_TRUNCATED_IMAGES = False
        Image.MAX_IMAGE_PIXELS = MAX_PIXELS
        with Image.open(io.BytesIO(data)) as image:
            if image.format != 'PNG':
                return f'decoded as {image.format}'
            if not in_range(*image.size, edge):
                return f'decoded size {image.size[0]}x{image.size[1]} out of range'
            image.load()
        return None
    frame = jpeg_complete(data)
    if frame is None:
        return 'incomplete image structure'
    if not in_range(*frame, edge):
        return f'decoded size {frame[0]}x{frame[1]} out of range'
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
