"""Score page-aligned PDF extractions against a JSON Lines reference manifest."""
import argparse
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
from statistics import mean

from furniture import repeated_edge_signatures
from scorer_v4 import QUALITY
from scorer_v5 import TABLE_COMPONENTS, VERSION, score_markdown

METRICS = [*QUALITY, *TABLE_COMPONENTS, "halluc", "hallucGate", "quality", "qualityMean"]


def load_references(path):
    data = path.read_bytes()
    references = {}
    for line_no, line in enumerate(data.decode("utf-8").split("\n"), 1):
        if not line.strip():
            continue
        row = json.loads(line)
        if not isinstance(row, dict):
            raise ValueError(f"Expected an object on reference line {line_no}")
        name, pages = row.get("file"), row.get("pages")
        if (not isinstance(name, str) or not name.lower().endswith(".pdf") or
                any(char in name for char in "/\\:\r\n\0")):
            raise ValueError(f"Invalid PDF basename on reference line {line_no}")
        target = name[:-4] + ".md"
        if target.casefold() in references:
            raise ValueError(f"Duplicate output mapping on reference line {line_no}")
        if not isinstance(pages, list) or not pages:
            raise ValueError(f"Expected a nonempty page array on reference line {line_no}")
        for index, page in enumerate(pages, 1):
            if page is None:
                continue
            if isinstance(page, str) and "\f" not in page:
                continue
            if (isinstance(page, dict) and page.get("scope") in ("tables", "math") and
                    isinstance(page.get("markdown"), str) and "\f" not in page["markdown"]):
                continue
            raise ValueError(f"Invalid reference for {name}, page {index}")
        references[target.casefold()] = (name, target, pages)
    if not references or all(page is None for _, _, pages in references.values() for page in pages):
        raise ValueError("Expected at least one labeled page")
    return references.values(), sha256(data).hexdigest()


def prediction_pages(path, count):
    try:
        data = path.read_bytes()
    except FileNotFoundError:
        return [""] * count, "missing", None
    digest = sha256(data).hexdigest()
    try:
        markdown = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        return [""] * count, "invalid_utf8", digest
    pages = markdown.split("\f")
    while len(pages) > count and not pages[-1].strip():
        pages.pop()
    if len(pages) != count:
        return [""] * count, "page_count_mismatch", digest
    return [page.strip() for page in pages], "matched", digest


def score_page(gold, predicted, furniture):
    if isinstance(gold, str):
        return score_markdown(gold, predicted, furniture=furniture)
    row = score_markdown(gold["markdown"], predicted, furniture=furniture)
    scope = gold["scope"]
    if row[scope] is None:
        raise ValueError(f"Scoped reference contains no scorable {scope}")
    # A partial reference cannot establish whether other content was omitted or invented.
    keep = {scope, *(TABLE_COMPONENTS if scope == "tables" else [])}
    for key in METRICS:
        if key not in keep:
            row[key] = None
    return {key: row[key] for key in keep} | {"quality": row[scope]}


def benchmark(reference_path, predictions, output):
    references, reference_hash = load_references(reference_path)
    if not predictions.is_dir():
        raise ValueError("Prediction directory does not exist")
    found = {path.name for path in predictions.iterdir() if path.is_file() and path.suffix.lower() == ".md"}
    unlisted = found - {target for _, target, _ in references}
    if unlisted:
        raise ValueError("Markdown outputs without manifest entries: " + ", ".join(sorted(unlisted)))
    output.mkdir(mode=0o700)
    values = {key: [] for key in METRICS}
    counts = Counter()
    ungraded = 0
    with (output / "pages.jsonl").open("w", encoding="utf-8") as out:
        for name, target, gold_pages in references:
            pages, status, digest = prediction_pages(predictions / target, len(gold_pages))
            furniture = repeated_edge_signatures([page if isinstance(page, str) else "" for page in gold_pages])
            for number, (gold, predicted) in enumerate(zip(gold_pages, pages), 1):
                if gold is None:
                    ungraded += 1
                    row = {}
                else:
                    counts[status] += 1
                    try:
                        row = score_page(gold, predicted, furniture)
                    except ValueError as error:
                        raise ValueError(f"{name}, page {number}: {error}") from error
                metrics = {key: row.get(key) for key in METRICS}
                for key, value in metrics.items():
                    if value is not None:
                        values[key].append(value)
                out.write(json.dumps({
                    "file": name, "page": number, "scope": gold.get("scope") if isinstance(gold, dict)
                    else ("full" if gold is not None else None),
                    "predictionStatus": status, "predictionSha256": digest, "metrics": metrics,
                    "details": row,
                }, ensure_ascii=False, allow_nan=False) + "\n")
    summary = {
        "scorer": VERSION,
        "referenceSha256": reference_hash,
        "labeledPagesByPredictionStatus": dict(counts),
        "unlabeledPages": ungraded,
        "metrics": {key: {"mean": mean(scores) if scores else None, "n": len(scores)}
                    for key, scores in values.items()},
    }
    (output / "summary.json").write_text(json.dumps(summary, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print(f"Scored {counts.total()} labeled pages. See {output / 'summary.json'}.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("references", type=Path, help="JSON Lines reference manifest")
    parser.add_argument("predictions", type=Path, help="flat folder of UTF-8 document Markdown")
    parser.add_argument("output", type=Path, help="new directory for pages.jsonl and summary.json")
    args = parser.parse_args()
    try:
        benchmark(args.references, args.predictions, args.output)
    except (ValueError, OSError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
