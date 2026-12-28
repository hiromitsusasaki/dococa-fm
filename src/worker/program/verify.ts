import { isCountryName, regionLabels } from "../geo/place-label";
import { t, type Lang } from "../i18n/t";
import type { Item, Letter, Listener, Segment, VerifyReport } from "../types";
import { applyReadings, FIXED_TEMPLATES, itemReadings } from "./compose";
import { ADDRESS, EMAIL, normalizeText as norm, PHONE, POSTAL, URL_RE } from "./pii-patterns";
import { maskDataYears, TOPICAL } from "./topical-words";
import { ANNOUNCE_EN, maskDataYearsEn, MEASURE_EN, PLAYBACK_EN, TOPICAL_EN, YEAR_EN } from "./verify-en";

/**
 * Counting people, letters or ranks. Digits count with 人/名/通/件/位. Kanji numerals count only when the
 * phrase goes on to say who sent or how many (の方/から/も/が/に/届/ほど/目), so 「二人で」「三人組」
 * 「百人一首」「二人の時間」「世界のどこかの一通を」 stay. 回 counts only as 回再生.
 * Works count too (曲/作品/冊/本/枚/話), from two up: 「静かな一曲」「1本の映画」 name one work, they do not count.
 * Letters count from two with の after them: 「二通のお便り」 counts, 「一通の」 does not.
 * Popularity counts too: 人気 (not 一人気まま, 恋人気分, 本人気づかず, 職人気質, お気に入り, 人気のない, 大人気ない;
 * 大人気 does), いいね (not いいねいろ), フォロワー, 多くの／たくさんの／沢山の／大勢の + 人・方・ファン・リスナー
 * (not 多くの人生, 多くの方向), 大ヒット, ヒット曲, ヒット作, ベストセラー.
 * Checked after titles, creators and their Japanese readings are masked, so 「千本桜」 or a reading 「フォロワーズ」 is not talk.
 */
const MEASURE =
  /[二三四五六七八九十百千万]+通(?=の)|[0-9]+\s*(?:人|名|通|件|位)|[一二三四五六七八九十百千万]+(?:人|名|通|件)(?=の方|から|も|が|に|届|ほど|目)|何(?:人|名|通|件|曲|作品|冊|本|枚)も|回再生|第[0-9一二三四五六七八九十]+位|ランキング|一致率|再生回数|(?<![0-9])(?!1\s*(?:曲|作品|冊|本|枚|話))[0-9]+\s*(?:曲|作品|冊|本|枚|話)|(?<![一二三四五六七八九十百千万])(?!一(?:曲|作品|冊|本|枚|話))[一二三四五六七八九十百千万]+(?:曲|作品|冊|本|枚|話)|(?<![一二三恋本職旅詩他友主隣]|大(?=人気(?:ない|なく|なさ|なか)))人気(?!質|まま|づ|に入|の(?:ない|無い|なく|まばら|少ない))|いいね(?!いろ)|フォロワー|(?:多く|たくさん|沢山|大勢)の(?:人(?!生)|方(?!向)|ファン|リスナー)|大ヒット|ヒット曲|ヒット作|ベストセラー/u;
/** Nothing is played on this radio: the DJ introduces and reads, never invites the listener to listen or watch. */
const PLAYBACK =
  /(?<!語り|問い|呼び|話し|働き|追い|声を|心に|気に|手間を|時間を|鍵を|電話を|見|出|仕|押し|腰|(?:迷惑|心配|手間|電話|時間)をお)かけ(?:ます|ましょう|します|しましょう|る|てみ|てください)|(?<!涙を|汗を|水に|聞き)流し(?:て(?:み)?)?(?:ます|ましょう)|再生(?:します|しましょう|してみ|してください)|お聴きください|お聞きください|聴いて(?:みて)?ください|観て(?:みて)?ください|お楽しみください|どうぞ(?!よろしく)|(?:聴き|聞き|観|見)ましょう|(?:聴いて|聞いて|観て|見て)(?:みて)?(?:ね|ほしい|みましょう)/u;
