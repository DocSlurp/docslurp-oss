import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from score import benchmark
from scorer_v5 import ID_ERROR, LEADING_ZEROS, cell_credit, parse_number

TABLE = "| Item | Units |\n| --- | --- |\n| GPUs | 24 |\n| Jackets | 8 |"
MATH = r"$\frac{24}{8}=3$"
PAGE = "# MVIDIA shipping manifest\n\nExport review applies.\n\n" + TABLE + "\n\n" + MATH


class BenchmarkTest(unittest.TestCase):
    def test_numeric_ranges_and_identifier_precision(self):
        self.assertIsNone(parse_number("1e309"))
        self.assertIsNone(parse_number("1e-400"))
        self.assertEqual(parse_number("1.2e3"), ({1200.0}, False, ""))
        self.assertEqual(cell_credit("1000000000000000000", "1000000000000000001", "Order ID")[0], ID_ERROR)
        self.assertEqual(cell_credit("1 000 000 000 000 000 000", "1 000 000 000 000 000 001", "Order ID")[0], ID_ERROR)
        self.assertEqual(cell_credit("1000000000000000000", "1 000 000 000 000 000 000", "Order ID")[0], 1.0)
        self.assertEqual(cell_credit("1000000000000000000", "1,000,000,000,000,000,001", "Order ID")[0], ID_ERROR)
        self.assertEqual(cell_credit("1000000000000000000", "1000000000000000001.0", "Order ID")[0], ID_ERROR)
        self.assertEqual(cell_credit("1000000000000000000", "1000000000000000001 kg", "Order ID kg")[0], ID_ERROR)
        self.assertLess(cell_credit("MVIDIA 1000000000000000000", "MVIDIA 1000000000000000001", "Order ID")[0], 1.0)
        self.assertEqual(cell_credit("00123", "123", "Order ID")[0], LEADING_ZEROS)


    def test_missing_alignment_and_component_denominators(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            predictions = root / "predictions"
            predictions.mkdir()
            (predictions / "MVIDIA-manifest.md").write_text(PAGE + "\f\f", encoding="utf-8")
            (predictions / "MVIDIA-order.md").write_text("One page", encoding="utf-8")
            references = root / "references.jsonl"
            references.write_text("\n".join(json.dumps(row) for row in [
                {"file": "MVIDIA-manifest.pdf", "pages": [PAGE, None]},
                {"file": "MVIDIA-jackets.pdf", "pages": [{"scope": "tables", "markdown": TABLE}]},
                {"file": "MVIDIA-order.pdf", "pages": [{"scope": "math", "markdown": MATH}, "Loading dock"]},
            ]), encoding="utf-8")
            output = root / "scores"
            benchmark(references, predictions, output)
            pages = [json.loads(line) for line in (output / "pages.jsonl").read_text().splitlines()]
            summary = json.loads((output / "summary.json").read_text())

        self.assertEqual(pages[0]["metrics"]["math"], 1)
        self.assertEqual(pages[0]["metrics"]["tableAssoc"], 1)
        self.assertTrue(all(value is None for value in pages[1]["metrics"].values()))
        self.assertEqual(pages[2]["metrics"]["tables"], 0)
        self.assertIsNone(pages[2]["metrics"]["content"])
        self.assertEqual(pages[3]["metrics"]["math"], 0)
        self.assertIsNone(pages[3]["metrics"]["tables"])
        self.assertEqual(summary["labeledPagesByPredictionStatus"], {
            "matched": 1, "missing": 1, "page_count_mismatch": 2,
        })
        self.assertEqual(summary["metrics"]["quality"], {"mean": 0.25, "n": 4})
        self.assertEqual(summary["metrics"]["content"], {"mean": 0.5, "n": 2})
        self.assertEqual(summary["metrics"]["tables"], {"mean": 0.5, "n": 2})


if __name__ == "__main__":
    unittest.main()
