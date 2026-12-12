import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEMO_VAULT } from "./fake.ts";
import { recordHash } from "./memo.ts";
import { setup } from "./test-helpers.ts";
import { shortCause, shortenMeeting, shortenToolText, unreadReason } from "./tool-errors.ts";
import type { MeetingRecord } from "./types.ts";

// CoinGecko's own words for a key out of calls, as sol/data's CoinGeckoError carries them (live, 12-12).
const SPENT =
  "CoinGecko 429 (code 10006): You've reached 10,000 calls limit. You may visit developer dashboard for details, or subscribe to paid subscription for higher rate limit: https://www.coingecko.com/en/api/pricing";
const SPENT_PAUSED = `${SPENT} (not asked again until 2026-12-12T17:51:49.000Z)`;
const SHORT = "CoinGecko didn't answer (monthly limit)";

describe("short tool errors (DES-1073)", () => {
  it("says a CoinGecko error by its status and code, any other one as it is", () => {
    assert.equal(shortCause(SPENT), SHORT);
    assert.equal(shortCause(SPENT_PAUSED), SHORT);
    assert.equal(shortCause("CoinGecko 429: Throttled"), "CoinGecko didn't answer (rate limit)");
    assert.equal(shortCause("CoinGecko 502 (code 1): bad gateway"), "CoinGecko didn't answer (server error)");
    assert.equal(shortCause("CoinGecko 401 (code 10002): API key missing"), "CoinGecko didn't answer (HTTP 401)");
    assert.equal(shortCause("timeout"), "timeout");
    const long = "x".repeat(400);
    assert.equal(shortCause(long).length, 160);
    assert.ok(shortCause(long).endsWith("…"));
  });

  it("names each cause once, with the tools it stopped", () => {
    assert.equal(
      unreadReason([
        { tool: "outside_signals", message: SPENT },
        { tool: "hedge_paper", message: SPENT_PAUSED },
        { tool: "lst_economics", message: SPENT_PAUSED },
      ]),
      `Could not read outside_signals, hedge_paper and lst_economics: ${SHORT}`,
    );
    assert.equal(
      unreadReason([
        { tool: "outside_signals", message: SPENT },
        { tool: "stake_pool", message: "fetch failed" },
        { tool: "hedge_paper", message: SPENT },
      ]),
      `Could not read outside_signals and hedge_paper: ${SHORT}; stake_pool: fetch failed`,
    );
    assert.equal(unreadReason([{ tool: "hedge_paper", message: "timeout" }]), "Could not read hedge_paper: timeout");
  });

  it("shortens a meeting stored with CoinGecko's full words, and leaves other text alone", () => {
    // Meeting #33 on 7VF8 (12-12 15:16 UTC), Nyx's line as stored.
    const stored = `Could not read outside_signals: ${SPENT}; hedge_paper: ${SPENT}; lst_economics: ${SPENT}. Nothing moves until the tools answer.`;
    assert.equal(
      shortenToolText(stored),
      `Could not read outside_signals, hedge_paper and lst_economics: ${SHORT}. Nothing moves until the tools answer.`,
    );
    assert.equal(
      shortenToolText(`Could not read outside_signals: ${SPENT}; hedge_paper: ${SPENT}`),
      `Could not read outside_signals and hedge_paper: ${SHORT}`,
    );
    assert.equal(shortenToolText(`could not read it (${SPENT})`), `could not read it (${SHORT})`);
    const short = `Could not read hedge_paper: ${SHORT}`;
    assert.equal(shortenToolText(short), short);
    assert.equal(shortenToolText("Could not read hedge_paper"), "Could not read hedge_paper");
    assert.equal(shortenToolText("Holding: inside the range."), "Holding: inside the range.");
  });

  it("writes a new meeting's failed tools in the short form", async () => {
    const t = setup();
    const spent = async () => {
      throw new Error(SPENT_PAUSED);
    };
    t.data.outsideSignals = spent;
    t.data.hedgePaper = spent;
    t.data.lstEconomics = spent;
    t.data.reference = spent;
    const m = await t.meet();
    const reason = `Could not read outside_signals, hedge_paper and lst_economics: ${SHORT}`;
    assert.ok(m.turns.some((x) => x.text === `${reason}. Nothing moves until the tools answer.`));
    for (const d of m.decisions) assert.deepEqual(d.outcome, { status: "blocked", reason });
    const check = m.checks.find((c) => c.name === "reference-fresh");
    assert.equal(check?.detail, `could not read it (${SHORT})`);
    assert.ok(!JSON.stringify(m).includes("coingecko.com"), "no CoinGecko link in the record");
  });

  it("shortens a meeting stored before for the page, while the API serves it as stored and hashed", async () => {
    const t = setup();
    t.data.hedgePaper = async () => {
      throw new Error("timeout");
    };
    const fresh = await t.meet();
    // The same meeting as one stored before DES-1073 would read.
    const longReason = `Could not read outside_signals: ${SPENT}; hedge_paper: ${SPENT}`;
    const old: MeetingRecord = {
      ...fresh,
      id: `${DEMO_VAULT}-old`,
      turns: [
        ...fresh.turns,
        {
          agent: "nyx",
          job: null,
          text: `${longReason}. Nothing moves until the tools answer.`,
          template: `${longReason}. Nothing moves until the tools answer.`,
          model: "rules",
        },
      ],
      decisions: fresh.decisions.map((d) => ({ ...d, outcome: { status: "blocked" as const, reason: longReason } })),
      checks: [
        ...fresh.checks,
        { name: "reference-fresh", subject: "CoinGecko SOL/USD", ok: false, detail: `could not read it (${SPENT})` },
      ],
    };
    const memo = {
      seq: 1,
      hash: recordHash({ ...old, memo: undefined }),
      signature: null,
      explorer: null,
      at: old.endedAt,
    };
    t.agent.store.meetings.push({ ...old, memo });
    // GET /vaults/:vault/meetings/:id: the record as stored, so its hash still matches its Memo.
    const served = t.agent.meeting(DEMO_VAULT, old.id);
    assert.ok(served);
    assert.equal(recordHash({ ...served, memo: undefined }), memo.hash);
    assert.ok(JSON.stringify(served).includes("coingecko.com/en/api/pricing"));
    // The page's view of it (sol/web's meeting block).
    const shown = shortenMeeting(served);
    const reason = `Could not read outside_signals and hedge_paper: ${SHORT}`;
    assert.equal(shown?.turns.at(-1)?.text, `${reason}. Nothing moves until the tools answer.`);
    assert.equal(shown?.turns.at(-1)?.template, `${reason}. Nothing moves until the tools answer.`);
    assert.ok(shown?.decisions.every((d) => d.outcome.status === "blocked" && d.outcome.reason === reason));
    assert.equal(shown?.checks.at(-1)?.detail, `could not read it (${SHORT})`);
    // Shortening leaves the stored record as it was.
    assert.equal(recordHash({ ...t.agent.store.meeting(old.id), memo: undefined }), memo.hash);
    // A meeting with nothing to shorten comes back as it is.
    assert.equal(shortenMeeting(fresh), fresh);
  });
});
