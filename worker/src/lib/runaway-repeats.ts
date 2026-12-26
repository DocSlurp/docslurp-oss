/**
 * Page readers can fall into a loop and repeat one short pattern (`☐ `, `0`, `\cdots`, one word) until something else
 * breaks it, then read the rest of the page normally. The page is worth keeping; the loop is not on it.
 */

/** No printed page repeats a short pattern this long: leaders and form rules stay under 200 characters. */
const RUNAWAY_MIN_CHARS = 500;
const RUNAWAY_MAX_PERIOD = 24;
/** Enough to show what was there, and still a valid Markdown rule or table separator when the pattern is a dash. */
const RUNAWAY_KEEP = 3;

/**
 * The text with each runaway run cut to its first repeats, and how many characters went. A run of letters or digits ends
 * in an ellipsis, so `$1000…` is not mistaken for a printed amount. Table markup is never touched: empty cells repeat on
 * real pages. One pass per period (reader text is customer-influenced, so no backtracking regex runs over it).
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
  return { text: out, removedChars };
}
