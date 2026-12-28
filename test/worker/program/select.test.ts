import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { insertEpisode } from "../../../src/worker/db/episodes";
import { upsertHistory } from "../../../src/worker/db/history";
import { insertItem, setItemVec } from "../../../src/worker/db/items";
import { insertLetter, setLetterStatus } from "../../../src/worker/db/letters";
import { createListener } from "../../../src/worker/db/listeners";
import { recordListen } from "../../../src/worker/db/listens";
import { seededRng, selectProgram, shuffle } from "../../../src/worker/program/select";
import { ECHO_SQL } from "../../../src/worker/program/select-sql";
import type { Letter, Listener } from "../../../src/worker/types";
import { angled } from "../../helpers/ai";
import { resetDb } from "../../helpers/db";
import { itemDraft, letterDraft } from "../db/helpers";

type Fixture = {
  a: Listener;
  b: Listener;
  c: Listener;
  items: string[];
  letters: { own: string[]; watashimo: string[]; i0Letters: Letter[] };
};

/**
 * 12 items, 3 listeners. For listener A:
 *   own  = i0..i3 (history) ; near = i0,i1,i2 ; i3 has no letters from others (never selected)
 *   neighbor = i4 (B wrote on A's i0, and B also wrote on i4)
 *   far = i5..i11 (written by C and an unrelated source author)
 */
async function buildFixture(): Promise<Fixture> {
  const a = await createListener(env.DB);
  const b = await createListener(env.DB);
  const c = await createListener(env.DB);
  const items: string[] = [];
  for (let n = 0; n < 12; n++) items.push((await insertItem(env.DB, itemDraft({ title: `item-${n}` }))).id);
  const i = (n: number) => items[n] as string;
  await upsertHistory(
    env.DB,
    [0, 1, 2, 3].map((n) => ({ listenerId: a.id, itemId: i(n), source: "manual" as const, occurredAt: null, rank: null })),
  );
  const put = (itemId: string, over: Parameters<typeof letterDraft>[1]) => insertLetter(env.DB, letterDraft(itemId, over));

  const ownA0 = await put(i(0), { listenerId: a.id, body: "A on 0" });
  const ownA2 = await put(i(2), { listenerId: a.id, body: "A on 2" });
  const i0Letters: Letter[] = [await put(i(0), { listenerId: b.id, body: "B on 0" })];
  for (const who of ["alice", "bob", "carol", "dave"]) {
    i0Letters.push(await put(i(0), { kind: "found", sourceAuthor: who, sourceUrl: `https://example.com/${who}`, body: `${who} on 0` }));
  }
  const w0 = await put(i(0), { kind: "watashimo", listenerId: b.id, parentLetterId: ownA0.id, body: "me too" });
  await put(i(1), { kind: "found", sourceAuthor: "erin", sourceUrl: "https://example.com/erin", body: "erin on 1" });
  await put(i(1), { kind: "found", sourceAuthor: "frank", sourceUrl: "https://example.com/frank", body: "frank on 1" });
  await put(i(2), { kind: "found", sourceAuthor: "gina", sourceUrl: "https://example.com/gina", body: "gina on 2" });
  await put(i(4), { listenerId: b.id, body: "B on 4" });
  for (let n = 5; n <= 11; n++) await put(i(n), { listenerId: c.id, body: `C on ${n}` });
  for (let n = 5; n <= 7; n++) {
    await put(i(n), { kind: "found", sourceAuthor: "zed", sourceUrl: "https://example.com/zed", body: `zed on ${n}` });
  }
  return { a, b, c, items, letters: { own: [ownA0.id, ownA2.id], watashimo: [w0.id], i0Letters } };
}

const bySlot = (p: { slot: string }[], slot: string) => p.filter((s) => s.slot === slot).length;

const REPORT = { verbatim: true, sources: true, topical: true, pii: true, details: [] };

/** A `station` episode of the listener's, made at `at`, with one segment per item. */
const episodeOf = (listenerId: string, at: string, itemIds: string[] = [], station = "mine") =>
  insertEpisode(env.DB, { listenerId, segments: itemIds.map((itemId) => ({ itemId, slot: "near" as const, lines: [] })), verified: true, report: REPORT, station, createdAt: at });

/** The listener heard someone else's letter (a new one by C on i5) at `at`, in an empty episode of `station` made then. */
async function heardAt(f: Fixture, at: string, station = "mine") {
  const ep = await episodeOf(f.a.id, at, [], station);
  const letter = await insertLetter(env.DB, letterDraft(f.items[5]!, { listenerId: f.c.id, body: `C on 5, heard ${at}` }));
  await recordListen(env.DB, { listenerId: f.a.id, episodeId: ep.id, letterId: letter.id, segmentIndex: 0, heardAt: at });
}

