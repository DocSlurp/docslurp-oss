#!/usr/bin/env python3
"""Markdown from Office Open XML files, run in the parser sandbox like every other host parser.

--kind docx  Pandoc's docx reader (`--sandbox`, no network or file access beyond the input), then the source context
             body extraction omits (headers, footers, comments, link targets; office_context.py).
--kind pptx  python-pptx: one page per slide, separated by form feeds so page alignment holds (slide count = pages).
             Slide title as a heading, body text, tables as GFM tables, speaker notes.
--kind xlsx  openpyxl (read-only, cached values, formulas never evaluated): each sheet's cells as the sheet displays them
             (xlsx_number_format.py), a title or note above a table as text, one GFM table per run of adjacent rows,
             then the formula and source context appendix (office_context.py).

Nothing here OCRs, renders, runs macros, evaluates formulas or follows links. Output is bounded.
"""
import argparse
import os
import subprocess
import sys
import unicodedata

# The sibling modules (office_context.py, xlsx_formula_context.py) live next to this script, in the root-owned scripts
# directory; resolve them from there even under `python3 -I`.
SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))

MAX_OUTPUT_CHARS = 64_000_000
MAX_SLIDES = 10_000
MAX_SHEET_COLS = 512
PANDOC_TIMEOUT_S = 240


def cell(value):
    """One GFM table cell: pipes escaped, line breaks kept as <br>."""
    text = "" if value is None else str(value)
    return text.replace("\\", "\\\\").replace("|", "\\|").replace("\r\n", "\n").replace("\r", "\n").strip().replace("\n", "<br>")


def gfm_table(rows, keep_empty_rows=False):
    """Rows (lists of strings) as a GFM table, the first row as its header. Empty when there are no rows. A sheet keeps a
    row whose cells all display as nothing (`keep_empty_rows`), so its rows stay the rows the locator sidecar counts."""
    if not keep_empty_rows:
        rows = [row for row in rows if any(c.strip() for c in row)]
    if not rows:
        return ""
    width = max(len(row) for row in rows)
    padded = [row + [""] * (width - len(row)) for row in rows]
    lines = ["| " + " | ".join(padded[0]) + " |", "| " + " | ".join(["---"] * width) + " |"]
    lines += ["| " + " | ".join(row) + " |" for row in padded[1:]]
    return "\n".join(lines)


def heading_text(text):
    return " ".join(text.split())


def context_appendix(path):
    """office_context.py's appendix, or empty when the file has none or it cannot be read (never fails the body)."""
    try:
        if SCRIPTS_DIR not in sys.path:
            sys.path.insert(0, SCRIPTS_DIR)
        from office_context import office_context
        return office_context(path).rstrip()
    except Exception as error:  # noqa: BLE001 - the appendix is optional; the body is the extraction
        print(f"[office-markdown] source context unavailable: {type(error).__name__}", file=sys.stderr)
        return ""


def docx_markdown(path):
    result = subprocess.run(
        ["pandoc", "--sandbox", "-f", "docx", "-t", "gfm", "--wrap=none", "--", path],
        capture_output=True, timeout=PANDOC_TIMEOUT_S, check=False,
    )
    if result.returncode != 0:
        sys.stderr.write(result.stderr.decode("utf-8", "replace")[-2000:])
        raise SystemExit(f"pandoc exited {result.returncode}")
    return result.stdout.decode("utf-8", "replace").rstrip()


def safe(fn, default=None):
    """python-pptx accessors raise on unusual shapes (NotImplementedError, ValueError, KeyError...)."""
    try:
        return fn()
    except Exception:  # noqa: BLE001
        return default


def shape_blocks(shape, depth=0):
    """Markdown blocks of one shape, groups flattened (bounded depth)."""
    if depth < 6 and safe(lambda: shape.shape_type, None) == 6 and safe(lambda: shape.shapes, None) is not None:
        return [block for child in safe(lambda: list(shape.shapes), []) for block in shape_blocks(child, depth + 1)]
    if safe(lambda: shape.has_table, False):
        rows = safe(lambda: [[cell(c.text) for c in row.cells] for row in shape.table.rows], [])
        table = gfm_table(rows)
        return [table] if table else []
    if not safe(lambda: shape.has_text_frame, False):
        return []
    body = safe(lambda: shape.is_placeholder and shape.placeholder_format.type is not None and int(shape.placeholder_format.type) in (2, 7), False)
    lines = []
    for paragraph in safe(lambda: list(shape.text_frame.paragraphs), []):
        text = safe(lambda: "".join(run.text for run in paragraph.runs) or paragraph.text, "")
        text = " ".join((text or "").split())
        if not text:
            continue
        level = safe(lambda: int(paragraph.level), 0) or 0
        lines.append(("  " * min(level, 8) + "- " + text) if body or level > 0 else text)
    if not lines:
        return []
    return ["\n".join(lines)] if body else ["\n\n".join(lines)]


def pptx_markdown(path):
    from pptx import Presentation

    prs = Presentation(path)
    pages = []
    for number, slide in enumerate(prs.slides, start=1):
        if number > MAX_SLIDES:
            raise SystemExit(f"presentation exceeds {MAX_SLIDES} slides")
        title_shape = safe(lambda: slide.shapes.title, None)
        title = heading_text(safe(lambda: title_shape.text_frame.text, "") or "") if title_shape is not None else ""
        blocks = [f"## {title}" if title else f"## Slide {number}"]
        for shape in safe(lambda: list(slide.shapes), []):
            if title_shape is not None and safe(lambda: shape.shape_id == title_shape.shape_id, False):
                continue
            blocks += shape_blocks(shape)
        if safe(lambda: slide.has_notes_slide, False):
            notes = safe(lambda: slide.notes_slide.notes_text_frame.text.strip(), "")
            if notes:
                blocks += ["### Notes", notes]
        pages.append("\n\n".join(blocks))
    return "\n\f\n".join(pages)