/** Ten code points shared with a letter is a quote, not a coincidence. */
const QUOTE_WINDOW = 10;
/** English shares short phrases by chance ("of the song"), so an English line quotes only with six words in a row. */
const QUOTE_WORDS_EN = 6;
/** Stands in for a work's title or creator on both sides of the quote check. */
const NAME = "\u{F0000}";

const nonEmpty = (s: string | null) => s !== null && s.trim() !== "";
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** One anchored pattern for a template: its wording normalised like a dj line and each `{param}` a lazy capture. */
const templatePattern = (key: Parameters<typeof t>[0], lang: Lang) =>
  new RegExp(`^${t(key, undefined, lang).split(/\{\w+\}/u).map((part) => escapeRe(norm(part))).join("(.*?)")}$`, "u");
/**
 * A fixed line is quote-checked on its captures only, joined by the name sentinel, so a letter that happens to
 * contain 「ネットで見つけた声です」 cannot fail the template that says it.
 */
const FIXED_PATTERNS: Record<Lang, RegExp[]> = {
  ja: FIXED_TEMPLATES.map((key) => templatePattern(key, "ja")),
  en: FIXED_TEMPLATES.map((key) => templatePattern(key, "en")),
};
/** Every capture is re-split through the nested sender phrase (`script.whoPlace`), so its own wording is not a quote either. */
const WHO_PLACE: Record<Lang, RegExp> = { ja: templatePattern("script.whoPlace", "ja"), en: templatePattern("script.whoPlace", "en") };

/** What was filled into a fixed line of the episode's language; the whole line when it matches no template. */
function filledValues(text: string, lang: Lang): string {
  for (const re of FIXED_PATTERNS[lang]) {
    const m = text.match(re);
    if (m) return m.slice(1).flatMap((value) => WHO_PLACE[lang].exec(value)?.slice(1) ?? [value]).join(NAME);
  }
  return text;
}

function windows(text: string): string[] {
  const cps = Array.from(text);
  const out: string[] = [];
  for (let i = 0; i + QUOTE_WINDOW <= cps.length; i++) out.push(cps.slice(i, i + QUOTE_WINDOW).join(""));
  return out;
}

/** Six words in a row, punctuation dropped; the name sentinel counts as a word. */
function wordWindows(text: string): string[] {
  const words = text.match(/[\p{L}\p{N}\u{F0000}]+/gu) ?? [];
  const out: string[] = [];
  for (let i = 0; i + QUOTE_WORDS_EN <= words.length; i++) out.push(words.slice(i, i + QUOTE_WORDS_EN).join(" "));
  return out;
}

/** The rules a non-fixed dj line is held to, by the episode's language. */
const RULES = {
  ja: { topical: TOPICAL, year: null, maskYears: maskDataYears, measure: MEASURE, playback: PLAYBACK, announce: /からのお便りです|お便りを読み|読み上げ/u, windows },
  en: { topical: TOPICAL_EN, year: YEAR_EN, maskYears: maskDataYearsEn, measure: MEASURE_EN, playback: PLAYBACK_EN, announce: ANNOUNCE_EN, windows: wordWindows },
} as const;

/** The intro's first sentence: up to the first 。！？!? or a full stop before a space, or all of it. */
const firstSentence = (text: string): string => text.match(/^[\s\S]*?(?:[。！？!?]|\.(?=\s|$)|$)/u)![0];

/** A title written in Latin letters, digits, punctuation and spaces: it is matched as whole words. */
const LATIN_TITLE = /^[\p{Script=Latin}\p{N}\p{P}\p{S}\p{Zs}]+$/u;

/**
 * Whether an intro's first sentence says the work's title again, which the fixed lead has just said. A title of
 * one code point is not checked, since it would turn up by chance. A Latin title counts only where no Latin letter
 * or digit touches it (「Time」 is not in "Sometimes"; 「Blue in Greenは」 still counts); any other title (CJK) as a
 * substring. Normalised and lower-cased on both sides.
 */
