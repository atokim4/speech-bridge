/** ISO-639-1 code -> the lowercase English name whisper-1 puts in verbose_json `language` (whisper's own table). */
export const LANGUAGE_NAMES: Record<string, string> = {
  en: "english", zh: "chinese", de: "german", es: "spanish", ru: "russian", ko: "korean", fr: "french",
  ja: "japanese", pt: "portuguese", tr: "turkish", pl: "polish", ca: "catalan", nl: "dutch", ar: "arabic",
  sv: "swedish", it: "italian", id: "indonesian", hi: "hindi", fi: "finnish", vi: "vietnamese", he: "hebrew",
  uk: "ukrainian", el: "greek", ms: "malay", cs: "czech", ro: "romanian", da: "danish", hu: "hungarian",
  ta: "tamil", no: "norwegian", th: "thai", ur: "urdu", hr: "croatian", bg: "bulgarian", lt: "lithuanian",
  la: "latin", mi: "maori", ml: "malayalam", cy: "welsh", sk: "slovak", te: "telugu", fa: "persian",
  lv: "latvian", bn: "bengali", sr: "serbian", az: "azerbaijani", sl: "slovenian", kn: "kannada",
  et: "estonian", mk: "macedonian", br: "breton", eu: "basque", is: "icelandic", hy: "armenian",
  ne: "nepali", mn: "mongolian", bs: "bosnian", kk: "kazakh", sq: "albanian", sw: "swahili",
  gl: "galician", mr: "marathi", pa: "punjabi", si: "sinhala", km: "khmer", sn: "shona", yo: "yoruba",
  so: "somali", af: "afrikaans", oc: "occitan", ka: "georgian", be: "belarusian", tg: "tajik", sd: "sindhi",
  gu: "gujarati", am: "amharic", yi: "yiddish", lo: "lao", uz: "uzbek", fo: "faroese", ht: "haitian creole",
  ps: "pashto", tk: "turkmen", nn: "nynorsk", mt: "maltese", sa: "sanskrit", lb: "luxembourgish",
  my: "myanmar", bo: "tibetan", tl: "tagalog", mg: "malagasy", as: "assamese", tt: "tatar", haw: "hawaiian",
  ln: "lingala", ha: "hausa", ba: "bashkir", jw: "javanese", su: "sundanese", yue: "cantonese",
};

const NAME_TO_CODE = Object.fromEntries(Object.entries(LANGUAGE_NAMES).map(([code, name]) => [name, code]));

/** Accepts a code ("fr", "fr-CA") or a whisper name ("french"); returns the ISO code or null. */
export function toLanguageCode(value: string): string | null {
  const v = value.trim().toLowerCase();
  if (LANGUAGE_NAMES[v]) return v;
  if (NAME_TO_CODE[v]) return NAME_TO_CODE[v]!;
  const base = v.split(/[-_]/)[0]!;
  if (LANGUAGE_NAMES[base]) return base;
  return /^[a-z]{2,3}$/.test(v) ? v : null;
}

export const languageName = (code: string) => LANGUAGE_NAMES[code.toLowerCase()] ?? code.toLowerCase();
