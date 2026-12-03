import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { clearPoints, depthFor, maxScore } from "../frame/cairn-rules.js";
import cairn, { BADGE_LEVELS, MIN_MS_PER_LINE, badgeLevelFor, implausible, leaderboard, promote } from "../src/features/cairn.js";
import { createRouter } from "../src/router.js";

const A = "aa".repeat(32);

test("clears score by rows at once, gems double their row, depth multiplies", () => {
  assert.equal(clearPoints(1, 0, 0), 10);
  assert.equal(clearPoints(2, 0, 0), 30);
  assert.equal(clearPoints(3, 0, 0), 60);
  assert.equal(clearPoints(3, 1, 0), 80);
  assert.equal(clearPoints(3, 3, 0), 120);
  assert.equal(clearPoints(2, 1, 8), 90);
  assert.equal(clearPoints(0, 0, 0), 0);
  assert.equal(depthFor(7), 1);
  assert.equal(depthFor(8), 2);
});

test("no sequence of clears can beat maxScore", () => {
  // Best case: always three gem rows at once.
  let lines = 0;
  let score = 0;
  while (lines < 60) {
    score += clearPoints(3, 3, lines);
    lines += 3;
    assert.ok(score <= maxScore(lines), `${score} > ${maxScore(lines)} at ${lines}`);
  }
});

test("a believable run passes; impossible ones are refused with a reason", () => {
  assert.equal(implausible({ score: 0, lines: 0 }, 5_000), undefined);
  assert.equal(implausible({ score: 330, lines: 12 }, 60_000), undefined);
  assert.match(implausible({ score: 50, lines: 0 }, 60_000), /cannot come from 0 rows/);
  assert.match(implausible({ score: 10_000, lines: 10 }, 600_000), /cannot come from/);
  assert.match(implausible({ score: 33, lines: 3 }, 60_000), /cannot come from/);
  assert.match(implausible({ score: 100, lines: 10 }, 10 * MIN_MS_PER_LINE - 1), /faster than/);
  assert.match(implausible({ score: 10, lines: 1 }, 5 * 3600_000), /outlasted/);
  assert.match(implausible({ score: "10", lines: 1 }, 60_000), /not a score/);
  assert.match(implausible({ score: -10, lines: 1 }, 60_000), /not a score/);
  assert.match(implausible({ score: 10, lines: 1.5 }, 60_000), /not a score/);
});

test("the leaderboard keeps each player's best, per hub, best first", () => {
  const board = leaderboard(new DatabaseSync(":memory:"));
  assert.equal(board.record("h1", "a", 100, 5, 1), 1);
  assert.equal(board.record("h1", "b", 300, 9, 2), 1);
  assert.equal(board.record("h1", "a", 50, 2, 3), 2);
  assert.equal(board.best("h1", "a"), 100);
  board.record("h2", "c", 999, 30, 4);
  assert.deepEqual(board.top("h1").map((r) => [r.pubkey, r.score]), [["b", 300], ["a", 100]]);
  assert.equal(board.best("h2", "a"), null);
});

test("a run is recorded only if the bot saw it start, and only once", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const sent = [];
  const sessions = new Map();
  const ctx = {
    hubUrl: "h",
    store: { db: new DatabaseSync(":memory:") },
    miniApp: { get: (c) => sessions.get(c), send: (c, to, data) => sent.push({ to, data }), end: (c) => sessions.delete(c) },
  };
  sessions.set("c1", { game: "cairn", state: { runs: new Map() } });
  const router = createRouter([cairn]);
  const msg = (data) => ({ from_pubkey: "p", channel_id: "c1", payload: JSON.stringify(data) });

  router.onMiniAppMessage(msg({ t: "hello" }), ctx);
  assert.deepEqual(sent.at(-1).data, { game: "cairn", t: "hello", best: null });
  router.onMiniAppMessage(msg({ t: "score", score: 60, lines: 3 }), ctx);
  assert.match(sent.at(-1).data.reason, /never saw/);

  router.onMiniAppMessage(msg({ t: "start" }), ctx);
  t.mock.timers.tick(30_000);
  router.onMiniAppMessage(msg({ t: "score", score: 60, lines: 3 }), ctx);
  assert.deepEqual(sent.at(-1).data, { game: "cairn", t: "result", accepted: true, best: 60, rank: 1 });
  router.onMiniAppMessage(msg({ t: "score", score: 600, lines: 30 }), ctx);
  assert.equal(sent.at(-1).data.accepted, false);

  router.onMiniAppMessage(msg({ t: "start" }), ctx);
  t.mock.timers.tick(1_000);
  router.onMiniAppMessage(msg({ t: "score", score: 300, lines: 15 }), ctx);
  assert.match(sent.at(-1).data.reason, /faster than/);
  assert.equal(leaderboard(ctx.store.db).best("h", "p"), 60);
});