function restatesTitle(text: string, item: Item | undefined): boolean {
  const title = item ? norm(item.title).trim().toLowerCase() : "";
  if (Array.from(title).length < 2) return false;
  const head = firstSentence(text).toLowerCase();
  if (!LATIN_TITLE.test(title)) return head.includes(title);
  return new RegExp(`(?<![\\p{Script=Latin}\\p{N}])${escapeRe(title)}(?![\\p{Script=Latin}\\p{N}])`, "u").test(head);
}

/** The longest written text a reading may stand for (`READING_TEXT_MAX` in the unit), in code points. */
const READING_SPAN = 40;
/** One run of katakana in what the voice says: a reading, or katakana the line itself has. */
const KATAKANA_RUN = /[\p{Script=Katakana}ー・]+/gu;

/**
 * Whether `spoken` is `text` with some names replaced by katakana readings and nothing else: every stretch of
 * `spoken` outside its katakana runs is `text`'s own, in order, and each katakana run stands either for itself or
 * for 1 to `READING_SPAN` code points of `text`. A reading cannot add a word that is not katakana. Walked as the set
 * of reachable positions in `text`, so it never backtracks.
 */
function onlyReadings(text: string, spoken: string): boolean {
  const cps = Array.from(text);
  const parts: { s: string[]; reading: boolean }[] = [];
  let at = 0;
  for (const m of spoken.matchAll(KATAKANA_RUN)) {
    if (m.index > at) parts.push({ s: Array.from(spoken.slice(at, m.index)), reading: false });
    parts.push({ s: Array.from(m[0]), reading: true });
    at = m.index + m[0].length;
  }
  if (at < spoken.length) parts.push({ s: Array.from(spoken.slice(at)), reading: false });
  const startsAt = (pos: number, s: string[]) => pos + s.length <= cps.length && s.every((c, i) => cps[pos + i] === c);
  let reach = new Set([0]);
  for (const part of parts) {
    const next = new Set<number>();
    for (const pos of reach) {
      if (startsAt(pos, part.s)) next.add(pos + part.s.length);
      if (part.reading) for (let n = 1; n <= READING_SPAN && pos + n <= cps.length; n++) next.add(pos + n);
    }
    if (next.size === 0) return false;
    reach = next;
  }
  return reach.has(cps.length);
}

/**
 * Lower-cases, then replaces every title and creator with one sentinel, in letters and dj lines alike: the DJ
 * may name the work in any case, but a name cannot pad a window, and a copied sentence still matches around it.
 * Talk checks and the quote check both see this.
 */
function maskNames(items: ReadonlyMap<string, Item>): (text: string) => string {
  const names = [...new Set([...items.values()].flatMap((i) => [i.title, i.creator].map((n) => norm(n).trim().toLowerCase())))]
    .filter((n) => n !== "")
    .sort((a, b) => b.length - a.length);
  if (names.length === 0) return (text) => text.toLowerCase();
  const re = new RegExp(names.map(escapeRe).join("|"), "gu");
  return (text) => text.toLowerCase().replace(re, NAME);
}

type NameReading = { text: string[]; reading: string[] };

/** A work's Japanese readings of its title and creator, paired with the written names they stand for. */
function workReadings(items: ReadonlyMap<string, Item>): NameReading[] {
  const out: NameReading[] = [];
  for (const i of items.values()) {
    const r = i.readingJa;
    if (!r) continue;
    const pairs = [
      [i.title, r.title ?? ""],
      [i.creator, r.creator ?? ""],
    ] as const;
    for (const [written, reading] of pairs) {
      const t = norm(written).trim().toLowerCase();
      const k = norm(reading).trim().toLowerCase();
      if (t !== "" && k !== "") out.push({ text: Array.from(t), reading: Array.from(k) });
    }
  }
  return out;
}

const endsWith = (chars: string[], at: number, suffix: string[]): boolean => {
  if (suffix.length > at) return false;
  for (let i = 0; i < suffix.length; i++) if (chars[at - suffix.length + i] !== suffix[i]) return false;
  return true;
};

