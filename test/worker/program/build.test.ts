import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { insertEpisode } from "../../../src/worker/db/episodes";
import { upsertHistory } from "../../../src/worker/db/history";
import { insertItem } from "../../../src/worker/db/items";
import { insertLetter } from "../../../src/worker/db/letters";
import { createListener } from "../../../src/worker/db/listeners";
import { recordListen } from "../../../src/worker/db/listens";
import { getUnits, upsertUnit } from "../../../src/worker/db/units";
import type { Env } from "../../../src/worker/env";
import { buildEpisode, EpisodeUnverifiedError } from "../../../src/worker/program/build";
import type { Letter, Listener, ScriptLine } from "../../../src/worker/types";
import { stubAnthropic, toolUse } from "../../helpers/anthropic";
import { resetDb } from "../../helpers/db";
import { itemDraft, letterDraft } from "../db/helpers";

const keyed = { ...env, ANTHROPIC_API_KEY: "sk-test" } as Env;
const keyless = { ...env, ANTHROPIC_API_KEY: "" } as Env;
const unitReply = (intro = "静かな一曲です。", after = "いいお便りでした。") => toolUse("write_unit", { intro, after });
const storeUnit = (letterId: string, intro: string, after: string, verified = true) =>
  upsertUnit(env.DB, { letterId, lang: "ja", intro, after, verified, audioReady: false });
const texts = (lines: ScriptLine[]) => lines.map((l) => (l.type === "letter" ? `letter:${l.letterId}` : (l as { text: string }).text));
const djTexts = (lines: ScriptLine[]) => lines.filter((l) => l.type === "dj").map((l) => (l as { text: string }).text);
/** Makes the letter the oldest of its work, so the segment reads it (the oldest unheard first). */
const oldest = (letterId: string) => env.DB.prepare("UPDATE letters SET created_at = '2020-01-01T00:00:00Z' WHERE id = ?").bind(letterId).run();

/** Listener A owns i0 (with A's own letter, which B answered); C wrote on i0 and on i1, a far item. */
async function fixture(): Promise<{ a: Listener; mine: Letter; mineReply: Letter; near: Letter; far: Letter; i0: string; i1: string }> {
  const a = await createListener(env.DB);
  const b = await createListener(env.DB);
  const c = await createListener(env.DB);
  const i0 = (await insertItem(env.DB, itemDraft({ title: "近くの曲" }))).id;
  const i1 = (await insertItem(env.DB, itemDraft({ title: "遠くの曲", previewUrl: null }))).id;
  const mine = await insertLetter(env.DB, letterDraft(i0, { listenerId: a.id, body: "A の一通です。" , bodyJa: "A の一通です。"}));
  const near = await insertLetter(env.DB, letterDraft(i0, { listenerId: c.id, radioName: "しずく", place: "松本", body: "雨の日に聴きました。", bodyJa: "雨の日に聴きました。" }));
  await insertLetter(env.DB, letterDraft(i0, { kind: "watashimo", listenerId: b.id, radioName: "あおい", place: "那覇", parentLetterId: mine.id, body: "私も", bodyJa: "私も" }));
  const mineReply = await insertLetter(env.DB, letterDraft(i0, { kind: "reply", listenerId: b.id, radioName: "あおい", place: "那覇", parentLetterId: mine.id, body: "わかります", bodyJa: "わかります" }));
  const far = await insertLetter(env.DB, letterDraft(i1, { listenerId: c.id, radioName: "しずく", place: "松本", body: "遠い国の歌。", bodyJa: "遠い国の歌。" }));
  return { a: { ...a, dial: 0 }, mine, mineReply, near, far, i0, i1 };
}

