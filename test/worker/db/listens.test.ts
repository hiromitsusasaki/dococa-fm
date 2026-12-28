import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { getEpisode, insertEpisode } from "../../../src/worker/db/episodes";
import { insertItem } from "../../../src/worker/db/items";
import { insertLetter, setLetterStatus } from "../../../src/worker/db/letters";
import { listHeardLetters, recordListen } from "../../../src/worker/db/listens";
import { createListener } from "../../../src/worker/db/listeners";
import { resetDb } from "../../helpers/db";
import { itemDraft, letterDraft } from "./helpers";

const report = { verbatim: true, sources: true, topical: true, pii: true, details: [] };
const episodeOf = (listenerId: string) => insertEpisode(env.DB, { listenerId, segments: [], verified: true, report });
const askedReport = { ...report, selection: { asked: true as const } };
const oldTime = "2026-11-01T00:00:00.000Z";
const newTime = "2026-11-02T00:00:00.000Z";

async function setupListen() {
  const me = await createListener(env.DB);
  const item = await insertItem(env.DB, itemDraft());
  const letter = await insertLetter(env.DB, letterDraft(item.id));
  return { listenerId: me.id, letterId: letter.id };
}

beforeEach(() => resetDb(env.DB));

describe("recordListen", () => {
  it.each(["a requested episode", "another station", "the same episode"] as const)("preserves a regular listen when replaced by a listen on %s", async (destination) => {
    const listen = await setupListen();
    const old = await episodeOf(listen.listenerId);
    const next = destination === "the same episode" ? old : await insertEpisode(env.DB, {
      listenerId: listen.listenerId,
      segments: [],
      verified: true,
      station: destination === "another station" ? "s:other" : "mine",
      report: destination === "a requested episode" ? askedReport : report,
    });

    await recordListen(env.DB, { ...listen, episodeId: old.id, segmentIndex: 0, heardAt: oldTime });
    expect((await getEpisode(env.DB, old.id))?.report).toEqual(report);
    await recordListen(env.DB, { ...listen, episodeId: next.id, segmentIndex: 2, heardAt: newTime });

    expect((await getEpisode(env.DB, old.id))?.report).toEqual({ ...report, echoHeardAt: oldTime });
    expect(await listHeardLetters(env.DB, listen.listenerId)).toMatchObject([
      { episodeId: next.id, segmentIndex: 2, heardAt: newTime },
    ]);
  });

  it("advances the saved time on replay and keeps it through an older retry", async () => {
    const listen = await setupListen();
    const episode = await episodeOf(listen.listenerId);
    const replay = { ...listen, episodeId: episode.id, segmentIndex: 0 };
    await recordListen(env.DB, { ...replay, heardAt: oldTime });
    await recordListen(env.DB, { ...replay, heardAt: newTime });
    await recordListen(env.DB, { ...replay, heardAt: oldTime });
    expect((await getEpisode(env.DB, episode.id))?.report).toEqual({ ...report, echoHeardAt: newTime });
    await recordListen(env.DB, { ...replay, heardAt: oldTime });
    expect((await getEpisode(env.DB, episode.id))?.report).toEqual({ ...report, echoHeardAt: newTime });
  });

  it.each(["requested", "another station", "another listener"] as const)("skips saving the old time for %s", async (source) => {
    const listen = await setupListen();
    const old = await insertEpisode(env.DB, {
      listenerId: source === "another listener" ? (await createListener(env.DB)).id : listen.listenerId,
      segments: [],
      verified: true,
      station: source === "another station" ? "s:other" : "mine",
      report: source === "requested" ? askedReport : report,
    });
    const next = await episodeOf(listen.listenerId);
    await recordListen(env.DB, { ...listen, episodeId: old.id, segmentIndex: 0, heardAt: oldTime });
    await recordListen(env.DB, { ...listen, episodeId: next.id, segmentIndex: 1, heardAt: newTime });
    expect((await getEpisode(env.DB, old.id))?.report).toEqual(old.report);
  });

  it("leaves the old history and report intact when the replacement violates a foreign key", async () => {
    const listen = await setupListen();
    const old = await episodeOf(listen.listenerId);
    await recordListen(env.DB, { ...listen, episodeId: old.id, segmentIndex: 0, heardAt: oldTime });
    const before = await listHeardLetters(env.DB, listen.listenerId);

    await expect(recordListen(env.DB, { ...listen, episodeId: "missing", segmentIndex: 2, heardAt: newTime }))
      .rejects.toThrow(/FOREIGN KEY constraint failed/);

    expect(await listHeardLetters(env.DB, listen.listenerId)).toEqual(before);
    expect((await getEpisode(env.DB, old.id))?.report).toEqual(old.report);
  });

  it("keeps one row per listener and letter, updating the episode, segment and time", async () => {
    const me = await createListener(env.DB);
    const a = await insertItem(env.DB, itemDraft());
    const la = await insertLetter(env.DB, letterDraft(a.id));
    const e1 = await episodeOf(me.id);
    const e2 = await episodeOf(me.id);
    await recordListen(env.DB, { listenerId: me.id, episodeId: e1.id, letterId: la.id, segmentIndex: 0, heardAt: "2026-11-01T00:00:00.000Z" });
    await recordListen(env.DB, { listenerId: me.id, episodeId: e2.id, letterId: la.id, segmentIndex: 2, heardAt: "2026-11-02T00:00:00.000Z" });
    const rows = await listHeardLetters(env.DB, me.id);
    expect(rows.map((r) => [r.letter.id, r.episodeId, r.segmentIndex, r.heardAt])).toEqual([[la.id, e2.id, 2, "2026-11-02T00:00:00.000Z"]]);
  });

  it("stamps the time itself when none is given", async () => {
    const me = await createListener(env.DB);
    const a = await insertItem(env.DB, itemDraft());
    const la = await insertLetter(env.DB, letterDraft(a.id));
    const e = await episodeOf(me.id);
    await recordListen(env.DB, { listenerId: me.id, episodeId: e.id, letterId: la.id, segmentIndex: 0 });
    expect((await listHeardLetters(env.DB, me.id))[0]!.heardAt).toMatch(/^\d{4}-\d\d-\d\dT/);
  });
});