/**
 * Where in `spoken` a work's title or creator was replaced by its Japanese reading. The written line and what
 * the voice says are aligned (written text to spoken text, with each reading pair a single preferred step), so a
 * short reading such as 「ロ」 masks only the name it stood for, never the middle of another word such as
 * 「フォロワー」. Returns `[start, end)` code-point ranges in `spoken`.
 */
function readingSpans(written: string[], spoken: string[], pairs: readonly NameReading[]): [number, number][] {
  const n = written.length;
  const m = spoken.length;
  const dp: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  // 0: diagonal, 1: drop a written code point, 2: keep a spoken code point alone, 3+: the name reading at this index.
  const back: Int16Array[] = Array.from({ length: n + 1 }, () => new Int16Array(m + 1));
  for (let i = 1; i <= n; i++) {
    dp[i]![0] = i;
    back[i]![0] = 1;
  }
  for (let j = 1; j <= m; j++) {
    dp[0]![j] = j;
    back[0]![j] = 2;
  }
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      let best = dp[i - 1]![j - 1]! + (written[i - 1] === spoken[j - 1] ? 0 : 1);
      let op = 0;
      const drop = dp[i - 1]![j]! + 1;
      if (drop < best) {
        best = drop;
        op = 1;
      }
      const keep = dp[i]![j - 1]! + 1;
      if (keep < best) {
        best = keep;
        op = 2;
      }
      for (let p = 0; p < pairs.length; p++) {
        const pair = pairs[p]!;
        if (i >= pair.text.length && j >= pair.reading.length && endsWith(written, i, pair.text) && endsWith(spoken, j, pair.reading)) {
          const cost = dp[i - pair.text.length]![j - pair.reading.length]! - 1;
          if (cost < best) {
            best = cost;
            op = 3 + p;
          }
        }
      }
      dp[i]![j] = best;
      back[i]![j] = op;
    }
  }
  const spans: [number, number][] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    const op = back[i]![j]!;
    if (op === 0) {
      i--;
      j--;
    } else if (op === 1) {
      i--;
    } else if (op === 2) {
      j--;
    } else {
      const pair = pairs[op - 3]!;
      spans.push([j - pair.reading.length, j]);
      i -= pair.text.length;
      j -= pair.reading.length;
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else merged.push([span[0], span[1]]);
  }
  return merged;
}

/**
 * The talk checks' view of a spoken line: lower-cased, with written titles and creators masked everywhere as in
 * `maskNames`, and each work reading masked only at the place its written name was replaced. A reading does not
 * hide words the DJ says elsewhere.
 */
function maskSpokenNames(mask: (text: string) => string, pairs: readonly NameReading[]): (written: string, spoken: string) => string {
  if (pairs.length === 0) return (_written, spoken) => mask(norm(spoken));
  return (written, spoken) => {
    const w = Array.from(norm(written).toLowerCase());
    const s = Array.from(norm(spoken).toLowerCase());
    const spans = readingSpans(w, s, pairs);
    if (spans.length === 0) return mask(s.join(""));
    let out = "";
    let at = 0;
    for (const [start, end] of spans) {
      if (start > at) out += s.slice(at, start).join("");
      out += NAME;
      at = end;
    }
    if (at < s.length) out += s.slice(at).join("");
    return mask(out);
  };
}

/**
 * The texts a letter line may read in `lang`: Japanese reads `bodyJa` or the original; English reads `bodyEn`
 * or the original, never the Japanese translation. The quote check guards every rendering in either language.
 */
function readable(l: Letter, lang: Lang, forQuotes: boolean): string[] {
  if (forQuotes) return lang === "ja" ? [l.body, l.bodyJa] : [l.body, l.bodyJa, ...(l.bodyEn === null ? [] : [l.bodyEn])];
  return lang === "ja" ? [l.bodyJa, l.body] : [...(l.bodyEn === null ? [] : [l.bodyEn]), l.body];
}

/**
 * What an intro must not say about its letter, normalised and lower-cased: the sender's radio name (2+ code
 * points) and the sender's region (prefecture or state, in Japanese and English). A country alone is never
 * checked: a work's intro names countries naturally (「日本のジャズ」), and the hand-over says it anyway. A
 * letter without codes has its `place` checked unless that is itself a country name. Checked on the masked
 * talk, so a work's title or creator (「東京事変」) never counts as the place.
 */
