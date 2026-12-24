"""Stage PaddlePaddle's official ONNX export during the image build only."""
import hashlib
import json
from pathlib import Path
import sys
from urllib.request import urlopen

MODEL = "PP-LCNet_x1_0_doc_ori"
REVISION = "7330ab7039123e46af2dc03154b9969aa412c61d"
URL = f"https://huggingface.co/PaddlePaddle/{MODEL}_onnx/resolve/{REVISION}/inference.onnx"
SIZE = 6_788_069
SHA256 = "af9a0a4f317ff0709ce752067807f819cb15d883f8ecad89f28df1c6ee2d9c92"


def stage(out: Path):
    with urlopen(URL, timeout=90) as response:
        model = response.read(SIZE + 1)
    if len(model) != SIZE or hashlib.sha256(model).hexdigest() != SHA256:
        raise ValueError("orientation model size or hash mismatch")
    out.mkdir(parents=True, exist_ok=True)
    (out / "model.onnx").write_bytes(model)
    (out / "manifest.json").write_text(json.dumps({
        "model": MODEL, "license": "Apache-2.0", "sourceRevision": REVISION,
        "source": URL, "onnxSha256": SHA256,
    }) + "\n")


if __name__ == "__main__":
    stage(Path(sys.argv[1]))
