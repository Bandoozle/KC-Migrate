/**
 * The visitor's details and conversation for an AI chat lead notification.
 *
 * Conversation leads: the plugin's chat answer confirms a lead but does not echo the details it
 * saved. Kosick's staging plugin runs in Direct mode (Central Backend Diagnostics, Dec 2026), where
 * it reads them from the visitor's own messages (ACA_REST_API::extract_lead_contact). The email and
 * phone rules are the plugin's. Its name rule takes the word before a phone number or after "I am"
 * whatever it is ("call me at 604…" gives "At", "I am interested" gives "Interested"), so the name
 * is read more carefully here: see extractName. The email says WordPress may show another name, and
 * the full transcript is in the email, so nothing depends on the extraction alone.
 */

export type ChatTurn = { role: "user" | "assistant"; content: string };

export type LeadContact = { name: string; email: string; phone: string };

export const MAX_TURNS = 40;
const MAX_TURN_CHARS = 4_000;

/** Visitor and assistant turns only, in order, each trimmed and capped; the last MAX_TURNS kept. */
export function cleanTranscript(value: unknown): ChatTurn[] {
  if (!Array.isArray(value)) return [];
  const turns: ChatTurn[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const { role, content } = item as { role?: unknown; content?: unknown };
    if ((role !== "user" && role !== "assistant") || typeof content !== "string") continue;
    const text = content.trim();
    if (text) turns.push({ role, content: text.slice(0, MAX_TURN_CHARS) });
  }
  return turns.slice(-MAX_TURNS);
}

/** What a turn shows a person: without the plugin's [CTA:…] markers. */
export function visibleText(content: string): string {
  return content.replace(/\[CTA:[a-z0-9-]+\]/gi, "").trim();
}

// The plugin's email and phone patterns (AI Chat Assistant 2.0.16), translated from PCRE
const EMAIL = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;
const PHONE = /(?:\+?1[\s\-.]?)?\(?\d{3}\)?[\s\-.]?\d{3}[\s\-.]?\d{4}/;

// One name word: letters (any script, accents included), with inner apostrophes or hyphens
const WORD = String.raw`\p{L}+(?:['’-]\p{L}+)*`;
const NAME_WORDS = String.raw`(${WORD}(?:[ \t]+${WORD}){0,2})`;

/**
 * Phrases that introduce a name. `typed` means the phrase is also common before other words
 * ("I am interested", "this is great"): the name must then be capitalised as typed, or stand alone
 * at the end of a sentence ("hi, i'm sarah.").
 */
const INTRODUCERS: { pattern: RegExp; typed: boolean }[] = [
  { pattern: new RegExp(String.raw`\bmy name(?:'s| is|:)?[ \t]+${NAME_WORDS}`, "giu"), typed: false },
  { pattern: new RegExp(String.raw`\b(?:(?:full|first)[ \t]+name[ \t]*(?::|is|-)?|name[ \t]*(?::|is|-))[ \t]*${NAME_WORDS}`, "giu"), typed: false },
  { pattern: new RegExp(String.raw`\b(?:I[ \t]*am|I['’]m|this is|it['’]s|call me)[ \t]+${NAME_WORDS}`, "giu"), typed: true },
];

// Up to two words right before a phone number or an email address ("Sarah Lee 604-555-0100")
const BEFORE_CONTACT = new RegExp(
  String.raw`(?:^|[\s,;:(])(${WORD}(?:[ \t]+${WORD})?)[ \t]*[,;:\-–]?[ \t]*(?:${PHONE.source}|${EMAIL.source})`,
  "gu",
);

