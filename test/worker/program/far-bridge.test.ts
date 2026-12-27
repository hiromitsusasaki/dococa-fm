import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getItem, insertItem, setItemReading } from "../../../src/worker/db/items";
import { insertLetter, setLetterStatus } from "../../../src/worker/db/letters";
import { createListener } from "../../../src/worker/db/listeners";
import type { Env } from "../../../src/worker/env";
import { composeEpisode } from "../../../src/worker/program/compose";
import { BRIDGE_SYSTEM, farBridgeIds, farBridges, withFarBridges } from "../../../src/worker/program/far-bridge";
import { verifyEpisode } from "../../../src/worker/program/verify";
import type { Item, Letter, Listener } from "../../../src/worker/types";
import { expectInstructedTool, stubAnthropic, toolUse } from "../../helpers/anthropic";
import { countingD1 } from "../../helpers/d1-count";
import { resetDb } from "../../helpers/db";
import { itemDraft, letterDraft } from "../db/helpers";

const keyed = { ...env, ANTHROPIC_API_KEY: "sk-test" } as Env;
const keyless = { ...env, ANTHROPIC_API_KEY: "" } as Env;
const reply = (line: string) => toolUse("write_bridge", { line });

/** Listener A wrote about 「夜の窓」; the next work, 「遠い海」, is someone else's letter. */
async function fixture(): Promise<{ a: Listener; mine: Item; next: Item; letter: Letter; items: Map<string, Item>; letters: Map<string, Letter> }> {
  const a = await createListener(env.DB);
  const mine = await insertItem(env.DB, itemDraft({ title: "夜の窓", creator: "TOKYO BAND" }));
  await setItemReading(env.DB, mine.id, { creator: "トウキョウバンド" });
  const next = await insertItem(env.DB, itemDraft({ title: "遠い海", creator: "誰か", kind: "book" }));
  await insertLetter(env.DB, letterDraft(mine.id, { listenerId: a.id, body: "窓の外の灯りを思い出す曲。", bodyJa: "窓の外の灯りを思い出す曲。" }));
  const letter = await insertLetter(env.DB, letterDraft(next.id, { radioName: "しずく", place: "松本", body: "海の匂いがする本でした。", bodyJa: "海の匂いがする本でした。" }));
  return { a, mine: (await getItem(env.DB, mine.id))!, next, letter, items: new Map([[next.id, next]]), letters: new Map([[letter.id, letter]]) };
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

describe("bridge instructions", () => {
  it("tells the DJ, in both languages, not to mention popularity", () => {
    expect(BRIDGE_SYSTEM.ja).toContain("人気や反響の多さを言わない。");
    expect(BRIDGE_SYSTEM.en).toContain("Do not mention popularity or the size of the response.");
  });
});

describe("farBridges", () => {
  it("before a far work, airs Claude's line naming one of the listener's works, not fixed, and the programme verifies", async () => {
    const f = await fixture();
    create.mockReturnValue(reply("あなたの好きな『夜の窓』とは少し違う毛色の一冊です。"));
    const bridges = await farBridges(keyed, env.DB, f.a, [f.next.id], f.items, f.letters, "ja");
    expect(bridges.get(f.next.id)).toEqual({ type: "dj", text: "あなたの好きな『夜の窓』とは少し違う毛色の一冊です。", bridge: "bridge.far" });
    expect(create).toHaveBeenCalledTimes(1);
    const req = create.mock.calls[0]![0];
    expectInstructedTool(req, "write_bridge");
    const prompt: string = req.messages[0].content;
    expect(prompt).toContain("題名: 夜の窓");
    expect(prompt).toContain("題名: 遠い海");
    expect(prompt).toContain("45 字以内");
    // Titles, creators and kinds only: no letter body reaches the prompt.
    expect(prompt).not.toContain("窓の外の灯り");
    expect(prompt).not.toContain("海の匂い");
    // In a programme it replaces the fixed far bridge and passes the checks.
    const plan = [
      { itemId: f.mine.id, slot: "near" as const, letterIds: [], reactionIds: [f.letter.id] },
      { itemId: f.next.id, slot: "far" as const, letterIds: [f.letter.id], reactionIds: [] },
    ];
    const items = new Map([...f.items, [f.mine.id, f.mine]]);
    const segments = withFarBridges(composeEpisode(plan, null, f.letters, items, "ja", "mine"), bridges);
    expect(segments[1]!.lines[0]).toEqual(bridges.get(f.next.id));
    const report = verifyEpisode(segments, f.letters, f.a, items, "ja");
    expect(report.details).toEqual([]);
  });

  it("voices the listener's work by its reading in `spoken`", async () => {
    const f = await fixture();
    create.mockReturnValue(reply("TOKYO BANDの『夜の窓』とは違う色の一冊です。"));
    const bridges = await farBridges(keyed, env.DB, f.a, [f.next.id], f.items, f.letters, "ja");
    expect(bridges.get(f.next.id)).toMatchObject({ text: "TOKYO BANDの『夜の窓』とは違う色の一冊です。", spoken: "トウキョウバンドの『夜の窓』とは違う色の一冊です。" });
  });

  it.each([
    ["fails verification (a count)", "『夜の窓』が好きな3人にも届いた一冊です。"],
    ["fails verification (playback)", "『夜の窓』のあとは、この一冊をどうぞ。"],
    ["says the next work's title", "『夜の窓』から『遠い海』へ。"],
    ["names none of the listener's works", "少し遠くの一冊です。"],
    ["is longer than 45 characters", `『夜の窓』${"とても".repeat(20)}遠い一冊です。`],
  ])("keeps the fixed bridge when the line %s, and stores nothing", async (_why, line) => {
    const f = await fixture();
    create.mockReturnValue(reply(line));
    expect((await farBridges(keyed, env.DB, f.a, [f.next.id], f.items, f.letters, "ja")).size).toBe(0);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM bridges").first<{ n: number }>())!.n).toBe(0);
  });

  it("keeps the fixed bridge without Claude, and for a listener with no own voice", async () => {
    const f = await fixture();
    expect((await farBridges(keyless, env.DB, f.a, [f.next.id], f.items, f.letters, "ja")).size).toBe(0);
    const b = await createListener(env.DB);
    expect((await farBridges(keyed, env.DB, b, [f.next.id], f.items, f.letters, "ja")).size).toBe(0);
    expect(create).not.toHaveBeenCalled();
  });

  it("keeps the fixed bridge when Claude errors", async () => {
    const f = await fixture();
    create.mockImplementation(() => {
      throw new Error("down");
    });
    expect((await farBridges(keyed, env.DB, f.a, [f.next.id], f.items, f.letters, "ja")).size).toBe(0);
  });

  it("keeps the fixed bridge when today's bridges are at BRIDGE_DAILY_LIMIT, and 0 pauses", async () => {
    const f = await fixture();
    create.mockReturnValue(reply("あなたの好きな『夜の窓』とは少し違う一冊です。"));
    expect((await farBridges({ ...keyed, BRIDGE_DAILY_LIMIT: "0" } as Env, env.DB, f.a, [f.next.id], f.items, f.letters, "ja")).size).toBe(0);
    expect(create).not.toHaveBeenCalled();
    expect((await farBridges({ ...keyed, BRIDGE_DAILY_LIMIT: "1" } as Env, env.DB, f.a, [f.next.id], f.items, f.letters, "ja")).size).toBe(1);
    const other = await insertItem(env.DB, itemDraft({ title: "別の本", kind: "book" }));
    expect((await farBridges({ ...keyed, BRIDGE_DAILY_LIMIT: "1" } as Env, env.DB, f.a, [other.id], new Map([[other.id, other]]), f.letters, "ja")).size).toBe(0);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("reuses the stored line for the same listener and work, without asking again", async () => {
    const f = await fixture();
    create.mockReturnValue(reply("あなたの好きな『夜の窓』とは少し違う一冊です。"));
    const first = await farBridges(keyed, env.DB, f.a, [f.next.id], f.items, f.letters, "ja");
    create.mockReturnValue(reply("『夜の窓』とは別の一冊です。"));
    const second = await farBridges(keyed, env.DB, f.a, [f.next.id], f.items, f.letters, "ja");
    expect(second.get(f.next.id)).toEqual(first.get(f.next.id));
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("writes the line again once the work it named is no longer one of the listener's", async () => {
    const f = await fixture();
    create.mockReturnValue(reply("あなたの好きな『夜の窓』とは少し違う一冊です。"));
    await farBridges(keyed, env.DB, f.a, [f.next.id], f.items, f.letters, "ja");
    expect(await env.DB.prepare("SELECT named_item_id AS n FROM bridges").first<{ n: string }>()).toEqual({ n: f.mine.id });
    // The listener takes their letter on 「夜の窓」 back, and writes about another work.
    await setLetterStatus(env.DB, (await env.DB.prepare("SELECT id FROM letters WHERE item_id = ?").bind(f.mine.id).first<{ id: string }>())!.id, "withdrawn");
    const other = await insertItem(env.DB, itemDraft({ title: "朝の駅", creator: "誰か" }));
    await insertLetter(env.DB, letterDraft(other.id, { listenerId: f.a.id, body: "駅のベンチで。", bodyJa: "駅のベンチで。" }));
    create.mockReturnValue(reply("あなたの好きな『朝の駅』とは少し違う一冊です。"));
    const again = await farBridges(keyed, env.DB, f.a, [f.next.id], f.items, f.letters, "ja");
    expect(again.get(f.next.id)?.text).toBe("あなたの好きな『朝の駅』とは少し違う一冊です。");
    expect(create).toHaveBeenCalledTimes(2);
    expect(await env.DB.prepare("SELECT named_item_id AS n, COUNT(*) AS c FROM bridges").first()).toEqual({ n: other.id, c: 1 });
  });

  it("does not count a one-character title as named", async () => {
    const a = await createListener(env.DB);
    const short = await insertItem(env.DB, itemDraft({ title: "海", creator: "誰か" }));
    await insertLetter(env.DB, letterDraft(short.id, { listenerId: a.id, body: "x", bodyJa: "x" }));
    const next = await insertItem(env.DB, itemDraft({ title: "遠い山", creator: "誰か", kind: "book" }));
    create.mockReturnValue(reply("海の向こうから届いたような一冊です。"));
    expect((await farBridges(keyed, env.DB, a, [next.id], new Map([[next.id, next]]), new Map(), "ja")).size).toBe(0);
  });

  it("asks in English for an English programme, and stores it apart", async () => {
    const f = await fixture();
    create.mockReturnValue(reply("A different shade from your beloved '夜の窓'."));
    const bridges = await farBridges(keyed, env.DB, f.a, [f.next.id], f.items, f.letters, "en");
    expect(bridges.get(f.next.id)).toEqual({ type: "dj", text: "A different shade from your beloved '夜の窓'.", bridge: "bridge.far" });
    const req = create.mock.calls[0]![0];
    expect(req.system).toContain("You are the DJ of Dococa FM");
    expect(req.messages[0].content).toContain("Title: 夜の窓");
    expect(req.messages[0].content).toContain("names exactly one of the listener's works");
    const row = await env.DB.prepare("SELECT lang, spoken FROM bridges").first<{ lang: string; spoken: string | null }>();
    expect(row).toEqual({ lang: "en", spoken: null });
  });
});

/** Listener A wrote about 「人気者」(creator 「人気バンド」); the next work is someone else's, and is the only work in `items`. */
async function popularFixture(): Promise<{ a: Listener; mine: Item; next: Item; letter: Letter; items: Map<string, Item>; letters: Map<string, Letter> }> {
  const a = await createListener(env.DB);
  const mine = await insertItem(env.DB, itemDraft({ title: "人気者", creator: "人気バンド" }));
  await insertLetter(env.DB, letterDraft(mine.id, { listenerId: a.id, body: "この曲が好きです。", bodyJa: "この曲が好きです。" }));
  const next = await insertItem(env.DB, itemDraft({ title: "遠い海", creator: "誰か", kind: "book" }));
  const letter = await insertLetter(env.DB, letterDraft(next.id, { radioName: "しずく", place: "松本", body: "朝に開いた本です。", bodyJa: "朝に開いた本です。" }));
  return { a, mine: (await getItem(env.DB, mine.id))!, next, letter, items: new Map([[next.id, next]]), letters: new Map([[letter.id, letter]]) };
}

const NAMED = "人気バンドの『人気者』とは少し違う一冊です。";

describe("a bridge naming the listener's own work", () => {
  it("passes when the title and the creator are the only measure words, and the programme that airs it verifies", async () => {
    const f = await popularFixture();
    create.mockReturnValue(reply(NAMED));
    const bridges = await farBridges(keyed, env.DB, f.a, [f.next.id], f.items, f.letters, "ja");
    expect(bridges.get(f.next.id)).toMatchObject({ type: "dj", text: NAMED, bridge: "bridge.far" });
    const plan = [{ itemId: f.next.id, slot: "far" as const, letterIds: [f.letter.id], reactionIds: [] as string[] }];
    const segments = withFarBridges(composeEpisode(plan, null, f.letters, f.items, "ja", "mine", { first: false }), bridges);
    expect(segments[0]!.lines[0]).toMatchObject({ text: NAMED });
    expect(verifyEpisode(segments, f.letters, f.a, f.items, "ja").details).toEqual([]);
  });

  it("reuses the stored line, still passing, in the same two statements", async () => {
    const f = await popularFixture();
    create.mockReturnValue(reply(NAMED));
    const first = await farBridges(keyed, env.DB, f.a, [f.next.id], f.items, f.letters, "ja");
    const counted = countingD1(env.DB);
    // A fresh map without the listener's work, as a new programme starts: the reused line must supply it.
    const items = new Map([[f.next.id, f.next]]);
    const second = await farBridges(keyed, counted.db, f.a, [f.next.id], items, f.letters, "ja");
    expect(second.get(f.next.id)).toEqual(first.get(f.next.id));
    expect(second.get(f.next.id)?.text).toBe(NAMED);
    expect(create).toHaveBeenCalledTimes(1);
    expect(counted.count()).toBe(2);
    const plan = [{ itemId: f.next.id, slot: "far" as const, letterIds: [f.letter.id], reactionIds: [] as string[] }];
    const segments = withFarBridges(composeEpisode(plan, null, f.letters, items, "ja", "mine", { first: false }), second);
    expect(verifyEpisode(segments, f.letters, f.a, items, "ja").details).toEqual([]);
  });

  it("drops a line that says 人気 outside the title and the creator, and stores nothing", async () => {
    const f = await popularFixture();
    create.mockReturnValue(reply("人気バンドの『人気者』は人気です。"));
    expect((await farBridges(keyed, env.DB, f.a, [f.next.id], f.items, f.letters, "ja")).size).toBe(0);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM bridges").first<{ n: number }>())!.n).toBe(0);
  });

  it("drops a stored line that says 人気 outside the title and falls back to the fixed line without asking again", async () => {
    const f = await popularFixture();
    await env.DB.prepare(
      "INSERT INTO bridges (listener_id, item_id, lang, text, spoken, named_item_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(f.a.id, f.next.id, "ja", "人気バンドの『人気者』は人気です。", null, f.mine.id, new Date().toISOString())
      .run();
    const counted = countingD1(env.DB);
    const items = new Map([[f.next.id, f.next]]);
    expect((await farBridges(keyed, counted.db, f.a, [f.next.id], items, f.letters, "ja")).size).toBe(0);
    expect(create).not.toHaveBeenCalled();
    expect(counted.count()).toBe(2);
  });
});

describe("farBridgeIds", () => {
  const plan = [
    { itemId: "a", slot: "far" as const },
    { itemId: "b", slot: "near" as const },
    { itemId: "c", slot: "far" as const },
  ];
  it("on the listener's own radio, the far works after the opening", () => {
    expect(farBridgeIds(plan, "mine", true)).toEqual(["c"]);
    expect(farBridgeIds(plan, "mine", false)).toEqual(["a", "c"]);
  });
  it("none on world or a public radio: they keep the fixed line", () => {
    expect(farBridgeIds(plan, "world", false)).toEqual([]);
    expect(farBridgeIds(plan, "public", false)).toEqual([]);
  });
});
