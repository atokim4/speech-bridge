/**
 * Splits text into pieces of at most `maxChars` code points, preferring sentence ends, then clause marks, then
 * spaces, and only cutting inside a word when a single word is longer than the limit. Whitespace runs collapse
 * to one space; text without spaces between sentences (Chinese, Japanese) stays without them.
 */
export function splitText(text: string, maxChars: number): string[] {
  if (!Number.isInteger(maxChars) || maxChars < 16) throw new RangeError(`maxChars must be an integer >= 16, got ${maxChars}`);
  const clean = text.replace(/\s+/gu, " ").trim();
  if (clean === "") return [];
  const sentences = clean.match(/[^.!?…。！？]+(?:[.!?…。！？]+["'”’)\]]*|$)\s*/gu) ?? [clean];
  const tokens: Token[] = [];
  for (const sentence of sentences) {
    const sep = /\s$/u.test(sentence) ? " " : "";
    const parts = fit(sentence.trim(), maxChars);
    parts[parts.length - 1]!.sep = sep;
    tokens.push(...parts);
  }
  const pieces: string[] = [];
  let current = "";
  let currentSep = "";
  for (const token of tokens) {
    if (current === "") current = token.text;
    else if (cp(current) + currentSep.length + cp(token.text) <= maxChars) current = `${current}${currentSep}${token.text}`;
    else {
      pieces.push(current);
      current = token.text;
    }
    currentSep = token.sep;
  }
  if (current) pieces.push(current);
  return pieces;
}

interface Token {
  text: string;
  /** What separated this token from the next one in the input: " " or "". */
  sep: string;
}

const cp = (s: string) => [...s].length;

/** Breaks one over-long sentence at clause marks or spaces. */
function fit(sentence: string, maxChars: number): Token[] {
  if (cp(sentence) <= maxChars) return [{ text: sentence, sep: "" }];
  const out: Token[] = [];
  let rest = [...sentence];
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars + 1).join("");
    let cut = Math.max(window.lastIndexOf(", "), window.lastIndexOf("; "), window.lastIndexOf(": "));
    let consumed: number;
    let sep = " ";
    if (cut > maxChars / 3) consumed = [...window.slice(0, cut + 1)].length;
    else {
      cut = window.lastIndexOf(" ");
      if (cut > 0) consumed = [...window.slice(0, cut)].length;
      else {
        consumed = maxChars;
        sep = "";
      }
    }
    out.push({ text: rest.slice(0, consumed).join("").trim(), sep });
    rest = rest.slice(consumed);
    while (rest[0] === " ") rest.shift();
  }
  if (rest.length) out.push({ text: rest.join(""), sep: "" });
  return out.filter((t) => t.text);
}