/** Words that are never a name, whatever their case: the plugin's list plus what it let through. */
const NOT_NAMES = new Set(
  `a an the my our your i me us we you he she they it its it's this that hi hello hey yes no ok okay
  please thanks thank call email e-mail phone number cell mobile text office work home contact reach
  at on in to from for with by via of and or but so as if is am are was were be been being do does
  did have has had can could would will should may might must just here there not also still very
  really only well too both all any some more much again back out up down off over about after
  before now then today tomorrow tonight morning afternoon evening asap soon
  interested looking wondering calling trying hoping writing reaching asking curious glad happy
  sure fine good great new first last available free busy sorry actually currently based located
  ready going planning thinking need needing want wanting help helping running starting opening
  owner manager director founder president ceo marketing business company website site web video
  videos seo social media ads advertising design inquiring following`
    .split(/\s+/)
    .filter(Boolean),
);

const isCapitalised = (word: string) => /^\p{Lu}/u.test(word);

/** Each word capitalised; a name typed with its own capitals (McDonald, DeVries) is kept as typed. */
function presentName(words: string[]): string {
  return words
    .map((word) =>
      word === word.toLowerCase() || word === word.toUpperCase()
        ? word.toLowerCase().replace(/(^|['’-])(\p{L})/gu, (_, sep: string, letter: string) => sep + letter.toUpperCase())
        : word,
    )
    .join(" ");
}

/**
 * The name words at the start of a candidate: the first must be a name, and each later one must be
 * too and typed in the same style (capitalised after a capitalised first word), so "John looking"
 * and "Sarah from Acme" stop after the first word.
 */
function nameWords(candidate: string): string[] {
  const words = candidate.split(/[ \t]+/).filter(Boolean);
  const first = words[0];
  if (!first || first.length < 2 || NOT_NAMES.has(first.toLowerCase())) return [];
  const kept = [first];
  for (const word of words.slice(1)) {
    if (NOT_NAMES.has(word.toLowerCase()) || isCapitalised(word) !== isCapitalised(first)) break;
    kept.push(word);
  }
  return kept;
}

/** What may follow a name typed in lower case after "I'm": the end of a sentence, or "and"/"from"/"here". */
const ENDS_NAME = /^[ \t]*(?:[.!,;]|\n|$|(?:and|from|here)\b)/iu;

/** The visitor's name from their own messages, or "" when none is stated clearly. */
export function extractName(userText: string): string {
  for (const { pattern, typed } of INTRODUCERS) {
    for (const match of userText.matchAll(pattern)) {
      const candidate = match[1] ?? "";
      const words = nameWords(candidate);
      if (!words.length) continue;
      if (typed && !isCapitalised(words[0])) {
        // "hi i'm sarah." or "i'm bob and…" yes; "i'm sorry to bother you" no
        const start = (match.index ?? 0) + match[0].length - candidate.length;
        const taken = candidate.match(new RegExp(String.raw`^${WORD}(?:[ \t]+${WORD}){${words.length - 1}}`, "u"))?.[0] ?? "";
        if (!ENDS_NAME.test(userText.slice(start + taken.length))) continue;
      }
      return presentName(words);
    }
  }
  for (const match of userText.matchAll(BEFORE_CONTACT)) {
    const words = (match[1] ?? "").split(/[ \t]+/).filter(Boolean);
    // Right to left: the word next to the number must be a capitalised name
    const kept: string[] = [];
    for (const word of [...words].reverse()) {
      if (NOT_NAMES.has(word.toLowerCase()) || !isCapitalised(word) || word.length < 2) break;
      kept.unshift(word);
    }
    if (kept.length) return presentName(kept);
  }
  return "";
}

export function extractContact(turns: ChatTurn[]): LeadContact {
  // One line per message, so a name never runs on into the next message
  const text = turns
    .filter((turn) => turn.role === "user")
    .map((turn) => turn.content.trim())
    .join("\n");

  const email = text.match(EMAIL)?.[0] ?? "";
  const phone = text.match(PHONE)?.[0]?.trim() ?? "";
  return { name: extractName(text), email, phone };
}

/** The page the visitor was on, as an absolute http(s) URL without credentials, or "". */
export function cleanPageUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > 500) return "";
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return "";
  }
}
