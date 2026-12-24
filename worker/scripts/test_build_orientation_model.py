import hashlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import build_orientation_model as model


class OrientationExport(unittest.TestCase):
    def test_runtime_and_retry_policy_pin_the_export(self):
        worker = Path(__file__).resolve().parents[1]
        self.assertIn(f"OCR_ORIENTATION_MODEL_SHA256 = '{model.SHA256}'",
                      (worker / "scripts/docslurp_ocr.py").read_text())
        self.assertIn(f"pp-lcnet-quarter-turn@4:{model.SHA256}",
                      (worker / "src/ocr/orientation-policy.ts").read_text())

    def test_checks_before_writing(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "orientation"
            digest = hashlib.sha256(b"good").hexdigest()
            with patch.multiple(model, SIZE=4, SHA256=digest):
                for data in (b"bad", b"evil", b"good!"):
                    with patch.object(model, "urlopen", return_value=io.BytesIO(data)):
                        with self.assertRaises(ValueError):
                            model.stage(out)
                        self.assertFalse(out.exists())
                with patch.object(model, "urlopen", return_value=io.BytesIO(b"good")):
                    model.stage(out)
                self.assertEqual((out / "model.onnx").read_bytes(), b"good")
                manifest = json.loads((out / "manifest.json").read_text())
                self.assertEqual(manifest["onnxSha256"], digest)
                self.assertIn(model.REVISION, manifest["source"])


if __name__ == "__main__":
    unittest.main()