describe("listHeardLetters", () => {
  it("lists newest first with the item, only this listener's rows", async () => {
    const me = await createListener(env.DB);
    const other = await createListener(env.DB);
    const a = await insertItem(env.DB, itemDraft({ title: "A" }));
    const b = await insertItem(env.DB, itemDraft({ title: "B", externalIds: { itunes: "2" } }));
    const la = await insertLetter(env.DB, letterDraft(a.id, { body: "a" }));
    const lb = await insertLetter(env.DB, letterDraft(b.id, { body: "b" }));
    const e = await episodeOf(me.id);
    const eo = await episodeOf(other.id);
    await recordListen(env.DB, { listenerId: me.id, episodeId: e.id, letterId: la.id, segmentIndex: 0, heardAt: "2026-11-01T00:00:00.000Z" });
    await recordListen(env.DB, { listenerId: me.id, episodeId: e.id, letterId: lb.id, segmentIndex: 1, heardAt: "2026-11-02T00:00:00.000Z" });
    await recordListen(env.DB, { listenerId: other.id, episodeId: eo.id, letterId: la.id, segmentIndex: 0, heardAt: "2026-11-03T00:00:00.000Z" });
    const rows = await listHeardLetters(env.DB, me.id);
    expect(rows.map((r) => [r.letter.id, r.segmentIndex, r.item.title])).toEqual([
      [lb.id, 1, "B"],
      [la.id, 0, "A"],
    ]);
  });

  it("honours the limit after leaving out letters that are no longer public", async () => {
    const me = await createListener(env.DB);
    const a = await insertItem(env.DB, itemDraft());
    const e = await episodeOf(me.id);
    const ls = [];
    for (let i = 0; i < 3; i++) ls.push(await insertLetter(env.DB, letterDraft(a.id, { body: `l${i}` })));
    const gone = await insertLetter(env.DB, letterDraft(a.id, { body: "gone" }));
    for (const [i, l] of ls.entries()) await recordListen(env.DB, { listenerId: me.id, episodeId: e.id, letterId: l.id, segmentIndex: 0, heardAt: `2026-11-0${i + 1}T00:00:00.000Z` });
    await recordListen(env.DB, { listenerId: me.id, episodeId: e.id, letterId: gone.id, segmentIndex: 0, heardAt: "2026-11-09T00:00:00.000Z" });
    await setLetterStatus(env.DB, gone.id, "rejected");
    const rows = await listHeardLetters(env.DB, me.id, 2);
    expect(rows.map((r) => r.letter.id)).toEqual([ls[2]!.id, ls[1]!.id]);
  });

  it.each(["rejected", "withdrawn"] as const)("leaves out a 一言 whose letter is %s", async (status) => {
    const me = await createListener(env.DB);
    const a = await insertItem(env.DB, itemDraft());
    const parent = await insertLetter(env.DB, letterDraft(a.id, { body: "parent" }));
    const reply = await insertLetter(env.DB, letterDraft(a.id, { kind: "reply", parentLetterId: parent.id, body: "reply" }));
    const e = await episodeOf(me.id);
    await recordListen(env.DB, { listenerId: me.id, episodeId: e.id, letterId: reply.id, segmentIndex: 0 });
    expect((await listHeardLetters(env.DB, me.id)).map((r) => r.letter.id)).toEqual([reply.id]);
    await setLetterStatus(env.DB, parent.id, status);
    expect(await listHeardLetters(env.DB, me.id)).toEqual([]);
  });
});
