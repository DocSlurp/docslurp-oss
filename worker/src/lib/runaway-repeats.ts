/**
 * Page readers can fall into a loop and repeat one short pattern (`☐ `, `0`, `\cdots`, one word), or count (`1-2-3-4-…`),
 * until something else breaks it, then read the rest of the page normally. The page is worth keeping; the loop is not on it.
 */

/** No printed page repeats a short pattern this long: leaders and form rules stay under 200 characters. */
const RUNAWAY_MIN_CHARS = 500;
const RUNAWAY_MAX_PERIOD = 24;
/** No printed line counts this far in even steps: years, number lines and answer keys stay well under 200 numbers. */
const RUNAWAY_MIN_COUNT = 300;
const COUNT_MAX_SEPARATOR = 4;
/** Enough to show what was there, and still a valid Markdown rule or table separator when the pattern is a dash. */
const RUNAWAY_KEEP = 3;

/**
 * The text with each runaway run cut to its first repeats, and how many characters went. A run of letters or digits ends
 * in an ellipsis, so `$1000…` is not mistaken for a printed amount, and so does a count. Table markup is never touched:
 * empty cells repeat on real pages. One pass per period and one for counts (reader text is customer-influenced, so no
 * backtracking regex runs over it).
 */
export function collapseRunawayRepeats(text: string): { text: string; removedChars: number } {
  let out = text, removedChars = 0;
  for (let period = 1; period <= RUNAWAY_MAX_PERIOD && out.length >= RUNAWAY_MIN_CHARS; period += 1) {
    const parts: string[] = [];
    let copied = 0, start = 0;
    for (let at = period; at <= out.length; at += 1) {
      if (at < out.length && out[at] === out[at - period]) continue;
      // out[start, at) repeats with this period.
      if (at - start >= RUNAWAY_MIN_CHARS) {
        const unit = out.slice(start, start + period);
        if (/\S/.test(unit) && !/[<>|\n]/.test(unit)) {
          const kept = out.slice(start, start + period * RUNAWAY_KEEP).trimEnd() + (/[\p{L}\p{N}]/u.test(unit) && !unit.includes("\\") ? "…" : "");
          // A space the run ended with still separates it from what follows.
          const tail = /\s/.test(out[at - 1]!) ? out[at - 1]! : "";
          parts.push(out.slice(copied, start), kept, tail);
          removedChars += at - start - kept.length - tail.length;
          copied = at;
        }
      }
      start = at - period + 1;
    }
    if (parts.length) out = parts.join("") + out.slice(copied);
  }
  const counted = cutRunawayCounts(out);
  return { text: counted, removedChars: removedChars + out.length - counted.length };
}

/** Cuts runs of numbers on one line that differ by one constant step and share one separator (one forward scan). */
function cutRunawayCounts(text: string): string {
  const parts: string[] = [];
  let copied = 0;
  // The current run: where its kept numbers end, its length, step and separator.
  let keptEnd = 0, length = 0, step = 0, separator = "";
  let previousEnd = 0, previous = Number.NaN;
  const close = () => {
    if (length < RUNAWAY_MIN_COUNT) return;
    parts.push(text.slice(copied, keptEnd), "…");
    copied = previousEnd;
  };
  for (const match of text.matchAll(/\d+/g)) {
    const value = match[0].length <= 12 ? Number(match[0]) : Number.NaN;
    const end = match.index + match[0].length;
    const between = match.index - previousEnd <= COUNT_MAX_SEPARATOR ? text.slice(previousEnd, match.index) : "\n";
    const difference = value - previous;
    if (length >= 2 && difference === step && between === separator) {
      length += 1;
      if (length === RUNAWAY_KEEP) keptEnd = end;
    } else {
      // The last number can be cut short (`…-1038-103`): it is the loop's too.
      if (between === separator && String(previous + step).startsWith(match[0])) previousEnd = end;
      close();
      // NaN (no usable previous number) never pairs; neither do table cells, lines or equal numbers.
      const pairs = Math.abs(difference) > 0 && !/[<>|\n]/.test(between);
      length = pairs ? 2 : 1;
      step = difference;
      separator = between;
    }
    previousEnd = end;
    previous = value;
  }
  close();
  return parts.length ? parts.join("") + text.slice(copied) : text;
}
