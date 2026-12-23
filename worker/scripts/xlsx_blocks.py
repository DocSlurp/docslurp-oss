#!/usr/bin/env python3
"""How a sheet's rows divide into text and tables. One rule, shared by the Markdown the worker indexes (office_markdown.py)
and the row locators that cite it (xlsx_extract.py --structure-only), so a table in one is the same rows in the other.

A block is a run of adjacent non-empty rows; empty rows end it. Its first rows are lines of text when each holds a single
cell in the block's first column (the title and note people put above a table) and a row with two or more cells follows;
at most MAX_LEAD_LINES of them. The rest of the block is one table whose header is its first row. A block of nothing but
up to MAX_LEAD_LINES single cells is text (a footnote under a table).

Empty rows inside a table are spacing, not a new table: a block goes on with the table above it when it starts no further
left and its first row is data (it holds a number, date or boolean, which a header row does not) or it is one row of
several cells (a header has rows under it). A block that opens with a row of text starts over: text lines, then a table.
"""

MAX_LEAD_LINES = 3


def lead_lines(profile, first_column):
    """How many of a block's first rows are text. `profile` is (column of the first filled cell, filled cells) for the
    block's first MAX_LEAD_LINES + 1 rows; `first_column` is the leftmost filled column of the whole block."""
    lead = 0
    while lead < len(profile) and lead < MAX_LEAD_LINES and profile[lead] == (first_column, 1):
        lead += 1
    if lead < len(profile) and profile[lead][1] < 2:
        return 0        # a single-column list is a table, not a run of titles
    return lead


def continues_table(table_first_column, block_first_column, block_rows, first_row_cells, first_row_has_value):
    """Whether a block is more rows of the table above it (`table_first_column` is None when there is none)."""
    if table_first_column is None or block_first_column < table_first_column:
        return False
    return first_row_has_value or (block_rows == 1 and first_row_cells >= 2)