let create: ReturnType<typeof stubAnthropic>;
beforeEach(async () => {
  await resetDb(env.DB);
  create = stubAnthropic();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("buildEpisode", () => {
  it("with every unit stored, asks Claude nothing and speaks each unit around its letter", async () => {
    const f = await fixture();
    await storeUnit(f.near.id, "近くの紹介です。", "近くの感想です。");
    await storeUnit(f.far.id, "遠くの紹介です。", "遠くの感想です。");
    const ep = await buildEpisode(keyed, env.DB, f.a, { size: 2, seed: "s" });
    expect(create).not.toHaveBeenCalled();
    expect(ep).toMatchObject({ listenerId: f.a.id, verified: true });
    expect(ep.report).toEqual({ verbatim: true, sources: true, topical: true, pii: true, details: [] });
    expect(ep.segments.map((s) => s.itemId).sort()).toEqual([f.i0, f.i1].sort());
    const near = ep.segments.find((s) => s.itemId === f.i0)!;
    const said = texts(near.lines);
    // The lead and then the intro follow the open bridge, whichever letter the shuffle reads first.
    expect(said[1]).toMatch(/」という(?:曲|本|映画)の紹介です。$/);
    expect(said[2]).toBe("近くの紹介です。");
    const at = said.indexOf(`letter:${f.near.id}`);
    expect(said.slice(at - 1, at + 2)).toEqual(["松本にお住まいの、しずくさんからのお便りです。", `letter:${f.near.id}`, "近くの感想です。"]);
    expect(said).toContain("那覇にお住まいの、あおいさんから『私も』が届いています");
    expect(near.lines).toContainEqual(expect.objectContaining({ type: "letter", letterId: f.mineReply.id, text: "わかります" }));
    // The listener's own letter is never read back to them.
    expect(near.lines.some((l) => l.type === "letter" && l.letterId === f.mine.id)).toBe(false);
    const far = texts(ep.segments.find((s) => s.itemId === f.i1)!.lines);
    expect(far.slice(2, 6)).toEqual(["遠くの紹介です。", "松本にお住まいの、しずくさんからのお便りです。", `letter:${f.far.id}`, "遠くの感想です。"]);
    expect(typeof ep.id).toBe("string");
  });

  it("for an english listener, makes english units, reads bodyEn and stores lang en", async () => {
    const f = await fixture();
    await upsertUnit(env.DB, { letterId: f.near.id, lang: "ja", intro: "近くの紹介です。", after: "近くの感想です。", verified: true, audioReady: false });
    const near = await insertLetter(env.DB, letterDraft(f.i1, { listenerId: f.near.listenerId, radioName: "しずく", place: "松本", placeCountry: "JP", placeRegion: "20", body: "雪の朝に。", bodyJa: "雪の朝に。", bodyEn: "On a snowy morning." }));
    await oldest(near.id);
    create.mockResolvedValue(unitReply("A quiet piece.", "A lovely letter."));
    const ep = await buildEpisode(keyed, env.DB, { ...f.a, lang: "en" }, { size: 2, seed: "s" });
    expect(ep).toMatchObject({ lang: "en", verified: true });
    expect(create.mock.calls.every((c) => String(c[0].system).startsWith("You are"))).toBe(true);
    const all = ep.segments.flatMap((s) => s.lines);
    expect(all).toContainEqual(expect.objectContaining({ type: "letter", letterId: near.id, text: "On a snowy morning." }));
    expect(all).toContainEqual(expect.objectContaining({ type: "letter", letterId: f.near.id, text: f.near.body }));
    expect(djTexts(all)).toContain("A letter from しずく, who lives in Nagano, Japan.");
    expect(djTexts(all)).not.toContain("近くの紹介です。");
    expect(djTexts(all)).toContain("A quiet piece.");
    expect((await getUnits(env.DB, [f.near.id, near.id], "en")).size).toBe(2);
  });

  it("with one unit missing, makes exactly that one with one call and stores it", async () => {
    const f = await fixture();
    await storeUnit(f.near.id, "近くの紹介です。", "近くの感想です。");
    create.mockResolvedValue(unitReply("遠くの紹介です。", "遠くの感想です。"));
    const ep = await buildEpisode(keyed, env.DB, f.a, { size: 2, seed: "s" });
    expect(create).toHaveBeenCalledTimes(1);
    expect(String(create.mock.calls[0]![0].messages[0].content)).toContain("遠い国の歌。");
    expect(ep.verified).toBe(true);
    expect(texts(ep.segments.find((s) => s.itemId === f.i1)!.lines)).toContain("遠くの感想です。");
    expect((await getUnits(env.DB, [f.far.id], "ja")).get(f.far.id)).toMatchObject({ intro: "遠くの紹介です。", verified: true });
  });

  it("leaves out a stored verified unit that says 人気, still reads the letter, and does not change the row", async () => {
    const f = await fixture();
    await storeUnit(f.near.id, "人気の一曲です。", "近くの感想です。");
    await storeUnit(f.far.id, "遠くの紹介です。", "遠くの感想です。");
    const before = await env.DB.prepare("SELECT * FROM units WHERE letter_id = ? AND lang = 'ja'").bind(f.near.id).first();
    const ep = await buildEpisode(keyed, env.DB, f.a, { size: 2, seed: "s" });
    expect(create).not.toHaveBeenCalled();
    expect(ep.verified).toBe(true);
    const near = texts(ep.segments.find((s) => s.itemId === f.i0)!.lines);
    expect(near).toContain(`letter:${f.near.id}`);
    expect(near.some((line) => line.includes("人気"))).toBe(false);
    expect(near).not.toContain("近くの感想です。");
    expect(texts(ep.segments.find((s) => s.itemId === f.i1)!.lines)).toContain("遠くの感想です。");
    expect(await env.DB.prepare("SELECT * FROM units WHERE letter_id = ? AND lang = 'ja'").bind(f.near.id).first()).toEqual(before);
  });

  it("drops from the programme a stored unit that quotes a reaction read in its segment, and leaves the row alone", async () => {
    const f = await fixture();
    const b = await createListener(env.DB);
    const reply = await insertLetter(env.DB, letterDraft(f.i0, { kind: "reply", listenerId: b.id, radioName: "ゆう", place: "", parentLetterId: f.mine.id, body: "海の見える駅で聴いていました。", bodyJa: "海の見える駅で聴いていました。" }));
    await storeUnit(f.near.id, "近くの紹介です。", "海の見える駅で聴いていました、という方も。");
    await storeUnit(f.far.id, "遠くの紹介です。", "遠くの感想です。");
    const ep = await buildEpisode(keyed, env.DB, f.a, { size: 2, seed: "s" });
    expect(create).not.toHaveBeenCalled();
    expect(ep.verified).toBe(true);
    const near = texts(ep.segments.find((s) => s.itemId === f.i0)!.lines);
    expect(near).toContain(`letter:${f.near.id}`);
    expect(near).toContain(`letter:${reply.id}`);
    expect(near.some((x) => x.includes("海の見える駅で聴いていました、"))).toBe(false);
    expect(near).not.toContain("近くの紹介です。");
    // Only the failing segment loses its units.
    expect(texts(ep.segments.find((s) => s.itemId === f.i1)!.lines)).toContain("遠くの感想です。");
    expect((await getUnits(env.DB, [f.near.id], "ja")).get(f.near.id)).toMatchObject({ verified: true });
  });

  it("does not speak a unit stored unverified", async () => {
    const f = await fixture();
    await storeUnit(f.near.id, "近くの紹介です。", "近くの感想です。", false);
    await storeUnit(f.far.id, "遠くの紹介です。", "遠くの感想です。", false);
    const ep = await buildEpisode(keyed, env.DB, f.a, { size: 2, seed: "s" });
    expect(create).not.toHaveBeenCalled();
    for (const seg of ep.segments) expect(seg.lines.filter((l) => l.type === "dj").every((l) => l.type === "dj" && l.fixed === true)).toBe(true);
  });

  it("makes new units that fail verification twice unverified, and reads with fixed lines", async () => {
    const f = await fixture();
    create.mockResolvedValue(unitReply("今年いちばんの一曲です。"));
    const ep = await buildEpisode(keyed, env.DB, f.a, { size: 2, seed: "s" });
    expect(create).toHaveBeenCalledTimes(4);
    expect(ep.verified).toBe(true);
    for (const seg of ep.segments) expect(seg.lines.filter((l) => l.type === "dj").every((l) => l.type === "dj" && l.fixed === true)).toBe(true);
    expect([...(await getUnits(env.DB, [f.near.id, f.far.id], "ja")).values()].map((u) => u.verified)).toEqual([false, false]);
  });

  it("lets the DJ say the work's own year", async () => {
    const f = await fixture();
    await env.DB.prepare("UPDATE items SET year = 2016").run();
    create.mockResolvedValue(unitReply("2016年の作品です。"));
    const ep = await buildEpisode(keyed, env.DB, f.a, { size: 2, seed: "s" });
    expect(create).toHaveBeenCalledTimes(2);
    expect(ep.verified).toBe(true);
    expect(djTexts(ep.segments.find((s) => s.itemId === f.i1)!.lines)).toContain("2016年の作品です。");
  });

  it("logs the HTTP status when the script call fails, and reads letters only", async () => {
    const f = await fixture();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    create.mockImplementation(async () => {
      throw new Error("unused");
    });
    vi.unstubAllGlobals();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "bad key" } }), { status: 401, headers: { "content-type": "application/json" } })));
    const ep = await buildEpisode(keyed, env.DB, f.a, { size: 2, seed: "s" });
    expect(ep.verified).toBe(true);
    expect(ep.segments[0]!.lines[2]).toEqual({ type: "dj", text: expect.stringMatching(/からのお便りです。$/), fixed: true });
    expect(warn.mock.calls.some((c) => c.includes("status 401"))).toBe(true);
  });

  it("composes fixed lines only without calling Claude when there is no key and no unit", async () => {
    const f = await fixture();
    const ep = await buildEpisode(keyless, env.DB, f.a, { size: 2, seed: "s" });
    expect(create).not.toHaveBeenCalled();
    expect(ep.verified).toBe(true);
    for (const seg of ep.segments) expect(seg.lines[2]).toEqual({ type: "dj", text: expect.stringMatching(/からのお便りです。$/), fixed: true });
  });

  it("composes fixed lines only without calling Claude when today's units are at UNIT_DAILY_LIMIT", async () => {
    const f = await fixture();
    create.mockResolvedValue(unitReply());
    for (const limit of ["0", "1"]) {
      if (limit === "1") await storeUnit(f.mine.id, "前の日の紹介です。", "前の日の感想です。", false);
      const ep = await buildEpisode({ ...keyed, UNIT_DAILY_LIMIT: limit } as Env, env.DB, f.a, { size: 2, seed: "s" });
      expect(ep.verified).toBe(true);
      for (const seg of ep.segments) expect(seg.lines[2]).toEqual({ type: "dj", text: expect.stringMatching(/からのお便りです。$/), fixed: true });
    }
    expect(create).not.toHaveBeenCalled();
    expect((await getUnits(env.DB, [f.near.id, f.far.id], "ja")).size).toBe(0);
  });

  it("falls back to readings only when Claude keeps returning a broken script", async () => {
    const f = await fixture();
    create.mockResolvedValue({ content: [{ type: "text", text: "はい" }] });
    const ep = await buildEpisode(keyed, env.DB, f.a, { size: 2, seed: "s" });
    expect(ep.verified).toBe(true);
    for (const seg of ep.segments) expect(seg.lines[2]).toEqual({ type: "dj", text: expect.stringMatching(/からのお便りです。$/), fixed: true });
  });

  it("never reads a found voice without a source, even the oldest of its work, and still verifies", async () => {
    const f = await fixture();
    const bad = await insertLetter(env.DB, letterDraft(f.i1, { kind: "found", listenerId: null, sourceAuthor: "@x", sourceUrl: null, body: "no link", bodyJa: "出典なし" }));
    await oldest(bad.id);
    const ep = await buildEpisode(keyless, env.DB, f.a, { size: 2, seed: "s" });
    expect(ep.verified).toBe(true);
    expect(ep.segments.flatMap((s) => s.lines).some((l) => l.type === "letter" && l.letterId === bad.id)).toBe(false);
    expect(texts(ep.segments.find((s) => s.itemId === f.i1)!.lines)).toContain(`letter:${f.far.id}`);
  });

  it("speaks a found voice's author and site", async () => {
    const f = await fixture();
    await oldest((await insertLetter(env.DB, letterDraft(f.i1, { kind: "found", listenerId: null, sourceAuthor: "@jazzcat", sourceUrl: "https://youtu.be/x", body: "so good", bodyJa: "とてもいい" }))).id);
    const ep = await buildEpisode(keyless, env.DB, f.a, { size: 2, seed: "s" });
    const texts = ep.segments.flatMap((s) => djTexts(s.lines));
    expect(texts).toContain("ネットで見つけた声です。@jazzcatさん、YouTubeのコメントから。");
  });

  it("verifies a found voice from a non-YouTube site and says the host", async () => {
    const f = await fixture();
    await oldest((await insertLetter(env.DB, letterDraft(f.i1, { kind: "found", listenerId: null, sourceAuthor: "ゆき", sourceUrl: "https://note.com/yuki/n/abc", body: "遠い歌", bodyJa: "遠い歌" }))).id);
    const ep = await buildEpisode(keyless, env.DB, f.a, { size: 2, seed: "s" });
    expect(ep.verified).toBe(true);
    expect(ep.segments.flatMap((s) => djTexts(s.lines))).toContain("ネットで見つけた声です。ゆきさん、note.comのコメントから。");
  });

  it("does not count template wording as a quote when a letter happens to contain it", async () => {
    const f = await fixture();
    // Each letter is read in the segment whose fixed line it echoes: the found voice's own hand-over, and the 私も on i0.
    await oldest((await insertLetter(env.DB, letterDraft(f.i1, { kind: "found", listenerId: null, sourceAuthor: "@jazzcat", sourceUrl: "https://youtu.be/x", body: "ネットで見つけた声ですよね、これ。", bodyJa: "ネットで見つけた声ですよね、これ。" }))).id);
    await oldest((await insertLetter(env.DB, letterDraft(f.i0, { listenerId: null, radioName: "ゆう", place: "", body: "那覇にお住まいの、あおいさんから『私も』が届いていますね", bodyJa: "那覇にお住まいの、あおいさんから『私も』が届いていますね" }))).id);
    const ep = await buildEpisode(keyless, env.DB, f.a, { size: 2, seed: "s" });
    expect(ep.verified).toBe(true);
    expect(ep.report.pii).toBe(true);
    const texts = ep.segments.flatMap((s) => djTexts(s.lines));
    expect(texts).toContain("ネットで見つけた声です。@jazzcatさん、YouTubeのコメントから。");
    expect(texts).toContain("那覇にお住まいの、あおいさんから『私も』が届いています");
  });

  it("still fails a fixed line whose filled-in name quotes a letter", async () => {
    const f = await fixture();
    await insertLetter(env.DB, letterDraft(f.i0, { kind: "watashimo", listenerId: null, radioName: "雨の日に聴きました。", place: "", parentLetterId: f.mine.id, body: "私も", bodyJa: "私も" }));
    const err = await buildEpisode(keyless, env.DB, f.a, { size: 2, seed: "s" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EpisodeUnverifiedError);
    expect((err as EpisodeUnverifiedError).report.details.some((d) => d.includes("quotes a letter"))).toBe(true);
  });

  it("verifies readings only when a reaction's radio name looks like an email address", async () => {
    const f = await fixture();
    await insertLetter(env.DB, letterDraft(f.i0, { kind: "watashimo", listenerId: null, radioName: "a@b.co", place: "", parentLetterId: f.mine.id, body: "私も", bodyJa: "私も" }));
    const ep = await buildEpisode(keyless, env.DB, f.a, { size: 2, seed: "s" });
    expect(ep.verified).toBe(true);
    expect(ep.segments.flatMap((s) => djTexts(s.lines))).toContain("a@b.coさんから『私も』が届いています");
  });

  it("a segment whose only letters are sourceless found voices is dropped", async () => {
    const f = await fixture();
    const lone = (await insertItem(env.DB, itemDraft({ title: "出典のない曲" }))).id;
    await insertLetter(env.DB, letterDraft(lone, { kind: "found", listenerId: null, sourceAuthor: "@x", sourceUrl: null, body: "no link", bodyJa: "出典なし" }));
    const ep = await buildEpisode(keyless, env.DB, f.a, { size: 6, seed: "s" });
    expect(ep.segments.map((s) => s.itemId)).not.toContain(lone);
    expect(ep.segments.map((s) => s.itemId).sort()).toEqual([f.i0, f.i1].sort());
    expect(ep.verified).toBe(true);
  });

  it("marks an episode whose requested letter took the first seat and speaks its verified unit", async () => {
    const f = await fixture();
    await storeUnit(f.near.id, "近くの紹介です。", "近くの感想です。");
    const ep = await buildEpisode(keyless, env.DB, f.a, { size: 2, seed: "s", letterId: f.near.id });
    expect(ep.segments[0]?.itemId).toBe(f.i0);
    expect(texts(ep.segments[0]!.lines)).toContain(`letter:${f.near.id}`);
    const unitTexts = ep.segments[0]!.lines.flatMap((l) => (l.type === "dj" && l.unit?.letterId === f.near.id ? [l.text] : []));
    expect(unitTexts).toEqual(["近くの紹介です。", "近くの感想です。"]);
    expect(ep.report).toMatchObject({ verbatim: true, sources: true, topical: true, pii: true });
    expect(ep.report.selection).toEqual({ asked: true });
  });

  it("keeps the asked mark when a stored unit fails in the programme and fixed lines take over", async () => {
    const f = await fixture();
    const quote = "海の見える駅で聴いていました。";
    const b = await createListener(env.DB);
    await insertLetter(env.DB, letterDraft(f.i0, { kind: "reply", listenerId: b.id, radioName: "ゆう", place: "", parentLetterId: f.mine.id, body: quote, bodyJa: quote }));
    await storeUnit(f.near.id, "近くの紹介です。", "海の見える駅で聴いていました、という方も。");
    const ep = await buildEpisode(keyless, env.DB, f.a, { size: 1, seed: "s", letterId: f.near.id });
    expect(ep.segments[0]!.lines.filter((l) => l.type === "dj").every((l) => l.type === "dj" && l.fixed === true)).toBe(true);
    expect(ep.report.selection).toEqual({ asked: true });
  });

  it("does not mark an episode when the requested letter is gone from the final plan and another letter remains", async () => {
    const f = await fixture();
    const lone = (await insertItem(env.DB, itemDraft({ title: "消える曲" }))).id;
    const other = await createListener(env.DB);
    const asked = await insertLetter(env.DB, letterDraft(lone, { listenerId: other.id, body: "消える手紙", bodyJa: "消える手紙" }));
    // The letter is public when it is asked for, then withdrawn before the programme loads it.
    const withdrawOnRead = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop !== "prepare") {
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        }
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (!sql.endsWith("WHERE letters.id = ?")) return stmt;
          return new Proxy(stmt, {
            get(t, p) {
              if (p !== "bind") {
                const v = Reflect.get(t, p, t);
                return typeof v === "function" ? v.bind(t) : v;
              }
              return (...args: unknown[]) => {
                const bound = t.bind(...args);
                if (args[0] !== asked.id) return bound;
                return new Proxy(bound, {
                  get(bt, bp) {
                    if (bp === "first") {
                      return async (...a: unknown[]) => {
                        const row = await (bt.first as (...x: unknown[]) => Promise<unknown>)(...a);
                        await target.prepare("UPDATE letters SET status = 'withdrawn' WHERE id = ?").bind(asked.id).run();
                        return row;
                      };
                    }
                    const v = Reflect.get(bt, bp, bt);
                    return typeof v === "function" ? v.bind(bt) : v;
                  },
                });
              };
            },
          });
        };
      },
    });
    const ep = await buildEpisode(keyless, withdrawOnRead as D1Database, f.a, { size: 2, seed: "s", letterId: asked.id });
    expect(ep.segments[0]?.itemId).not.toBe(lone);
    expect(ep.segments.flatMap((s) => texts(s.lines)).some((t) => t.startsWith("letter:"))).toBe(true);
    expect(ep.report.selection).toBeUndefined();
    expect(ep.report).not.toHaveProperty("selection");
  });

  it("reads a reply once when it is both a selected letter and a reaction in the same segment", async () => {
    const f = await fixture();
    // `mineReply` answers the listener's own letter on i0, so it airs as a reaction; selection must not read it again.
    const ep = await buildEpisode(keyless, env.DB, f.a, { size: 3, seed: "s" });
    const reads = ep.segments.flatMap((s) => s.lines).filter((l) => l.type === "letter" && l.letterId === f.mineReply.id);
    expect(reads).toHaveLength(1);
  });

  it("an echo segment with no readable letter still airs with its reaction lines", async () => {
    const f = await fixture();
    // A work only the listener wrote about, answered by someone else since the last letter they heard.
    const echo = (await insertItem(env.DB, itemDraft({ title: "返事のあった曲" }))).id;
    const own = await insertLetter(env.DB, letterDraft(echo, { listenerId: f.a.id, body: "私の一通。", bodyJa: "私の一通。" }));
    const at = new Date(Date.now() - 60_000).toISOString();
    const heard = await insertEpisode(env.DB, { listenerId: f.a.id, segments: [], verified: true, report: { verbatim: true, sources: true, topical: true, pii: true, details: [] }, station: "mine", createdAt: at });
    await recordListen(env.DB, { listenerId: f.a.id, episodeId: heard.id, letterId: f.far.id, segmentIndex: 0, heardAt: at });
    // The fixture's reactions on i0 came before that, so only this work is an echo.
    await env.DB.prepare("UPDATE letters SET created_at = '2020-01-01T00:00:00Z' WHERE parent_letter_id = ?").bind(f.mine.id).run();
    const b = await createListener(env.DB);
    await insertLetter(env.DB, letterDraft(echo, { kind: "reply", listenerId: b.id, radioName: "そら", place: "熊本", parentLetterId: own.id, body: "届きました", bodyJa: "届きました" }));
    const ep = await buildEpisode(keyless, env.DB, f.a, { size: 3, seed: "s" });
    const seg = ep.segments.find((s) => s.itemId === echo)!;
    expect(seg).toBeDefined();
    expect(seg.lines).toContainEqual(expect.objectContaining({ type: "letter", text: "届きました", kind: "reply" }));
    expect(seg.lines.some((l) => l.type === "letter" && l.letterId === own.id)).toBe(false);
    expect(ep.verified).toBe(true);
  });

  it("an episode can end up with no segment at all when every letter is sourceless", async () => {
    const lone = (await insertItem(env.DB, itemDraft({ title: "出典のない曲" }))).id;
    await insertLetter(env.DB, letterDraft(lone, { kind: "found", listenerId: null, sourceAuthor: "@x", sourceUrl: null, body: "no link", bodyJa: "出典なし" }));
    const ep = await buildEpisode(keyless, env.DB, await createListener(env.DB), { station: { kind: "world" }, seed: "s" });
    expect(ep.segments).toEqual([]);
  });

  it("throws EpisodeUnverifiedError when even the readings-only episode fails", async () => {
    const f = await fixture();
    // A reaction whose radio name is the listener's own id: the fixed line would read the account aloud.
    await insertLetter(env.DB, letterDraft(f.i0, { kind: "watashimo", listenerId: null, radioName: f.a.id, place: "", parentLetterId: f.mine.id, body: "私も", bodyJa: "私も" }));
    const err = await buildEpisode(keyless, env.DB, f.a, { size: 2, seed: "s" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EpisodeUnverifiedError);
    expect((err as EpisodeUnverifiedError).report.pii).toBe(false);
  });

  it("a public station builds a verified episode from the owner's own letter, read to a guest", async () => {
    const owner = await createListener(env.DB);
    const guest = await createListener(env.DB);
    const writer = await createListener(env.DB);
    const item = (await insertItem(env.DB, itemDraft({ title: "持ち主の曲" }))).id;
    const fav = (await insertItem(env.DB, itemDraft({ title: "お気に入り" }))).id;
    await upsertHistory(env.DB, [{ listenerId: owner.id, itemId: fav, source: "manual", occurredAt: null, rank: 1 }]);
    await insertLetter(env.DB, letterDraft(fav, { listenerId: writer.id, body: "好きです。", bodyJa: "好きです。" }));
    const own = await insertLetter(env.DB, letterDraft(item, { listenerId: owner.id, body: "持ち主の一通。", bodyJa: "持ち主の一通。" }));
    const ep = await buildEpisode(keyless, env.DB, guest, { station: { kind: "public", ownerId: owner.id }, seed: "t" });
    expect(ep.verified).toBe(true);
    expect(ep.listenerId).toBe(guest.id);
    expect(ep.segments.map((s) => s.itemId)).toEqual([item]);
    expect(ep.segments[0]?.lines.filter((l) => l.type === "letter").map((l) => (l as { letterId: string }).letterId)).toEqual([own.id]);
  });

  it("a public station reads the owner's 一言 after a letter they answered, and nobody else's; the owner's own letters play without one", async () => {
    const owner = await createListener(env.DB, { radioName: "ヒロ", place: "大船渡" });
    const guest = await createListener(env.DB);
    const writer = await createListener(env.DB);
    const answeredWork = (await insertItem(env.DB, itemDraft({ title: "返事をした曲" }))).id;
    const ownWork = (await insertItem(env.DB, itemDraft({ title: "持ち主の曲" }))).id;
    const answered = await insertLetter(env.DB, letterDraft(answeredWork, { listenerId: writer.id, radioName: "しずく", place: "松本", body: "雨の日に聴きました。", bodyJa: "雨の日に聴きました。" }));
    const reply = await insertLetter(env.DB, letterDraft(answeredWork, { kind: "reply", listenerId: owner.id, radioName: "ヒロ", place: "大船渡", parentLetterId: answered.id, body: "わかります", bodyJa: "わかります" }));
    const stranger = await insertLetter(env.DB, letterDraft(answeredWork, { kind: "reply", listenerId: guest.id, radioName: "そら", place: "熊本", parentLetterId: answered.id, body: "よそからの一言", bodyJa: "よそからの一言" }));
    const own = await insertLetter(env.DB, letterDraft(ownWork, { listenerId: owner.id, body: "持ち主の一通。", bodyJa: "持ち主の一通。" }));
    const ep = await buildEpisode(keyless, env.DB, guest, { station: { kind: "public", ownerId: owner.id }, seed: "t" });
    expect(ep.verified).toBe(true);
    const said = texts(ep.segments.find((s) => s.itemId === answeredWork)!.lines);
    const at = said.indexOf(`letter:${answered.id}`);
    expect(said.slice(at + 1)).toEqual(["大船渡にお住まいの、ヒロさんから一言が届いています", `letter:${reply.id}`]);
    expect(said).not.toContain(`letter:${stranger.id}`);
    const ownSaid = texts(ep.segments.find((s) => s.itemId === ownWork)!.lines);
    expect(ownSaid[ownSaid.length - 1]).toBe(`letter:${own.id}`);
    expect(ownSaid.some((x) => x.endsWith("から一言が届いています"))).toBe(false);
  });

  /** Two far works, and a work only the listener wrote about, so the programme never airs 「人気者」 itself. */
  async function farOfAPopularWork(): Promise<{ a: Listener; popularId: string }> {
    const a = await createListener(env.DB);
    const popular = await insertItem(env.DB, itemDraft({ title: "人気者", creator: "人気バンド" }));
    await insertLetter(env.DB, letterDraft(popular.id, { listenerId: a.id, body: "この曲が好きです。", bodyJa: "この曲が好きです。" }));
    const c = await createListener(env.DB);
    for (const title of ["遠い海", "別の島"]) {
      const it = await insertItem(env.DB, itemDraft({ title, creator: "誰か", kind: "book" }));
      const letter = await insertLetter(env.DB, letterDraft(it.id, { listenerId: c.id, radioName: "しずく", place: "松本", body: "朝に開いた本です。", bodyJa: "朝に開いた本です。" }));
      await storeUnit(letter.id, "静かな一冊です。", "いいお便りでした。");
    }
    return { a, popularId: popular.id };
  }

  it("verifies a programme whose far bridge names the listener's work 「人気者」", async () => {
    const { a, popularId } = await farOfAPopularWork();
    create.mockReturnValue(toolUse("write_bridge", { line: "人気バンドの『人気者』とは少し違う一冊です。" }));
    const ep = await buildEpisode(keyed, env.DB, a, { size: 2, seed: "s", dial: 0 });
    expect(ep.verified).toBe(true);
    expect(ep.report.details).toEqual([]);
    expect(ep.segments.map((s) => s.itemId)).not.toContain(popularId);
    expect(djTexts(ep.segments.flatMap((s) => s.lines))).toContain("人気バンドの『人気者』とは少し違う一冊です。");
  });

  it("airs the fixed far bridge when the written line says 人気 outside that title", async () => {
    const { a, popularId } = await farOfAPopularWork();
    create.mockReturnValue(toolUse("write_bridge", { line: "人気バンドの『人気者』は人気です。" }));
    const ep = await buildEpisode(keyed, env.DB, a, { size: 2, seed: "s", dial: 0 });
    expect(ep.verified).toBe(true);
    expect(ep.report.details).toEqual([]);
    expect(ep.segments.map((s) => s.itemId)).not.toContain(popularId);
    const said = djTexts(ep.segments.flatMap((s) => s.lines));
    expect(said).toContain("次は、少し遠くからのお便りです。");
    expect(said.some((text) => text.includes("人気"))).toBe(false);
  });

  it("a public station bridges its later segments with the neutral next line", async () => {
    const owner = await createListener(env.DB);
    const guest = await createListener(env.DB);
    for (const title of ["一つ目", "二つ目"]) {
      const id = (await insertItem(env.DB, itemDraft({ title }))).id;
      await insertLetter(env.DB, letterDraft(id, { listenerId: owner.id, body: `${title}が好きです。`, bodyJa: `${title}が好きです。` }));
    }
    const ep = await buildEpisode(keyless, env.DB, guest, { station: { kind: "public", ownerId: owner.id }, seed: "t" });
    expect(ep.verified).toBe(true);
    expect(ep.segments).toHaveLength(2);
    expect(ep.segments[1]!.lines[0]).toMatchObject({ bridge: "bridge.next" });
    expect(ep.segments.flatMap((s) => s.lines).some((l) => l.type === "dj" && l.bridge === "bridge.near")).toBe(false);
  });
});