function senderTerms(l: Letter): string[] {
  const name = norm(l.radioName).trim().toLowerCase();
  const place = norm(l.place).trim().toLowerCase();
  const places = l.placeCountry ? regionLabels(l.placeCountry, l.placeRegion).map((r) => norm(r).toLowerCase()) : place !== "" && !isCountryName(place) ? [place] : [];
  return [...(Array.from(name).length >= 2 ? [name] : []), ...places];
}

/**
 * Deterministic checks on a composed episode; nothing here asks a model. The mechanical guarantee is that
 * every letter is read verbatim from the database and that no dj line shares 10 consecutive code points
 * with any letter, after work titles and creators collapse to one sentinel each, and each work reading at the
 * place it replaced a name in the spoken line; a paraphrase by the DJ is not detectable here and is left to the
 * prompt and the eval. Every dj check runs on normalised text (NFKC,
 * no format characters, collapsed spaces). Lines marked `fixed` are our templates filled with names, places
 * and sources that are shown on screen anyway, so they get only the account and quote checks, and the quote
 * check sees only the filled-in values, never the template wording.
 * A Japanese dj line's `spoken` (names replaced by katakana readings) gets every check its `text` gets, and must be
 * that text with names swapped for katakana and nothing else (`reading:`); an English line never has one. On a fixed
 * line (the lead, the hand-over) the katakana a reading added is held to the talk rules (topical, counts,
 * playback, PII), except the work's own title and creator readings, which are masked with the names; a failure
 * there reads like one in the talk and is retried.
 * A detail reads `{check}: segment {i} line {j}: {term}` and never carries the dj line itself.
 */
