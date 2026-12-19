/**
 * The Realtime model is a conversational model: given "Can you hear me?" it may answer instead of reading.
 * Its own transcript of what it said (response.output_audio_transcript.delta) is the cheapest signal we have.
 */
const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
  "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

/** English words for a non-negative integer below one billion ("8400" -> "eight thousand four hundred"). */
export function numberWords(n: number): string {
  if (n < 20) return ONES[n]!;
  if (n < 100) return `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ""}`;
  if (n < 1000) return `${ONES[Math.floor(n / 100)]} hundred${n % 100 ? ` ${numberWords(n % 100)}` : ""}`;
  if (n < 1_000_000) return `${numberWords(Math.floor(n / 1000))} thousand${n % 1000 ? ` ${numberWords(n % 1000)}` : ""}`;
  return `${numberWords(Math.floor(n / 1_000_000))} million${n % 1_000_000 ? ` ${numberWords(n % 1_000_000)}` : ""}`;
}

/**
 * Lower-cased words without punctuation. Digits become English words on both sides, so a transcript that writes
 * "forty two" for "42" isn't counted as drift ("8,400" and "4B" are handled; long digit strings with leading
 * zeros are read digit by digit).
 */
export const normalizeWords = (s: string): string[] =>
  s.toLowerCase().normalize("NFKC")
    .replace(/(\d),(?=\d{3}\b)/g, "$1")
    .replace(/(\p{L})(\d)|(\d)(\p{L})/gu, (_, a, b, c, d) => (a ? `${a} ${b}` : `${c} ${d}`))
    .replace(/\d+/g, (digits: string) => (digits.length > 9 || (digits.length > 1 && digits.startsWith("0"))
      ? [...digits].map((d) => ONES[Number(d)]).join(" ")
      : numberWords(Number(digits))))
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ").filter(Boolean);

/** Word error rate of `hypothesis` against `reference`: (substitutions + insertions + deletions) / reference words. */
export function wordErrorRate(reference: string, hypothesis: string): number {
  const ref = normalizeWords(reference);
  const hyp = normalizeWords(hypothesis);
  if (ref.length === 0) return hyp.length === 0 ? 0 : 1;
  let prev = Array.from({ length: hyp.length + 1 }, (_, j) => j);
  for (let i = 1; i <= ref.length; i++) {
    const row = [i];
    for (let j = 1; j <= hyp.length; j++) {
      const cost = ref[i - 1] === hyp[j - 1] ? 0 : 1;
      row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + cost);
    }
    prev = row;
  }
  return prev[hyp.length]! / ref.length;
}