# The appendix opens with one of these headings and its prose line (lib/office-page-count.ts, the SDK's text-first copy):
# a cell must never write that pair, whatever the sheet it sits on is called.
APPENDIX_PROSE = ("Formulas are source expressions", "Source-authored metadata")
BLOCK_OPENERS = frozenset("#|`~<>-*+=_")
INVISIBLE = "\ufeff\u200b\u200c\u200d\u2060\u00ad"


def paragraph(value):
    """A lone sheet cell (a title or note above a table) as one line of text. Its first character is escaped when it could
    open a block that is not a paragraph (a heading, a table row, a code fence, an HTML block), or when the text opens like
    the appendix: sheet sections, tables and the appendix are found by their syntax (lib/office-page-count.ts,
    lib/office-structure.ts), and no cell may forge one."""
    text = "" if value is None else str(value)
    # The reader NFC-normalises and trims each line (lib/canonical-document.ts), so the test runs on that form: invisible
    # leading characters are dropped and compatibility forms that normalise to a backtick are caught.
    text = unicodedata.normalize("NFC", text.replace("\r\n", "\n").replace("\r", "\n"))
    text = text.lstrip(INVISIBLE + " \t\n").rstrip().replace("\n", "<br>")
    if text[:1] in BLOCK_OPENERS or text.startswith(APPENDIX_PROSE):
        return "\\" + text
    return text


def sheet_markdown(rows):
    """A sheet's rows as Markdown blocks (xlsx_blocks.py): title and note cells as lines of text, each table as one GFM
    table whose header is its own first row. `rows` yields (displayed cells, filled columns, has a non-text value) per
    non-empty row and None for a run of empty rows. "Filled" is the stored value, as xlsx_extract.py reads it, so a number
    whose format displays nothing still holds its place and the blocks here are the blocks the locator sidecar lists."""
    from xlsx_blocks import MAX_LEAD_LINES, continues_table, lead_lines
    parts, block, table = [], [], None

    def flush_table():
        if table is not None:
            markdown = gfm_table([[cell(c) for c in row[table["first"]:]] for row in table["rows"]], keep_empty_rows=True)
            if markdown:
                parts.append(markdown)

    def close_block():
        nonlocal table
        if block:
            cells = [row for row, _, _ in block]
            filled = [columns for _, columns, _ in block]
            first = min(columns[0] for columns in filled)
            if continues_table(table["first"] if table else None, first, len(cells), len(filled[0]), block[0][2]):
                table["rows"] += cells
            else:
                flush_table()
                lead = lead_lines([(columns[0], len(columns)) for columns in filled[:MAX_LEAD_LINES + 1]], first)
                parts.extend(text for text in (paragraph(row[first]) for row in cells[:lead]) if text)
                table = {"first": first, "rows": cells[lead:]} if cells[lead:] else None
        del block[:]

    for row in rows:
        if row is None:
            close_block()
        else:
            block.append(row)
    close_block()
    flush_table()
    return parts


def sheet_rows(sheet, display):
    """Each non-empty row as (cells as the sheet shows them, filled columns, has a non-text value); None once for a run
    of empty rows. A cell is filled when it stores a value (a string of only spaces is empty), as in xlsx_extract.py."""
    empty = True
    # Cells, not values_only: the number format applied to the stored value is what the sheet shows ("$1,234.50" and
    # "5.5%", not 1234.5 and 0.055). A chart sheet has no cells.
    for row in (sheet.iter_rows(min_row=1, min_col=1, max_col=MAX_SHEET_COLS) if hasattr(sheet, "iter_rows") else ()):
        shown, filled, has_value = [], [], False
        for index, c in enumerate(row):
            value = c.value
            if value is None:
                shown.append("")
                continue
            if type(value) is str:
                if value.strip() == "":
                    shown.append("")
                    continue
                shown.append(value)
            else:
                try:
                    code = c.number_format
                except Exception:  # a style index or format id the workbook never defines
                    code = "General"
                shown.append(display(value, code))
                has_value = True
            filled.append(index)
        if filled:
            # Rows end at their last filled cell.
            empty = False
            yield shown[:filled[-1] + 1], filled, has_value
        elif not empty:
            # Empty rows are one break, however many there are: a stray cell far down the sheet must not become
            # thousands of empty table rows.
            empty = True
            yield None


def xlsx_markdown(path):
    import openpyxl
    if SCRIPTS_DIR not in sys.path:
        sys.path.insert(0, SCRIPTS_DIR)
    from xlsx_number_format import display

    workbook = openpyxl.load_workbook(path, read_only=True, data_only=True)
    sections = []
    for name in workbook.sheetnames:
        parts = sheet_markdown(sheet_rows(workbook[name], display))
        sections.append("\n\n".join([f"## {heading_text(name)}"] + parts))
    return "\n\n".join(sections)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--kind", required=True, choices=["docx", "pptx", "xlsx"])
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()

    try:
        body = {"docx": docx_markdown, "pptx": pptx_markdown, "xlsx": xlsx_markdown}[args.kind](args.input)
    except ImportError as error:
        raise SystemExit(f"missing dependency: {error.name}")
    if args.kind in ("docx", "xlsx"):
        appendix = context_appendix(args.input)
        if appendix:
            body = f"{body}\n\n{appendix}" if body else appendix
    if len(body) > MAX_OUTPUT_CHARS:
        raise SystemExit(f"markdown exceeds {MAX_OUTPUT_CHARS} characters")
    with open(args.output, "w", encoding="utf-8") as handle:
        handle.write(body + "\n")


if __name__ == "__main__":
    main()