export function verifyEpisode(
  segments: Segment[],
  letters: ReadonlyMap<string, Letter>,
  listener: Pick<Listener, "id" | "mcpToken">,
  items: ReadonlyMap<string, Item> = new Map(),
  lang: Lang = "ja",
): VerifyReport {
  const details: string[] = [];
  let verbatim = true;
  let sources = true;
  let topical = true;
  let pii = true;

  const rules = RULES[lang];
  const mask = maskNames(items);
  const maskSpoken = maskSpokenNames(mask, workReadings(items));
  const quotes = new Set<string>();
  for (const l of letters.values()) for (const text of readable(l, lang, true)) for (const w of rules.windows(mask(norm(text)))) quotes.add(w);
  const secrets = [listener.id, listener.mcpToken].map(norm).filter((s) => s !== "");

  segments.forEach((seg, si) => {
    const years = new Set<number>();
    const itemYear = items.get(seg.itemId)?.year;
    if (itemYear != null) years.add(itemYear);
    for (const line of seg.lines) {
      const y = line.type === "letter" ? letters.get(line.letterId)?.year : null;
      if (y != null) years.add(y);
    }

    const hasLetter = seg.lines.some((l) => l.type === "letter");

    seg.lines.forEach((line, li) => {
      const at = `segment ${si + 1} line ${li + 1}`;
      if (line.type === "letter") {
        const l = letters.get(line.letterId);
        if (!l) {
          verbatim = false;
          details.push(`verbatim: ${at}: unknown letter`);
          return;
        }
        if (!readable(l, lang, false).includes(line.text)) {
          verbatim = false;
          details.push(`verbatim: ${at}: differs from letter ${l.id}`);
        }
        if (line.radioName !== l.radioName || line.place !== l.place || (line.placeCountry !== undefined && line.placeCountry !== l.placeCountry) || (line.placeRegion !== undefined && line.placeRegion !== l.placeRegion) || line.kind !== l.kind || (line.demo === true) !== l.demo) {
          verbatim = false;
          details.push(`verbatim: ${at}: attribution differs from letter ${l.id}`);
        }
        if ((line.kind === "found" || l.kind === "found") && !(nonEmpty(line.sourceUrl) && nonEmpty(line.sourceAuthor))) {
          sources = false;
          details.push(`sources: ${at}: found voice ${l.id} lacks a url or an author`);
        }
        return;
      }
      if (line.type !== "dj") return;
      // What the voice says is held to the same rules as what the screen shows; a detail found in both is noted once.
      const seen = new Set<string>();
      const push = (d: string) => {
        if (seen.has(d)) return;
        seen.add(d);
        details.push(d);
      };
      if (line.spoken !== undefined) {
        const item = items.get(seg.itemId);
        const written = norm(item ? applyReadings(line.text, itemReadings(item)) : line.text);
        if (lang !== "ja" || !onlyReadings(written, norm(line.spoken))) {
          topical = false;
          push(`reading: ${at}: the voice says more than the line's names`);
        }
      }
      const check = (said: string, isSpoken: boolean, fixed: boolean, written?: string) => {
        const text = norm(said);
        // Titles, creators and the work's readings are data, not talk: 「今夜はブギー・バック」 or a reading may be named.
        const talk = isSpoken && written !== undefined ? maskSpoken(written, said) : mask(text);
        if (!fixed) {
          const dated = rules.maskYears(talk, years);
          const day = dated.match(rules.topical) ?? (rules.year ? dated.match(rules.year) : null);
          if (day) {
            topical = false;
            push(`topical: ${at}: ${day[0]}`);
          }
          const count = talk.match(rules.measure);
          if (count) {
            topical = false;
            push(`measure: ${at}: ${count[0]}`);
          }
          const own = line.unit?.part === "intro" ? letters.get(line.unit.letterId) : undefined;
          if (own && senderTerms(own).some((term) => talk.includes(term))) {
            topical = false;
            // Never the name itself: details reach the logs.
            push(`intro: ${at}: names the sender`);
          }
          if (!isSpoken && line.unit?.part === "intro" && restatesTitle(text, items.get(seg.itemId))) {
            topical = false;
            push(`lead: ${at}: restates the title`);
          }
        }
        const play = !fixed ? talk.match(rules.playback) : null;
        if (play) {
          topical = false;
          push(`playback: ${at}: ${play[0]}`);
        }
        // A segment that reads no letter (a reply counts as one) must not hand over to a reader with nothing to read.
        if (!fixed && !hasLetter && rules.announce.test(text)) {
          topical = false;
          push(`announce: ${at}: hands over to a letter in a segment with none`);
        }
        if (!fixed && EMAIL.test(text)) {
          pii = false;
          push(`pii: ${at}: email address`);
        }
        if (!fixed && PHONE.test(text)) {
          pii = false;
          push(`pii: ${at}: phone number`);
        }
        if (!fixed && URL_RE.test(text)) {
          pii = false;
          push(`pii: ${at}: url`);
        }
        if (!fixed && POSTAL.test(text)) {
          pii = false;
          push(`pii: ${at}: postal code`);
        }
        if (!fixed && ADDRESS.test(text)) {
          pii = false;
          push(`pii: ${at}: street address`);
        }
        if (secrets.some((s) => text.includes(s))) {
          pii = false;
          push(`pii: ${at}: listener account`);
        }
        let quoteText = talk;
        if (fixed) {
          const values = filledValues(text, lang);
          quoteText = written === undefined ? mask(values) : maskSpoken(filledValues(norm(written), lang), values);
        }
        if (rules.windows(quoteText).some((w) => quotes.has(w))) {
          pii = false;
          push(`pii: ${at}: quotes a letter`);
        }
      };
      check(line.text, false, line.fixed === true);
      if (line.spoken !== undefined) {
        check(line.spoken, true, line.fixed === true, line.text);
        // A fixed line's wording is ours, but its readings are the model's: they are held to the talk rules on their own.
        if (line.fixed) {
          const written = norm(line.text);
          const voiced = maskSpoken(line.text, line.spoken);
          const added = (voiced.match(KATAKANA_RUN) ?? []).filter((run) => !written.includes(run)).join("、");
          if (added !== "") check(added, true, false);
        }
      }
    });
  });

  return { verbatim, sources, topical, pii, details };
}