function badgeCtx({ capable = true, deletedOnce = false } = {}) {
  const calls = [];
  const settings = new Map();
  let defs = 0;
  let missing = deletedOnce;
  const reply = (status, data) => ({ data, error: status >= 400 ? "no" : undefined, response: { ok: status < 400, status } });
  const client = {
    hasCapability: async () => capable,
    rest: {
      POST: async (path, opts) => {
        calls.push([path, opts]);
        if (path === "/badges/programs") return reply(201, { id: `def${++defs}` });
        if (missing) return (missing = false), reply(404);
        return reply(204);
      },
    },
  };
  const store = {
    get: (_hub, k) => settings.get(k),
    set: (_hub, k, v) => settings.set(k, v),
    delete: (_hub, k) => settings.delete(k),
  };
  if (deletedOnce) settings.set("cairn.badge", "gone");
  return { ctx: { hubUrl: "h", client, store }, calls };
}

const grants = (calls) => calls.filter(([p]) => p.endsWith("/grant")).map(([, o]) => [o.params.path.id, o.body.level]);

test("a run's rows decide the badge level", () => {
  assert.equal(badgeLevelFor(9), 0);
  assert.equal(badgeLevelFor(10), 1);
  assert.equal(badgeLevelFor(149), 2);
  assert.equal(badgeLevelFor(1000), BADGE_LEVELS.length);
});

test("the badge is defined once and each level granted once", async () => {
  const { ctx, calls } = badgeCtx();
  await promote(ctx, A, 5);
  await promote(ctx, A, 12);
  await promote(ctx, A, 30);
  await promote(ctx, A, 60);
  await promote(ctx, A, 11);
  assert.equal(calls.filter(([p]) => p === "/badges/programs").length, 1);
  assert.deepEqual(grants(calls), [["def1", 1], ["def1", 2]]);
});

test("a deleted badge is defined again", async () => {
  const { ctx, calls } = badgeCtx({ deletedOnce: true });
  await promote(ctx, A, 10);
  assert.deepEqual(grants(calls), [["gone", 1], ["def1", 1]]);
});

test("no badge where the hub has no catalogue", async () => {
  const { ctx, calls } = badgeCtx({ capable: false });
  await promote(ctx, A, 200);
  assert.equal(calls.length, 0);
});

test("a player who leaves drops off the board and comes back on rejoin", async () => {
  const db = new DatabaseSync(":memory:");
  const board = leaderboard(db);
  board.record("h1", "a", 100, 5, 1);
  board.record("h1", "b", 300, 9, 2);
  const router = createRouter([cairn]);
  const ctx = { hubUrl: "h1", store: { db } };
  await router.onEvent({ event: "member.banned", target_pubkey: "b" }, ctx);
  assert.deepEqual(board.top("h1").map((r) => r.pubkey), ["a"]);
  assert.equal(board.record("h1", "a", 150, 6, 3), 1);
  await router.onEvent({ event: "member.joined", target_pubkey: "b" }, ctx);
  assert.deepEqual(board.top("h1").map((r) => r.pubkey), ["b", "a"]);
});
