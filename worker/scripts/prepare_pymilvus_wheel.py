#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Reproduce the reviewed local PyMilvus dependency-metadata repair.

No upstream package code or build hook executes. Runtime code and licenses stay
unchanged. This is a locally versioned derivative, not an upstream release.
"""
import argparse
import base64
import csv
import hashlib
import io
import pathlib
import urllib.request
import zipfile

SOURCE_URL = "https://files.pythonhosted.org/packages/88/76/7155ce419d3a4525571b27e317c80b2f69b874ce75bdecfb9ffe3fe3b6ab/pymilvus-3.0.2-py3-none-any.whl"
SOURCE_SHA256 = "0ec7ca3a7d24d2ce13b2610c577f0978b08f461176222ea4dc1440375efc1cea"
OUTPUT_SHA256 = "ebc1bd963758a4ec4410c34d0890333c1b4275257d927a0e0e72208e708b8241"
FILENAME = "pymilvus-3.0.2+security1-py3-none-any.whl"


def digest(data):
    return "sha256=" + base64.urlsafe_b64encode(hashlib.sha256(data).digest()).decode().rstrip("=")


def prepare(source):
    if hashlib.sha256(source).hexdigest() != SOURCE_SHA256:
        raise ValueError("PyMilvus source wheel checksum mismatch")
    with zipfile.ZipFile(io.BytesIO(source)) as archive:
        entries = {n: archive.read(n) for n in archive.namelist() if not n.endswith("/")}
    old = "pymilvus-3.0.2.dist-info/"
    new = "pymilvus-3.0.2+security1.dist-info/"
    for name, checksum, size in csv.reader(io.StringIO(entries[old + "RECORD"].decode())):
        if checksum and (digest(entries[name]) != checksum or len(entries[name]) != int(size)):
            raise ValueError("PyMilvus source RECORD mismatch")
    result = {}
    for name, data in entries.items():
        if name == old + "RECORD":
            continue
        if name.endswith(("RECORD.jws", "RECORD.p7s")):
            raise ValueError("Cannot retain an upstream signature on a derivative")
        destination = name.replace(old, new, 1) if name.startswith(old) else name
        if name == old + "METADATA":
            metadata = data.decode()
            if metadata.count("Version: 3.0.2\n") != 1 or metadata.count("Requires-Dist: orjson>=3.10.15\n") != 1:
                raise ValueError("Unexpected PyMilvus dependency metadata")
            data = metadata.replace("Version: 3.0.2\n", "Version: 3.0.2+security1\n").replace(
                "Requires-Dist: orjson>=3.10.15\n", "Requires-Dist: meteorjson-orjson==0.1.0\n"
            ).encode()
        result[destination] = data
    record = io.StringIO(newline="")
    writer = csv.writer(record, lineterminator="\n")
    for name, data in sorted(result.items()):
        writer.writerow([name, digest(data), len(data)])
    writer.writerow([new + "RECORD", "", ""])
    result[new + "RECORD"] = record.getvalue().encode()
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for name, data in sorted(result.items()):
            info = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
            info.external_attr = 0o644 << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(info, data)
    data = output.getvalue()
    if hashlib.sha256(data).hexdigest() != OUTPUT_SHA256:
        raise ValueError("Derivative checksum differs from the reviewed artifact")
    return data


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", required=True, type=pathlib.Path)
    parser.add_argument("--source", type=pathlib.Path, help="Use the exact cached source wheel for offline provisioning")
    args = parser.parse_args()
    if args.source:
        source = args.source.read_bytes()
    else:
        with urllib.request.urlopen(SOURCE_URL, timeout=60) as response:
            source = response.read(2 * 1024 * 1024)
    data = prepare(source)
    args.output_dir.mkdir(parents=True, exist_ok=True)
    target = args.output_dir / FILENAME
    target.write_bytes(data)
    print(target)


if __name__ == "__main__":
    main()