describe("selectProgram", () => {
  beforeEach(() => resetDb(env.DB));

  it("seededRng is deterministic and shuffle keeps the elements", () => {
    const r1 = seededRng("x");
    const r2 = seededRng("x");
    expect([r1(), r1(), r1()]).toEqual([r2(), r2(), r2()]);
    const out = shuffle([1, 2, 3, 4, 5, 6], seededRng("y"));
    expect([...out].sort()).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("dial=0.3 gives far 2, near 3, neighbor 1 with the three kinds mixed", async () => {
    const f = await buildFixture();
    const p = await selectProgram(env.DB, { ...f.a, dial: 0.3 }, { seed: "s" });
    expect(p).toHaveLength(6);
    expect(bySlot(p, "far")).toBe(2);
    expect(bySlot(p, "near")).toBe(3);
    expect(bySlot(p, "neighbor")).toBe(1);
    expect(new Set(p.map((s) => s.itemId)).size).toBe(6);
    expect(p[0]?.slot).toBe("near");
    expect(p.findIndex((s) => s.slot === "far")).toBeLessThan(p.length - 1);
    expect(p.filter((s) => s.slot === "near").every((s) => f.items.slice(0, 3).includes(s.itemId))).toBe(true);
    expect(p.find((s) => s.slot === "neighbor")?.itemId).toBe(f.items[4]);
  });

  it("selectProgram_dial_extremes", async () => {
    const f = await buildFixture();
    const low = await selectProgram(env.DB, { ...f.a, dial: 0 }, { seed: "s" });
    expect(bySlot(low, "far")).toBeGreaterThanOrEqual(1);
    const high = await selectProgram(env.DB, { ...f.a, dial: 1 }, { size: 6, seed: "s" });
    expect(high).toHaveLength(6);
    expect(bySlot(high, "far")).toBe(6);
  });

  it("seats that near and neighbor cannot fill go to far, never to the listener's own unwritten works", async () => {
    const f = await buildFixture();
    const d = await createListener(env.DB);
    await upsertHistory(env.DB, [{ listenerId: d.id, itemId: f.items[3] as string, source: "manual", occurredAt: null, rank: null }]);
    const p = await selectProgram(env.DB, { ...d, dial: 0.3 }, { seed: "s" });
    expect(p).toHaveLength(6);
    expect(p.some((s) => s.itemId === f.items[3])).toBe(false);
    expect(p.filter((s) => s.slot === "near")).toEqual([]);
    expect(p.every((s) => s.letterIds.length > 0)).toBe(true);
    expect(new Set(p.map((s) => s.itemId)).size).toBe(6);
  });

  it("every selection has at least one letter", async () => {
    const f = await buildFixture();
    const mine = await selectProgram(env.DB, { ...f.a, dial: 0.3 }, { seed: "s" });
    const world = await selectProgram(env.DB, f.a, { station: { kind: "world" }, size: 10, seed: "w" });
    expect(mine.length).toBeGreaterThan(0);
    expect(world.length).toBeGreaterThan(0);
    expect([...mine, ...world].every((s) => s.letterIds.length >= 1)).toBe(true);
  });

  it("a new listener whose works nobody has written about still gets a full programme from far letters", async () => {
    const seedWriter = await createListener(env.DB);
    for (let n = 0; n < 12; n++) {
      const it = await insertItem(env.DB, itemDraft({ title: `seeded-${n}`, externalIds: { itunes: `s${n}` } }));
      await insertLetter(env.DB, letterDraft(it.id, { listenerId: seedWriter.id, body: `seed ${n}` }));
    }
    const judge = await createListener(env.DB);
    const mine: string[] = [];
    for (let n = 0; n < 3; n++) {
      const it = await insertItem(env.DB, itemDraft({ title: `mine-${n}`, externalIds: { itunes: `m${n}` } }));
      mine.push(it.id);
      await upsertHistory(env.DB, [{ listenerId: judge.id, itemId: it.id, source: "manual", occurredAt: null, rank: null }]);
    }
    // One of them carries the judge's own one-liner from /start: it still counts as nobody else's.
    await insertLetter(env.DB, letterDraft(mine[0]!, { listenerId: judge.id, body: "my note" }));

    const low = await selectProgram(env.DB, { ...judge, dial: 0.3 }, { seed: "s" });
    expect(low).toHaveLength(6);
    expect(low.some((s) => mine.includes(s.itemId))).toBe(false);
    expect(bySlot(low, "far")).toBe(6);
    expect(low.every((s) => s.letterIds.length > 0)).toBe(true);

    const zero = await selectProgram(env.DB, { ...judge, dial: 0 }, { seed: "s" });
    expect(bySlot(zero, "far")).toBe(6);

    const high = await selectProgram(env.DB, { ...judge, dial: 1 }, { seed: "s" });
    expect(bySlot(high, "far")).toBe(6);
    expect(high.some((s) => mine.includes(s.itemId))).toBe(false);
  });

  it("a listener whose only work has no letters from others gets an empty programme", async () => {
    const d = await createListener(env.DB);
    const only = await insertItem(env.DB, itemDraft({ title: "only" }));
    await upsertHistory(env.DB, [{ listenerId: d.id, itemId: only.id, source: "manual", occurredAt: null, rank: null }]);
    expect(await selectProgram(env.DB, d, { seed: "s" })).toEqual([]);
  });

  it("each segment reads exactly one letter, never an own letter, never a reaction", async () => {
    const f = await buildFixture();
    const forbidden = new Set([...f.letters.own, ...f.letters.watashimo]);
    for (const seed of ["a", "b", "c", "d"]) {
      const p = await selectProgram(env.DB, { ...f.a, dial: 0.3 }, { seed });
      for (const seg of p) {
        expect(seg.letterIds).toHaveLength(1);
        for (const id of seg.letterIds) expect(forbidden.has(id)).toBe(false);
      }
      const seg0 = p.find((s) => s.itemId === f.items[0]);
      expect(seg0?.letterIds).toHaveLength(1);
      const allowed = new Set(f.letters.i0Letters.map((l) => l.id));
      for (const id of seg0?.letterIds ?? []) expect(allowed.has(id)).toBe(true);
    }
  });

  it("is deterministic for a seed and varies across seeds", async () => {
    const f = await buildFixture();
    const l = { ...f.a, dial: 0.3 };
    const first = await selectProgram(env.DB, l, { seed: "same" });
    expect(await selectProgram(env.DB, l, { seed: "same" })).toEqual(first);
    const base = first.map((s) => s.itemId).join();
    let differed = false;
    for (const seed of ["1", "2", "3", "4", "5"]) {
      const p = await selectProgram(env.DB, l, { seed });
      if (p.map((s) => s.itemId).join() !== base) differed = true;
    }
    expect(differed).toBe(true);
  });

  it("far never picks an item whose only public row is a watashimo", async () => {
    const f = await buildFixture();
    const lone = await insertItem(env.DB, itemDraft({ title: "lone" }));
    await insertLetter(env.DB, letterDraft(lone.id, { kind: "watashimo", listenerId: f.c.id, parentLetterId: f.letters.own[0] as string }));
    for (const seed of ["a", "b", "c", "d", "e", "f"]) {
      const p = await selectProgram(env.DB, { ...f.a, dial: 1 }, { size: 12, seed });
      expect(p.some((s) => s.itemId === lone.id)).toBe(false);
    }
  });

  describe("反響", () => {
    const earlier = "2026-01-01T00:00:00.000Z";
    const cutoff = "2026-01-02T00:00:00.000Z";
    const after = "2026-01-03T00:00:00.000Z";

    async function reactionItem(f: Fixture, at: string) {
      const item = await insertItem(env.DB, itemDraft({ title: "echo" }));
      const parent = await insertLetter(env.DB, letterDraft(item.id, { listenerId: f.a.id }));
      const reaction = await insertLetter(env.DB, letterDraft(item.id, { kind: "reply", listenerId: f.b.id, parentLetterId: parent.id }));
      await env.DB.prepare("UPDATE letters SET created_at = ? WHERE id = ?").bind(at, reaction.id).run();
      return item.id;
    }

    it.each([
      { name: "a legacy listen only", heard: cutoff, saved: undefined },
      { name: "a saved time only", heard: undefined, saved: cutoff },
      { name: "the newer listen", heard: cutoff, saved: earlier },
      { name: "the newer saved time", heard: earlier, saved: cutoff },
      { name: "neither time", heard: undefined, saved: undefined },
    ])("uses $name as the echo cutoff", async ({ heard, saved }) => {
      const f = await buildFixture();
      if (heard) await heardAt(f, heard);
      await insertEpisode(env.DB, {
        listenerId: f.a.id, station: "mine", segments: [], verified: true,
        report: { ...REPORT, echoHeardAt: saved }, createdAt: after,
      });
      await env.DB.prepare("UPDATE letters SET created_at = ? WHERE id = ?").bind(earlier, f.letters.watashimo[0]!).run();
      await reactionItem(f, cutoff);
      const newer = await reactionItem(f, after);
      const { results } = await env.DB.prepare(ECHO_SQL).bind(f.a.id).all<{ item_id: string }>();
      expect(results.map((r) => r.item_id)).toEqual(heard || saved ? [newer] : []);
    });

    it.each([
      { name: "another station", station: "world", report: REPORT },
      { name: "a requested episode", station: "mine", report: { ...REPORT, selection: { asked: true as const } } },
    ])("keeps the echo after the same letter is heard on $name", async ({ station, report }) => {
      const f = await buildFixture();
      const letterId = f.letters.i0Letters[0]!.id;
      const normal = await episodeOf(f.a.id, earlier);
      await recordListen(env.DB, { listenerId: f.a.id, episodeId: normal.id, letterId, segmentIndex: 0, heardAt: earlier });
      const next = await insertEpisode(env.DB, {
        listenerId: f.a.id, station, segments: [], verified: true, createdAt: after, report,
      });
      await recordListen(env.DB, { listenerId: f.a.id, episodeId: next.id, letterId, segmentIndex: 0, heardAt: after });
      await env.DB.prepare("UPDATE letters SET created_at = ? WHERE id = ?").bind(earlier, f.letters.watashimo[0]!).run();
      const itemId = await reactionItem(f, cutoff);
      const plan = await selectProgram(env.DB, f.a, { size: 1, seed: "s", dial: 0 });
      expect(plan[0]?.itemId).toBe(itemId);
    });

    it("ignores an other-station listen and an unplayed episode without a normal mine listen", async () => {
      const f = await buildFixture();
      await heardAt(f, earlier, "world");
      await episodeOf(f.a.id, cutoff);
      const itemId = await reactionItem(f, after);
      const plan = await selectProgram(env.DB, f.a, { size: 1, seed: "s", dial: 0 });
      expect(plan.map((s) => s.itemId)).not.toContain(itemId);
    });

    const addOwnLetterWithReaction = async (f: Fixture, heard: string) => {
      const x = await insertItem(env.DB, itemDraft({ title: "echo" }));
      const mine = await insertLetter(env.DB, letterDraft(x.id, { listenerId: f.a.id, body: "A on echo" }));
      await heardAt(f, heard);
      return { x, mine };
    };

    it("is not consumed by a letter heard on another station", async () => {
      const f = await buildFixture();
      const { x, mine } = await addOwnLetterWithReaction(f, new Date(Date.now() - 60_000).toISOString());
      await insertLetter(env.DB, letterDraft(x.id, { kind: "watashimo", listenerId: f.b.id, parentLetterId: mine.id }));
      await heardAt(f, new Date(Date.now() + 60_000).toISOString(), "world");
      for (const seed of ["s", "t", "u", "v", "w", "x", "y", "z"]) {
        const p = await selectProgram(env.DB, { ...f.a, dial: 0.3 }, { seed });
        expect([x.id, f.items[0]]).toContain(p[0]?.itemId);
      }
    });

    it("puts the item that got a reaction since the last letter heard first, as near", async () => {
      const f = await buildFixture();
      const { x, mine } = await addOwnLetterWithReaction(f, new Date(Date.now() - 60_000).toISOString());
      await insertLetter(env.DB, letterDraft(x.id, { kind: "watashimo", listenerId: f.b.id, parentLetterId: mine.id }));
      // The fixture's own watashimo on item 0 is also newer than what was heard, so either may lead.
      const leaders = new Set<string>();
      for (const seed of ["s", "t", "u", "v", "w", "x", "y", "z"]) {
        const p = await selectProgram(env.DB, { ...f.a, dial: 0.3 }, { seed });
        expect(p[0]?.slot).toBe("near");
        leaders.add(p[0]?.itemId as string);
        expect([x.id, f.items[0]]).toContain(p[0]?.itemId);
        expect(p).toHaveLength(6);
        expect(bySlot(p, "near")).toBe(3);
        expect(new Set(p.map((s) => s.itemId)).size).toBe(6);
      }
      expect(leaders).toEqual(new Set([x.id, f.items[0]]));
    });

    it("does not overflow size or break dial=1 when an echo exists", async () => {
      const f = await buildFixture();
      const { x, mine } = await addOwnLetterWithReaction(f, new Date(Date.now() - 60_000).toISOString());
      await insertLetter(env.DB, letterDraft(x.id, { kind: "watashimo", listenerId: f.b.id, parentLetterId: mine.id }));
      const high = await selectProgram(env.DB, { ...f.a, dial: 1 }, { size: 6, seed: "s" });
      expect(high).toHaveLength(6);
      expect(bySlot(high, "far")).toBe(6);
      const mid = await selectProgram(env.DB, { ...f.a, dial: 0.3 }, { size: 6, seed: "s" });
      expect(mid).toHaveLength(6);
      expect(mid[0]?.slot).toBe("near");
      expect(bySlot(mid, "near")).toBe(3);
    });

    it.each(["rejected", "withdrawn"] as const)("ignores a reaction whose parent letter is %s", async (status) => {
      const f = await buildFixture();
      const { x, mine } = await addOwnLetterWithReaction(f, new Date(Date.now() - 60_000).toISOString());
      await insertLetter(env.DB, letterDraft(x.id, { kind: "watashimo", listenerId: f.b.id, parentLetterId: mine.id }));
      await setLetterStatus(env.DB, mine.id, status);
      // The fixture's own watashimo on item 0 is newer too, so only item 0 may lead.
      for (const seed of ["s", "t", "u", "v", "w", "x", "y", "z"]) {
        const p = await selectProgram(env.DB, { ...f.a, dial: 0.3 }, { seed });
        expect(p[0]?.itemId).not.toBe(x.id);
      }
    });

    it.each(["rejected", "withdrawn"] as const)("never picks a 一言 whose parent letter is %s", async (status) => {
      const f = await buildFixture();
      const only = await insertItem(env.DB, itemDraft({ title: "only-a-reply", externalIds: { itunes: "only" } }));
      const parent = await insertLetter(env.DB, letterDraft(only.id, { listenerId: f.b.id, body: "parent" }));
      const reply = await insertLetter(env.DB, letterDraft(only.id, { kind: "reply", listenerId: f.c.id, parentLetterId: parent.id, body: "reply" }));
      await setLetterStatus(env.DB, parent.id, status);
      for (const seed of ["s", "t", "u", "v", "w", "x", "y", "z", "p", "q"]) {
        for (const dial of [0, 0.5, 1]) {
          const p = await selectProgram(env.DB, { ...f.a, dial }, { size: 6, seed });
          expect(p.flatMap((s) => s.letterIds)).not.toContain(reply.id);
        }
      }
    });

    it("ignores a reaction older than the last letter heard on the listener's own station", async () => {
      const f = await buildFixture();
      const x = await insertItem(env.DB, itemDraft({ title: "echo" }));
      const mine = await insertLetter(env.DB, letterDraft(x.id, { listenerId: f.a.id, body: "A on echo" }));
      await insertLetter(env.DB, letterDraft(x.id, { kind: "watashimo", listenerId: f.b.id, parentLetterId: mine.id }));
      await heardAt(f, new Date(Date.now() + 60_000).toISOString());
      const p = await selectProgram(env.DB, { ...f.a, dial: 0.3 }, { seed: "s" });
      expect(p.some((s) => s.itemId === x.id)).toBe(false);
    });

    it("draws none before the listener has heard anything on their own station", async () => {
      const f = await buildFixture();
      const x = await insertItem(env.DB, itemDraft({ title: "echo" }));
      const mine = await insertLetter(env.DB, letterDraft(x.id, { listenerId: f.a.id, body: "A on echo" }));
      await insertLetter(env.DB, letterDraft(x.id, { kind: "watashimo", listenerId: f.b.id, parentLetterId: mine.id }));
      await episodeOf(f.a.id, new Date(Date.now() - 60_000).toISOString());
      for (const seed of ["s", "t", "u"]) expect((await selectProgram(env.DB, f.a, { size: 1, seed, dial: 0 })).map((s) => s.itemId)).not.toContain(x.id);
    });

    it("is not used up by an episode fetched ahead and dropped: only what was heard counts", async () => {
      const f = await buildFixture();
      const { x, mine } = await addOwnLetterWithReaction(f, new Date(Date.now() - 60_000).toISOString());
      await insertLetter(env.DB, letterDraft(x.id, { kind: "watashimo", listenerId: f.b.id, parentLetterId: mine.id }));
      // The echo was fetched ahead, then dropped (the knob turned): nobody heard it, and another episode came after.
      await episodeOf(f.a.id, new Date(Date.now() + 30_000).toISOString(), [x.id]);
      await episodeOf(f.a.id, new Date(Date.now() + 40_000).toISOString(), [f.items[5]!]);
      await env.DB.prepare("UPDATE letters SET created_at = '2020-01-01T00:00:00Z' WHERE id = ?").bind(f.letters.watashimo[0]!).run();
      for (const seed of ["s", "t", "u"]) expect((await selectProgram(env.DB, f.a, { size: 1, seed, dial: 0 }))[0]?.itemId).toBe(x.id);
    });

    it("is not repeated by the episode fetched ahead of the one carrying it", async () => {
      const f = await buildFixture();
      const { x, mine } = await addOwnLetterWithReaction(f, new Date(Date.now() - 60_000).toISOString());
      await insertLetter(env.DB, letterDraft(x.id, { kind: "watashimo", listenerId: f.b.id, parentLetterId: mine.id }));
      await env.DB.prepare("UPDATE letters SET created_at = '2020-01-01T00:00:00Z' WHERE id = ?").bind(f.letters.watashimo[0]!).run();
      await episodeOf(f.a.id, new Date(Date.now() + 30_000).toISOString(), [x.id]);
      for (const seed of ["s", "t", "u"]) expect((await selectProgram(env.DB, f.a, { size: 1, seed, dial: 0 })).map((s) => s.itemId)).not.toContain(x.id);
    });
  });
});

describe("selectProgram stations", () => {
  beforeEach(() => resetDb(env.DB));

  it("world: a brand-new listener gets far items only, with others' letters", async () => {
    await buildFixture();
    const fresh = await createListener(env.DB);
    const p = await selectProgram(env.DB, fresh, { station: { kind: "world" }, size: 3, seed: "w" });
    expect(p).toHaveLength(3);
    expect(p.every((s) => s.slot === "far" && s.letterIds.length > 0)).toBe(true);
    expect(new Set(p.map((s) => s.itemId)).size).toBe(3);
  });

  it("world: no echo and no own works for a listener with history", async () => {
    const f = await buildFixture();
    const p = await selectProgram(env.DB, f.a, { station: { kind: "world" }, size: 10, seed: "w" });
    const own = new Set(f.items.slice(0, 4));
    expect(p.length).toBeGreaterThan(0);
    expect(p.every((s) => s.slot === "far" && !own.has(s.itemId))).toBe(true);
  });

  it("a public radio reads the owner's own letters and the letters they answered, one per segment", async () => {
    const owner = await createListener(env.DB);
    const guest = await createListener(env.DB);
    const other = await createListener(env.DB);
    const items: string[] = [];
    for (let n = 0; n < 8; n++) items.push((await insertItem(env.DB, itemDraft({ title: `w-${n}` }))).id);
    const put = (n: number, over: Parameters<typeof letterDraft>[1]) => insertLetter(env.DB, letterDraft(items[n]!, over));
    const own = await put(0, { listenerId: owner.id, body: "owner on 0" });
    const ownToo = await put(1, { listenerId: owner.id, body: "owner on 1" });
    const answered = await put(2, { listenerId: other.id, body: "other on 2" });
    await put(2, { kind: "reply", listenerId: owner.id, parentLetterId: answered.id, body: "owner's 一言" });
    const voice = await put(3, { kind: "found", sourceAuthor: "zed", sourceUrl: "https://example.com/zed", body: "zed on 3" });
    await put(3, { kind: "reply", listenerId: owner.id, parentLetterId: voice.id, body: "owner's 一言 on a voice" });
    // Not in the pool: a 私も, a 一言 taken down, a 一言 on a letter taken down, a withdrawn own letter, a favourite.
    const meToo = await put(4, { listenerId: other.id, body: "other on 4" });
    await put(4, { kind: "watashimo", listenerId: owner.id, parentLetterId: meToo.id, body: "me too" });
    const hiddenReply = await put(5, { listenerId: other.id, body: "other on 5" });
    const r5 = await put(5, { kind: "reply", listenerId: owner.id, parentLetterId: hiddenReply.id, body: "withdrawn 一言" });
    await setLetterStatus(env.DB, r5.id, "withdrawn");
    const gone = await put(6, { listenerId: other.id, body: "other on 6" });
    await put(6, { kind: "reply", listenerId: owner.id, parentLetterId: gone.id, body: "一言 on a rejected letter" });
    await setLetterStatus(env.DB, gone.id, "rejected");
    const withdrawn = await put(7, { listenerId: owner.id, body: "owner withdrew this" });
    await setLetterStatus(env.DB, withdrawn.id, "withdrawn");
    await upsertHistory(env.DB, [{ listenerId: owner.id, itemId: items[4]!, source: "manual", occurredAt: null, rank: 1 }]);
    await put(4, { listenerId: other.id, body: "other on a favourite" });

    const station = { kind: "public" as const, ownerId: owner.id };
    const expected = new Set([own.id, ownToo.id, answered.id, voice.id]);
    for (const who of [guest, owner]) {
      const p = await selectProgram(env.DB, who, { station, size: 10, seed: "p" });
      expect(p.every((s) => s.slot === "near" && s.letterIds.length === 1)).toBe(true);
      expect(new Set(p.flatMap((s) => s.letterIds))).toEqual(expected);
      expect(new Set(p.map((s) => s.itemId)).size).toBe(p.length);
      // The owner's 一言 goes with the letter it answers; their own letters carry none.
      expect(p.find((s) => s.letterIds[0] === answered.id)?.ownerReplyIds).toHaveLength(1);
      expect(p.find((s) => s.letterIds[0] === own.id)?.ownerReplyIds).toBeUndefined();
    }
  });

  it("a public radio plays the oldest letter the visitor has not heard first", async () => {
    const owner = await createListener(env.DB);
    const guest = await createListener(env.DB);
    const ids: string[] = [];
    for (let n = 0; n < 3; n++) {
      const it = await insertItem(env.DB, itemDraft({ title: `w-${n}` }));
      const l = await insertLetter(env.DB, letterDraft(it.id, { listenerId: owner.id, body: `owner ${n}` }));
      await env.DB.prepare("UPDATE letters SET created_at = ? WHERE id = ?").bind(`2026-01-0${n + 1}T00:00:00Z`, l.id).run();
      ids.push(l.id);
    }
    const station = { kind: "public" as const, ownerId: owner.id };
    expect((await selectProgram(env.DB, guest, { station, size: 1, seed: "s" }))[0]?.letterIds).toEqual([ids[0]]);
    const ep = await episodeOf(guest.id, new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(), [], "world");
    await recordListen(env.DB, { listenerId: guest.id, episodeId: ep.id, letterId: ids[0]!, segmentIndex: 0, heardAt: new Date(Date.now() - 60_000).toISOString() });
    expect((await selectProgram(env.DB, guest, { station, size: 1, seed: "s" }))[0]?.letterIds).toEqual([ids[1]]);
  });

  it("a public radio with nothing to play is empty", async () => {
    const owner = await createListener(env.DB);
    const guest = await createListener(env.DB);
    const it = await insertItem(env.DB, itemDraft({ title: "fav" }));
    await upsertHistory(env.DB, [{ listenerId: owner.id, itemId: it.id, source: "manual", occurredAt: null, rank: 1 }]);
    await insertLetter(env.DB, letterDraft(it.id, { listenerId: guest.id, body: "someone else on the owner's favourite" }));
    expect(await selectProgram(env.DB, guest, { station: { kind: "public", ownerId: owner.id }, size: 1, seed: "s" })).toEqual([]);
  });
});

describe("selectProgram with one seat", () => {
  beforeEach(() => resetDb(env.DB));
  const seeds = ["s", "t", "u", "v", "w"];

  it("lets the dial pick the pool: low near, middle neighbor, high far", async () => {
    const f = await buildFixture();
    for (const seed of seeds) {
      expect((await selectProgram(env.DB, f.a, { size: 1, seed, dial: 0 })).map((s) => s.slot)).toEqual(["near"]);
      expect((await selectProgram(env.DB, f.a, { size: 1, seed, dial: 0.5 })).map((s) => s.slot)).toEqual(["neighbor"]);
      expect((await selectProgram(env.DB, f.a, { size: 1, seed, dial: 1 })).map((s) => s.slot)).toEqual(["far"]);
    }
  });

  it("takes the dial from the request over the stored one", async () => {
    const f = await buildFixture();
    const p = await selectProgram(env.DB, { ...f.a, dial: 1 }, { size: 1, seed: "s", dial: 0 });
    expect(p.map((s) => s.slot)).toEqual(["near"]);
  });

  it("falls back far, then near, then neighbor when the dial's pool is empty", async () => {
    const f = await buildFixture();
    // C's own items are i5..i11; only C and the found voice "zed" wrote there, so C has no neighbor.
    const p = await selectProgram(env.DB, f.c, { size: 1, seed: "s", dial: 0.5 });
    expect(p.map((s) => s.slot)).toEqual(["far"]);
  });

  /** An own work of A's that got a 私も after the last letter A heard: the echo. */
  async function withEcho(f: Fixture) {
    const x = await insertItem(env.DB, itemDraft({ title: "echo" }));
    const mine = await insertLetter(env.DB, letterDraft(x.id, { listenerId: f.a.id, body: "A on echo" }));
    await heardAt(f, new Date(Date.now() - 60_000).toISOString());
    await insertLetter(env.DB, letterDraft(x.id, { kind: "watashimo", listenerId: f.b.id, parentLetterId: mine.id }));
    return x;
  }

  it("gives the seat to the echo when the dial is short of the far end", async () => {
    const f = await buildFixture();
    const x = await withEcho(f);
    for (const seed of seeds) {
      const p = await selectProgram(env.DB, f.a, { size: 1, seed, dial: 0.5 });
      expect(p).toHaveLength(1);
      expect(p[0]?.slot).toBe("near");
      expect([x.id, f.items[0]]).toContain(p[0]?.itemId);
    }
  });

  it("draws no echo with the dial at the far end", async () => {
    const f = await buildFixture();
    await withEcho(f);
    for (const seed of seeds) expect((await selectProgram(env.DB, f.a, { size: 1, seed, dial: 1 })).map((s) => s.slot)).toEqual(["far"]);
  });

  it("draws no echo when a letter the listener asked for takes the seat, even with room for more", async () => {
    const f = await buildFixture();
    const x = await withEcho(f);
    const asked = await insertLetter(env.DB, letterDraft(f.items[9]!, { listenerId: f.c.id, body: "C again on 9" }));
    for (const seed of seeds) {
      const p = await selectProgram(env.DB, f.a, { size: 3, seed, dial: 0, letterId: asked.id });
      expect(p[0]?.itemId).toBe(f.items[9]);
      expect(p.map((s) => s.itemId)).not.toContain(x.id);
    }
  });

  it("seats a letter the listener asked for, read first, with the slot its item has", async () => {
    const f = await buildFixture();
    const asked = await insertLetter(env.DB, letterDraft(f.items[9]!, { listenerId: f.b.id, body: "B on 9" }));
    const p = await selectProgram(env.DB, f.a, { size: 1, seed: "s", dial: 0, letterId: asked.id });
    expect(p).toHaveLength(1);
    // B also wrote on A's i0, so i9 is in A's neighbor pool now.
    expect(p[0]).toMatchObject({ itemId: f.items[9], slot: "neighbor" });
    expect(p[0]!.letterIds[0]).toBe(asked.id);
  });

  it("seats a sourced found voice too", async () => {
    const f = await buildFixture();
    const voice = await insertLetter(env.DB, letterDraft(f.items[1]!, { kind: "found", sourceAuthor: "hana", sourceUrl: "https://example.com/hana", body: "hana on 1" }));
    const p = await selectProgram(env.DB, f.a, { size: 1, seed: "s", dial: 1, letterId: voice.id });
    expect(p[0]).toMatchObject({ itemId: f.items[1], slot: "near" });
    expect(p[0]!.letterIds[0]).toBe(voice.id);
  });

  it("seats an own public letter when asked: a card or link names it, whoever wrote it", async () => {
    const f = await buildFixture();
    const own = f.letters.own[0]!;
    const p = await selectProgram(env.DB, f.a, { size: 1, seed: "s", dial: 1, letterId: own });
    expect(p[0]!.letterIds[0]).toBe(own);
  });

  it("seats a letter heard yesterday when asked", async () => {
    const f = await buildFixture();
    const asked = await insertLetter(env.DB, letterDraft(f.items[9]!, { listenerId: f.b.id, body: "B on 9, heard" }));
    const ep = await episodeOf(f.a.id, new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(), [f.items[9]!]);
    await recordListen(env.DB, { listenerId: f.a.id, episodeId: ep.id, letterId: asked.id, segmentIndex: 0, heardAt: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString() });
    const p = await selectProgram(env.DB, f.a, { size: 1, seed: "s", dial: 0, letterId: asked.id });
    expect(p[0]!.letterIds[0]).toBe(asked.id);
  });

  it("ignores an asked letter that is withdrawn or not public, a reaction, unknown, or a found voice without a source", async () => {
    const f = await buildFixture();
    const hidden = await insertLetter(env.DB, letterDraft(f.items[9]!, { listenerId: f.b.id, body: "hidden" }));
    await setLetterStatus(env.DB, hidden.id, "rejected");
    const withdrawn = await insertLetter(env.DB, letterDraft(f.items[9]!, { listenerId: f.a.id, body: "taken back" }));
    await setLetterStatus(env.DB, withdrawn.id, "withdrawn");
    const bare = await insertLetter(env.DB, letterDraft(f.items[10]!, { kind: "found", sourceAuthor: null, sourceUrl: null, body: "no source" }));
    const parent = await insertLetter(env.DB, letterDraft(f.items[9]!, { listenerId: f.b.id, body: "B again on 9" }));
    const reply = await insertLetter(env.DB, letterDraft(f.items[9]!, { listenerId: f.c.id, kind: "reply", parentLetterId: parent.id, body: "一言" }));
    for (const id of [hidden.id, withdrawn.id, f.letters.watashimo[0]!, reply.id, bare.id, "no-such-letter"]) {
      const p = await selectProgram(env.DB, f.a, { size: 1, seed: "s", dial: 0, letterId: id });
      expect(p).toHaveLength(1);
      expect(p[0]?.slot).toBe("near");
      expect(p[0]!.letterIds).not.toContain(id);
    }
  });
});

describe("selectProgram by distance", () => {
  beforeEach(() => resetDb(env.DB));
  const seeds = ["s", "t", "u", "v", "w"];
  const DAY = 24 * 60 * 60 * 1000;

  /** A's taste is i3 (A wrote on it, nobody else did); i1 lies close to it, i9 far; no other work has a vector. */
  async function withVectors() {
    const f = await buildFixture();
    await insertLetter(env.DB, letterDraft(f.items[3]!, { listenerId: f.a.id, body: "A on 3" }));
    await setItemVec(env.DB, f.items[3]!, angled(0));
    await setItemVec(env.DB, f.items[1]!, angled(0.1));
    await setItemVec(env.DB, f.items[9]!, angled(1.5));
    // The fixture's 私も on A's i0 is older than anything heard here: no echo takes the seat.
    await env.DB.prepare("UPDATE letters SET created_at = '2020-01-01T00:00:00Z' WHERE id = ?").bind(f.letters.watashimo[0]!).run();
    return f;
  }

  it("dial 0 picks the close work as near, dial 1 the far one as far", async () => {
    const f = await withVectors();
    for (const seed of seeds) {
      expect(await selectProgram(env.DB, f.a, { size: 1, seed, dial: 0 })).toMatchObject([{ itemId: f.items[1], slot: "near" }]);
      expect(await selectProgram(env.DB, f.a, { size: 1, seed, dial: 1 })).toMatchObject([{ itemId: f.items[9], slot: "far" }]);
    }
  });

  it("labels the slot by the listener's own pools: a far-pool work is never near, an own near work is never far", async () => {
    const f = await withVectors();
    // Swap the vectors: i9 (far pool) now lies close to the taste, i1 (A's own near pool) far from it.
    await setItemVec(env.DB, f.items[9]!, angled(0.05));
    await setItemVec(env.DB, f.items[1]!, angled(1.5));
    for (const seed of seeds) {
      expect(await selectProgram(env.DB, f.a, { size: 1, seed, dial: 0 })).toMatchObject([{ itemId: f.items[9], slot: "neighbor" }]);
      expect(await selectProgram(env.DB, f.a, { size: 1, seed, dial: 1 })).toMatchObject([{ itemId: f.items[1], slot: "near" }]);
    }
  });

  it("skips a letter heard yesterday; the work waits once every letter of it was heard, unless it is the only one", async () => {
    const f = await withVectors();
    const ep = await episodeOf(f.a.id, new Date(Date.now() - 2 * DAY).toISOString());
    const onI1 = await insertLetter(env.DB, letterDraft(f.items[1]!, { listenerId: f.c.id, body: "C on 1" }));
    const heard = (letterId: string) => recordListen(env.DB, { listenerId: f.a.id, episodeId: ep.id, letterId, segmentIndex: 0, heardAt: new Date(Date.now() - DAY).toISOString() });
    await heard(onI1.id);
    // i1 still has letters A has not heard: the close work comes, with one of those.
    for (const seed of seeds) {
      const [seg] = await selectProgram(env.DB, f.a, { size: 1, seed, dial: 0 });
      expect(seg?.itemId).toBe(f.items[1]);
      expect(seg?.letterIds).toHaveLength(1);
      expect(seg?.letterIds).not.toContain(onI1.id);
    }
    const rest = await env.DB.prepare("SELECT id FROM letters WHERE item_id = ? AND id != ? AND kind IN ('letter', 'found')").bind(f.items[1]!, onI1.id).all<{ id: string }>();
    for (const r of rest.results) await heard(r.id);
    for (const seed of seeds) expect((await selectProgram(env.DB, f.a, { size: 1, seed, dial: 0 }))[0]?.itemId).toBe(f.items[9]);
    // i9's only letter is taken down: i1 is the one work with a vector left, so it airs again.
    await env.DB.prepare("UPDATE letters SET status = 'rejected' WHERE item_id = ?").bind(f.items[9]!).run();
    for (const seed of seeds) expect((await selectProgram(env.DB, f.a, { size: 1, seed, dial: 1 }))[0]?.itemId).toBe(f.items[1]);
  });

  it("hears a work again after 7 days", async () => {
    const f = await withVectors();
    const ep = await episodeOf(f.a.id, new Date(Date.now() - 9 * DAY).toISOString());
    const onI1 = await insertLetter(env.DB, letterDraft(f.items[1]!, { listenerId: f.c.id, body: "C on 1" }));
    await recordListen(env.DB, { listenerId: f.a.id, episodeId: ep.id, letterId: onI1.id, segmentIndex: 0, heardAt: new Date(Date.now() - 8 * DAY).toISOString() });
    expect((await selectProgram(env.DB, f.a, { size: 1, seed: "s", dial: 0 }))[0]?.itemId).toBe(f.items[1]);
  });

  it("skips the works of the last episodes on this station, and lifts the 7-day rule before that one", async () => {
    const f = await withVectors();
    await episodeOf(f.a.id, new Date(Date.now() - 60_000).toISOString(), [f.items[1]!]);
    for (const seed of seeds) expect((await selectProgram(env.DB, f.a, { size: 1, seed, dial: 0 }))[0]?.itemId).toBe(f.items[9]);
    // An episode of another station does not count.
    await resetDb(env.DB);
    const g = await withVectors();
    await episodeOf(g.a.id, new Date(Date.now() - 60_000).toISOString(), [g.items[1]!], "world");
    expect((await selectProgram(env.DB, g.a, { size: 1, seed: "s", dial: 0 }))[0]?.itemId).toBe(g.items[1]);
    // i1 heard yesterday, i9 aired lately: the 7-day rule goes first, so i1 comes back even at dial 1.
    const ep = await episodeOf(g.a.id, new Date(Date.now() - 2 * DAY).toISOString(), [], "world");
    const onI1 = await insertLetter(env.DB, letterDraft(g.items[1]!, { listenerId: g.c.id, body: "C on 1" }));
    await recordListen(env.DB, { listenerId: g.a.id, episodeId: ep.id, letterId: onI1.id, segmentIndex: 0, heardAt: new Date(Date.now() - DAY).toISOString() });
    await episodeOf(g.a.id, new Date(Date.now() - 30_000).toISOString(), [g.items[9]!]);
    for (const seed of seeds) expect((await selectProgram(env.DB, g.a, { size: 1, seed, dial: 1 }))[0]?.itemId).toBe(g.items[1]);
  });

  it("chooses by pools as before when the listener has no taste or no candidate has a vector", async () => {
    const f = await buildFixture();
    // A taste (A's own letter on i3) but no candidate with a vector.
    await insertLetter(env.DB, letterDraft(f.items[3]!, { listenerId: f.a.id, body: "A on 3" }));
    await setItemVec(env.DB, f.items[3]!, angled(0));
    for (const seed of seeds) expect((await selectProgram(env.DB, f.a, { size: 1, seed, dial: 0.5 })).map((s) => s.slot)).toEqual(["neighbor"]);
    // Candidates with vectors but no taste: a new listener has written nothing and heard nothing.
    await setItemVec(env.DB, f.items[9]!, angled(1.5));
    await setItemVec(env.DB, f.items[1]!, angled(0.1));
    const fresh = await createListener(env.DB);
    for (const seed of seeds) expect((await selectProgram(env.DB, fresh, { size: 1, seed, dial: 1 })).map((s) => s.slot)).toEqual(["far"]);
  });

  it("keeps the echo and the asked letter ahead of the distance", async () => {
    const f = await withVectors();
    const x = await insertItem(env.DB, itemDraft({ title: "echo" }));
    const mine = await insertLetter(env.DB, letterDraft(x.id, { listenerId: f.a.id, body: "A on echo" }));
    await heardAt(f, new Date(Date.now() - 60_000).toISOString());
    await insertLetter(env.DB, letterDraft(x.id, { kind: "watashimo", listenerId: f.b.id, parentLetterId: mine.id }));
    expect((await selectProgram(env.DB, f.a, { size: 1, seed: "s", dial: 0.5 }))[0]?.itemId).toBe(x.id);
    const asked = await insertLetter(env.DB, letterDraft(f.items[10]!, { listenerId: f.c.id, body: "C again on 10" }));
    expect((await selectProgram(env.DB, f.a, { size: 1, seed: "s", dial: 0, letterId: asked.id }))[0]?.itemId).toBe(f.items[10]);
  });

  it("world and public stations ignore the distance", async () => {
    const f = await withVectors();
    const world = await selectProgram(env.DB, f.a, { size: 6, seed: "s", station: { kind: "world" } });
    expect(world.every((s) => s.slot === "far")).toBe(true);
  });
});

describe("selectProgram never airs the same work twice in a row", () => {
  beforeEach(() => resetDb(env.DB));
  const seeds = ["s", "t", "u", "v", "w", "x", "y", "z"];
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

  /** Three works by others, each with a letter, on everyone's far shelf. */
  async function threeFar() {
    const writer = await createListener(env.DB);
    const items: string[] = [];
    for (let n = 0; n < 3; n++) {
      const id = (await insertItem(env.DB, itemDraft({ title: `w-${n}` }))).id;
      await insertLetter(env.DB, letterDraft(id, { listenerId: writer.id, body: `on ${n}` }));
      items.push(id);
    }
    return items;
  }

  it("world: skips the works of the last episodes there; lifted, it still never repeats the latest one", async () => {
    const [x, y, z] = await threeFar();
    const me = await createListener(env.DB);
    await episodeOf(me.id, ago(120_000), [y!], "world");
    await episodeOf(me.id, ago(60_000), [x!], "world");
    for (const seed of seeds) expect((await selectProgram(env.DB, me, { station: { kind: "world" }, size: 1, seed }))[0]?.itemId).toBe(z);
    // Every work aired lately: the window lifts, but the work on air now does not come straight back.
    await episodeOf(me.id, ago(90_000), [z!], "world");
    for (const seed of seeds) expect((await selectProgram(env.DB, me, { station: { kind: "world" }, size: 1, seed }))[0]?.itemId).not.toBe(x);
    // Another station's episodes do not count here.
    const other = await createListener(env.DB);
    await episodeOf(other.id, ago(30_000), [x!, y!], "mine");
    const seen = new Set<string>();
    for (const seed of seeds) seen.add((await selectProgram(env.DB, other, { station: { kind: "world" }, size: 1, seed }))[0]!.itemId);
    expect(seen.size).toBeGreaterThan(1);
  });

  it("world: the latest work airs again only when it is the only one", async () => {
    const writer = await createListener(env.DB);
    const only = (await insertItem(env.DB, itemDraft({ title: "only" }))).id;
    await insertLetter(env.DB, letterDraft(only, { listenerId: writer.id, body: "the one" }));
    const me = await createListener(env.DB);
    await episodeOf(me.id, ago(60_000), [only], "world");
    expect((await selectProgram(env.DB, me, { station: { kind: "world" }, size: 1, seed: "s" }))[0]?.itemId).toBe(only);
  });

  it("public: the same rule", async () => {
    const owner = await createListener(env.DB);
    const guest = await createListener(env.DB);
    const items: string[] = [];
    for (let n = 0; n < 3; n++) items.push((await insertItem(env.DB, itemDraft({ title: `w-${n}` }))).id);
    for (const n of [0, 1, 2]) await insertLetter(env.DB, letterDraft(items[n]!, { listenerId: owner.id, body: `owner on ${n}` }));
    const station = { kind: "public" as const, ownerId: owner.id };
    const column = `public:${owner.id}`;
    await episodeOf(guest.id, ago(120_000), [items[1]!], column);
    await episodeOf(guest.id, ago(60_000), [items[0]!], column);
    for (const seed of seeds) expect((await selectProgram(env.DB, guest, { station, size: 1, seed }))[0]?.itemId).toBe(items[2]);
    await episodeOf(guest.id, ago(90_000), [items[2]!], column);
    for (const seed of seeds) {
      const p = await selectProgram(env.DB, guest, { station, size: 1, seed });
      expect(p).toHaveLength(1);
      expect(p[0]?.itemId).not.toBe(items[0]);
    }
  });

  it("mine without distances: only the works of the last three segments wait; older ones come back", async () => {
    const f = await buildFixture();
    // i5..i8 aired four segments and more ago; i9, i10, i11 are the last three segments.
    await episodeOf(f.a.id, ago(90_000), f.items.slice(5, 9));
    for (const n of [9, 10, 11]) await episodeOf(f.a.id, ago(60_000 - n * 1000), [f.items[n]!]);
    const seen = new Set<string>();
    for (const seed of seeds) seen.add((await selectProgram(env.DB, f.a, { size: 1, seed, dial: 1 }))[0]!.itemId);
    for (const id of seen) expect(f.items.slice(5, 9)).toContain(id);
  });

  it("one letter per segment: a work with several letters never airs twice in a row, and its letters take turns", async () => {
    const writer = await createListener(env.DB);
    const many = (await insertItem(env.DB, itemDraft({ title: "many" }))).id;
    const letters: string[] = [];
    for (let n = 0; n < 3; n++) letters.push((await insertLetter(env.DB, letterDraft(many, { listenerId: writer.id, body: `many ${n}` }))).id);
    const one = (await insertItem(env.DB, itemDraft({ title: "one" }))).id;
    await insertLetter(env.DB, letterDraft(one, { listenerId: writer.id, body: "one" }));
    for (const station of [undefined, { kind: "world" as const }]) {
      const me = await createListener(env.DB);
      const aired: { itemId: string; letterId: string }[] = [];
      for (let n = 0; n < 6; n++) {
        const [seg] = await selectProgram(env.DB, me, { size: 1, seed: `s${n}`, dial: 0.5, ...(station ? { station } : {}) });
        expect(seg?.letterIds).toHaveLength(1);
        const at = ago(60_000 - n * 1000);
        const ep = await insertEpisode(env.DB, {
          listenerId: me.id,
          segments: [{ itemId: seg!.itemId, slot: seg!.slot, lines: [{ type: "letter", letterId: seg!.letterIds[0]!, text: "x", radioName: "r", place: "p", kind: "letter", sourceUrl: null, sourceAuthor: null }] }],
          verified: true,
          report: REPORT,
          station: station ? "world" : "mine",
          createdAt: at,
        });
        await recordListen(env.DB, { listenerId: me.id, episodeId: ep.id, letterId: seg!.letterIds[0]!, segmentIndex: 0, heardAt: at });
        aired.push({ itemId: seg!.itemId, letterId: seg!.letterIds[0]! });
      }
      for (let n = 1; n < aired.length; n++) expect(aired[n]!.itemId).not.toBe(aired[n - 1]!.itemId);
      // The three letters of "many" each air once before any of them airs again.
      expect(new Set(aired.filter((a) => a.itemId === many).slice(0, 3).map((a) => a.letterId))).toEqual(new Set(letters));
    }
  });

  it("mine by distance: with every candidate aired, the latest is still not picked", async () => {
    const f = await buildFixture();
    await insertLetter(env.DB, letterDraft(f.items[3]!, { listenerId: f.a.id, body: "A on 3" }));
    await setItemVec(env.DB, f.items[3]!, angled(0));
    await setItemVec(env.DB, f.items[1]!, angled(0.1));
    await setItemVec(env.DB, f.items[9]!, angled(1.5));
    await env.DB.prepare("UPDATE letters SET created_at = '2020-01-01T00:00:00Z' WHERE id = ?").bind(f.letters.watashimo[0]!).run();
    await episodeOf(f.a.id, ago(120_000), [f.items[1]!]);
    await episodeOf(f.a.id, ago(60_000), [f.items[9]!]);
    for (const seed of seeds) expect((await selectProgram(env.DB, f.a, { size: 1, seed, dial: 1 }))[0]?.itemId).toBe(f.items[1]);
  });
});

describe("selectProgram at a cold start spreads the places", () => {
  beforeEach(() => resetDb(env.DB));
  const seeds = ["s", "t", "u", "v", "w", "x", "y", "z"];

  /** Four works per country, each with one letter from that country, by someone else. */
  async function shelves(countries: (string | null)[]) {
    const writer = await createListener(env.DB);
    const countryOf = new Map<string, string | null>();
    for (const country of countries) {
      for (let n = 0; n < 4; n++) {
        const id = (await insertItem(env.DB, itemDraft({ title: `${country}-${n}` }))).id;
        const l = await insertLetter(env.DB, letterDraft(id, { listenerId: writer.id, body: `${country} ${n}`, placeCountry: country }));
        countryOf.set(l.id, country);
      }
    }
    return countryOf;
  }

  /** The pick aired as a `mine` episode made at `at`, its first letter read first. */
  const aired = (listenerId: string, at: number, itemId: string, letterIds: string[]) =>
    insertEpisode(env.DB, {
      listenerId,
      segments: [{
        itemId,
        slot: "far",
        lines: letterIds.map((letterId) => ({ type: "letter" as const, letterId, text: "x", radioName: "r", place: "p", kind: "letter" as const, sourceUrl: null, sourceAuthor: null })),
      }],
      verified: true,
      report: REPORT,
      station: "mine",
      createdAt: new Date(Date.now() - 60_000 + at * 1000).toISOString(),
    });

  it("three picks in a row for a fresh listener come from three countries", async () => {
    const countryOf = await shelves(["JP", "US", "FR"]);
    for (const seed of seeds) {
      const me = await createListener(env.DB);
      const heard: (string | null | undefined)[] = [];
      for (let n = 0; n < 3; n++) {
        const p = await selectProgram(env.DB, me, { size: 1, seed: `${seed}${n}`, dial: 0.5 });
        expect(p).toHaveLength(1);
        heard.push(countryOf.get(p[0]!.letterIds[0]!));
        await aired(me.id, n, p[0]!.itemId, p[0]!.letterIds);
      }
      expect(new Set(heard).size).toBe(3);
    }
  });

  it("a pool with one country still answers", async () => {
    await shelves(["JP"]);
    const me = await createListener(env.DB);
    for (let n = 0; n < 3; n++) {
      const p = await selectProgram(env.DB, me, { size: 1, seed: `s${n}`, dial: 0.5 });
      expect(p).toHaveLength(1);
      await aired(me.id, n, p[0]!.itemId, p[0]!.letterIds);
    }
  });

  it("a letter without a country is never left out, and a fresh country's letter is read first", async () => {
    const countryOf = await shelves(["JP", "US", null]);
    const writer = await createListener(env.DB);
    // A work with letters from Japan and France: France leads once Japan aired.
    const both = (await insertItem(env.DB, itemDraft({ title: "both" }))).id;
    for (const country of ["JP", "FR"]) countryOf.set((await insertLetter(env.DB, letterDraft(both, { listenerId: writer.id, body: `both ${country}`, placeCountry: country }))).id, country);
    const jp = [...countryOf].find(([, c]) => c === "JP")![0];
    const us = [...countryOf].find(([, c]) => c === "US")![0];
    for (const seed of seeds) {
      const me = await createListener(env.DB);
      await aired(me.id, 0, "x", [jp]);
      await aired(me.id, 1, "y", [us]);
      const p = await selectProgram(env.DB, me, { size: 1, seed, dial: 0.5 });
      expect(["FR", null]).toContain(countryOf.get(p[0]!.letterIds[0]!));
    }
  });
});
