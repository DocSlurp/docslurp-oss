"""Offline CPU orientation for document rasters. Called only inside the confined VM.
Originals are immutable; output is a lossless PNG derivative (optional when nothing changed). Model policy is CPU,
not calibrated for arbitrary photographs/diagrams. No OCR or arbitrary-angle deskew.
"""
import hashlib
import json
import math
import os
from pathlib import Path

MODEL_ID = 'PP-LCNet_x1_0_doc_ori'
MODEL_PATH = Path('/opt/docslurp/orientation/model.onnx')
MAX_PIXELS = 16_000_000
MAX_BYTES = 32 * 1024 * 1024
MIN_CONFIDENCE = 0.90
MIN_MARGIN = 0.50


def decision(scores):
    if len(scores) != 4 or any(not math.isfinite(float(x)) or not 0 <= x <= 1 for x in scores) or abs(sum(scores) - 1) > .01:
        raise ValueError('invalid orientation probabilities')
    ranking = sorted(range(4), key=lambda i: scores[i], reverse=True)
    top, second = ranking[:2]
    confidence, margin = float(scores[top]), float(scores[top] - scores[second])
    angle = top * 90
    return angle, confidence, margin, confidence >= MIN_CONFIDENCE and margin >= MIN_MARGIN


def _verified_model_digest(model_path):
    manifest = json.loads(model_path.with_name('manifest.json').read_text())
    digest = hashlib.sha256(model_path.read_bytes()).hexdigest()
    if manifest['model'] != MODEL_ID or digest != manifest['onnxSha256']:
        raise ValueError('orientation model hash mismatch')
    return digest


def _build_document_orientation(model_path, *, sideways_only=False):
    import numpy as np
    import onnxruntime as ort
    from PIL import Image

    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    options.inter_op_num_threads = 1
    options.log_severity_level = 3
    session = ort.InferenceSession(str(model_path), sess_options=options, providers=['CPUExecutionProvider'])
    means = np.array([.485, .456, .406], dtype=np.float32)
    deviations = np.array([.229, .224, .225], dtype=np.float32)

    def rgb_view(image):
        if image.mode == 'RGBA':
            background = Image.new('RGBA', image.size, (255, 255, 255, 255))
            return Image.alpha_composite(background, image).convert('RGB')
        return image if image.mode == 'RGB' else image.convert('RGB')

    def classify(image):
        image = rgb_view(image)
        scale = 256 / min(image.size)
        resized = image.resize((int(image.width * scale), int(image.height * scale)), Image.Resampling.BILINEAR)
        x, y = (resized.width - 224) // 2, (resized.height - 224) // 2
        pixels = np.asarray(resized.crop((x, y, x + 224, y + 224)), dtype=np.float32) / 255
        values = ((pixels - means) / deviations).transpose(2, 0, 1)[None]
        scores = session.run(None, {'x': values})[0].reshape(-1)
        return decision(scores.tolist())

    def correct(image):
        # Keep unsupported frames unchanged. Bound the crop and the rotated copy.
        if (min(image.size) < 64 or image.width * image.height > MAX_PIXELS
                or max(image.size) / min(image.size) > 8):
            return image, 'uncertain', 0, 0.0, 0.0
        sample = np.asarray(rgb_view(image).resize((64, 64)).convert('L'))
        if float(sample.std()) < 8:
            return image, 'uncertain', 0, 0.0, 0.0

        proposed, confidence, margin, confident = classify(image)
        if not confident:
            return image, 'uncertain', 0, confidence, margin
        if proposed == 0:
            return image, 'upright', 0, confidence, margin

        # Labels describe clockwise input rotation. PIL transpose is counterclockwise.
        transpose = {90: Image.Transpose.ROTATE_90, 180: Image.Transpose.ROTATE_180,
                     270: Image.Transpose.ROTATE_270}
        rotated = image.transpose(transpose[proposed])
        check, _, _, accepted = classify(rotated)
        if check == 0 and accepted:
            if sideways_only and proposed == 180:
                # Page direction alone cannot tell an upside-down page from some upright right-to-left forms. The
                # half turn is offered on the unturned image, for a caller that can read the page both ways.
                return image, 'upside-down', 180, confidence, margin
            return rotated, 'corrected', proposed, confidence, margin
        return image, 'uncertain', 0, confidence, margin

    return correct


def load_document_orientation(model_path=MODEL_PATH, *, expected_digest=None, sideways_only=False):
    """Load the pinned classifier once for use on already decoded frames."""
    digest = _verified_model_digest(model_path)
    if expected_digest is not None and digest != expected_digest:
        raise ValueError('unexpected OCR orientation model hash')
    return _build_document_orientation(model_path, sideways_only=sideways_only), digest


def normalize(source, output, model_path=MODEL_PATH, *, write_unchanged=True):
    """Write the upright PNG to output and return the decision. With write_unchanged=False, a JPEG or PNG whose pixels
    did not change (no turn, no EXIF transform) writes nothing: the caller reads the source. WebP is always written."""
    # Set before loading BLAS/runtime; keep model inference at one CPU thread.
    os.environ['OPENBLAS_NUM_THREADS'] = '1'
    os.environ['OMP_NUM_THREADS'] = '1'
    from PIL import Image, ImageOps
    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
    digest = _verified_model_digest(model_path)
    if Path(source).stat().st_size > MAX_BYTES:
        raise ValueError('orientation input exceeds byte limit')
    with Image.open(source) as input_image:
        if input_image.format not in ('PNG', 'JPEG', 'WEBP') or getattr(input_image, 'n_frames', 1) != 1:
            raise ValueError('unsupported orientation raster')
        width, height = input_image.size
        if width < 1 or height < 1 or width * height > MAX_PIXELS:
            raise ValueError('orientation pixel limit')
        exif = input_image.getexif().get(274, 1)
        if exif not in range(1, 9):
            raise ValueError('invalid EXIF orientation')
        # Classify the displayed pixels. The OCR frame decoder has applied EXIF already.
        image = ImageOps.exif_transpose(input_image)
        image = image.convert('RGBA' if 'A' in image.getbands() or 'transparency' in image.info else 'RGB')
        width, height = image.size
        correct = _build_document_orientation(model_path)
        image, status, angle, confidence, margin = correct(image)
        changed = status == 'corrected' or exif != 1
        if changed or write_unchanged or input_image.format == 'WEBP':
            image.save(output, format='PNG')
            if Path(output).stat().st_size > 64 * 1024 * 1024:
                raise ValueError('orientation output exceeds limit')
        return {'model': MODEL_ID, 'modelSha256': digest, 'status': status,
                'inputClockwiseDegrees': angle, 'correctionClockwiseDegrees': (360-angle)%360,
                'confidence': confidence, 'margin': margin, 'width': image.width, 'height': image.height,
                'sourceWidth': width, 'sourceHeight': height, 'exifOrientation': exif,
                'exifApplied': exif != 1, 'mimeType': 'image/png'}
