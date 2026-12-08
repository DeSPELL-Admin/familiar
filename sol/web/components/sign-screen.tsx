"use client";

import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Job, Tier, VaultView } from "../lib/api-types.ts";
import { DEMO_STAMP } from "../lib/demo.ts";
import { fmt, usd } from "../lib/format.ts";
import { checkMove, lpLimits, shrinkToFit } from "../lib/limits.ts";
import { poolById } from "../lib/pools.ts";
import { sampleHistory } from "../lib/price-history.ts";
import type { PriceRange } from "../lib/range.ts";
import { useFollowBottom } from "../lib/use-follow-bottom.ts";
import { demoMemo, JUP_EXTRAS, JUP_REQUEST, JUP_VAULT, REQUEST_TTL_SEC } from "../lib/vault-demo.ts";
import { shortAddress, usePhantom } from "../lib/wallet.tsx";
import { type ChatItem, Thread, useThread } from "./chat.tsx";
import { agentLine, userLine } from "./council-script.tsx";
import { Icon } from "./icons.tsx";
import { MoveCard, type MoveState } from "./move-card.tsx";
import { PhantomConfirm } from "./setup-cards.tsx";
import { Side } from "./side.tsx";
import { SourceTag, Tool } from "./sources.tsx";
import { ExplorerLink, Links, MemoLink, Wake } from "./vault-cards.tsx";
import { VaultPanel } from "./vault-panel.tsx";
import { VaultTop } from "./vault-top.tsx";

/**
 * The JUP/USDC vault at LP Tier 1: the council wants a bigger, narrower move than the tier allows, Nyx objects, and
 * the request lands on the owner with the vault program's answer if the agent sent it alone (OverTierLimit ·
 * WidthNeedsOwner). Shrink it to fit and it goes through alone; sign it in Phantom; or reject it and the vault holds.
 * Signing is simulated until the vault program is on devnet (DES-961).
 */

const OLD: PriceRange = { lo: JUP_VAULT.range.lower, hi: JUP_VAULT.range.upper };
const choice = JUP_REQUEST.choice;
const PLAN: PriceRange = choice.kind === "move_range" ? { lo: choice.lower, hi: choice.upper } : OLD;
const DP = 4;
const rk = (r: PriceRange) => `${fmt(r.lo, DP)} – ${fmt(r.hi, DP)}`;

const tiersOf = (v: VaultView): Record<Job, Tier> => ({
  lp: v.tiers.lp.tier,
  rebalance: v.tiers.rebalance.tier,
  hedge: v.tiers.hedge.tier,
  lst: v.tiers.lst.tier,
});

export function SignScreen({ speed, expireIn }: { speed: number; expireIn: number | null }) {
  const wallet = usePhantom();
  const pool0 = poolById("jup-usdc");
  const [view, setView] = useState<VaultView>(JUP_VAULT);
  const pool = useMemo(() => ({ ...pool0, price: view.price }), [pool0, view.price]);
  const limits = lpLimits(view.tiers.lp.tier);
  const prices = useMemo(() => sampleHistory(JUP_VAULT.price, JUP_VAULT.id, 30, 0.04), []);
  const plan = useMemo(() => checkMove(JUP_VAULT.price, JUP_VAULT.valueUsd, OLD, PLAN, limits), [limits]);
  const fit = useMemo(() => shrinkToFit(JUP_VAULT.price, JUP_VAULT.valueUsd, OLD, PLAN, limits, DP), [limits]);

  const [range, setRange] = useState<PriceRange>(PLAN);
  const [state, setState] = useState<MoveState>("edit");
  const [left, setLeft] = useState(expireIn ?? REQUEST_TTL_SEC - 18);
  const [asked, setAsked] = useState(false);
  const [paused, setPaused] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [confirming, setConfirming] = useState<{
    title: string;
    rows: [string, string][];
    answer(ok: boolean): void;
  } | null>(null);
  const confirmRef = useRef(confirming);
  confirmRef.current = confirming;
  const busy = useRef(false);
  const { items, typing, say } = useThread(speed);
  useFollowBottom(items.length * 2 + (typing ? 1 : 0));

  const run = useCallback(
    async (list: ChatItem[]) => {
      busy.current = true;
      try {
        return await say(list);
      } finally {
        busy.current = false;
      }
    },
    [say],
  );

  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (async () => {
      if (!(await run(councilLines(plan, fit, limits.maxShare * JUP_VAULT.valueUsd)))) return;
      setAsked(true);
      await run([{ kind: "agent", agent: "kit", card: "request" }]);
    })();
  }, [run, plan, fit, limits]);

  // The countdown: at zero the request expires and nothing moves (the program rejects a late approval too).
  useEffect(() => {
    if (!asked || state !== "edit") return;
    if (left <= 0) {
      setState("expired");
      setRange(OLD);
      confirmRef.current?.answer(false);
      setConfirming(null);
      void run([
        agentLine("kit", "Time’s up. The request expired, so nothing moved."),
        agentLine(
          "nyx",
          "It can’t be used later either. The vault program rejects an owner approval after its deadline.",
        ),
        agentLine(
          "lumen",
          "I’ll look again at 15:00. If the volume is still up there, we’ll ask again with fresh numbers.",
        ),
      ]);
      return;
    }
    const t = setTimeout(() => setLeft((n) => n - 1), 1000);
    return () => clearTimeout(t);
  }, [asked, state, left, run]);

  const decide = async (how: "signed" | "alone" | "rejected") => {
    if (state !== "edit") return;
    const c = checkMove(view.price, view.valueUsd, OLD, range, limits);
    if (how === "signed") {
      if (wallet.status !== "connected") {
        wallet.connect();
        await run([agentLine("kit", "Connect Phantom first, then sign it again.")]);
        return;
      }
      const ok = await new Promise<boolean>((resolve) =>
        setConfirming({
          title: "Approve: move range",
          rows: [
            ["From", rk(OLD)],
            ["To", rk(range)],
            ["Swap", `${usd(c.size, 0)}${c.withinTier ? "" : ` · over Tier ${view.tiers.lp.tier}`}`],
            ["Program", "familiar_vault → Orca Whirlpool"],
            ["Simulation", "success · 41,212 CU"],
          ],
          answer: resolve,
        }),
      );
      if (!ok) {
        await run([agentLine("kit", "Rejected in Phantom. The request is still open until it expires.")]);
        return;
      }
    }
    setState(how);
    if (how === "rejected") {
      setRange(OLD);
      await run([agentLine("kit", "OK, we hold. I’ll bring it back next council if the volume stays up there.")]);
      return;
    }
    setView((v) => ({ ...v, range: { lower: range.lo, upper: range.hi }, pendingSignatures: 0 }));
    await run(
      how === "signed"
        ? [
            agentLine("kit", `Signed. Moved to ${rk(range)}. The position NFT stays with the vault.`, {
              mood: "happy",
            }),
            agentLine("nyx", "Logged in the Memo log as your call, not ours."),
          ]
        : [
            agentLine(
              "kit",
              `Moved to ${rk(range)}. Inside Tier ${view.tiers.lp.tier} and same width, so no signature.`,
            ),
            agentLine("nyx", "That I can live with.", { mood: "calm" }),
          ],
    );
  };

  const askQuick = (q: string, lines: ChatItem[]) => {
    if (busy.current) return;
    void run([userLine(q), ...lines]);
  };

  const request = (
    <MoveCard
      pool={pool}
      prices={prices}
      valueUsd={view.valueUsd}
      old={OLD}
      range={range}
      limits={limits}
      tierName={`Tier ${view.tiers.lp.tier}`}
      title="Move range"
      state={state}
      rejectLabel="Reject"
      secondsLeft={state === "edit" ? left : null}
      stamp={DEMO_STAMP}
      onChange={setRange}
      onSign={() => void decide("signed")}
      onAlone={() => void decide("alone")}
      onReject={() => void decide("rejected")}
      onFit={() => setRange(shrinkToFit(view.price, view.valueUsd, OLD, range, limits, DP))}
      done={
        <Links>
          {(state === "signed" || state === "alone") && <ExplorerLink url={null} />}
          <MemoLink memo={demoMemo(318)} />
        </Links>
      }
    />
  );

  const renderCard = (key: string): ReactNode =>
    key === "request" ? (
      request
    ) : key === "token" ? (
      <div className="mini safe-mini">
        <Tool name="coingecko.token_info" />
        <b>JUP</b>
        <span>
          mint authority <b style={{ color: "var(--mint)" }}>none</b>
        </span>
        <span>
          freeze authority <b style={{ color: "var(--mint)" }}>none</b>
        </span>
        <span>
          GT score <b>87</b>
        </span>
        <SourceTag source="mainnet-data" stamp={DEMO_STAMP} />
        <span className="pill mint r">
          <Icon.check />
          Passed
        </span>
      </div>
    ) : null;

  return (
    <div className="app">
      <Side active="jup-usdc" demo />
      <main className="main">
        <VaultTop view={view} pool={pool} onOpenPanel={() => setPanelOpen(true)} />
        <Thread items={items} typing={typing} renderCard={renderCard} />
        <div className="composer vc">
          <div className="qr">
            <button
              type="button"
              onClick={() =>
                askQuick("Hear Nyx out", [
                  agentLine(
                    "nyx",
                    `The move needs a ${usd(plan.size, 0)} swap and Tier ${view.tiers.lp.tier} stops at ${usd(plan.sizeMax, 0)}. And a narrower range earns more only while price stays inside it; it falls out sooner.`,
                  ),
                ])
              }
            >
              Hear Nyx out
            </button>
            <button
              type="button"
              onClick={() =>
                askQuick("What changes if we shrink it?", [
                  agentLine(
                    "lumen",
                    `Same width as now, moved up to ${rk(fit)}: the swap drops to ${usd(checkMove(view.price, view.valueUsd, OLD, fit, limits).size, 0)}, inside Tier ${view.tiers.lp.tier}. It catches less of the volume up there, but it goes through without you.`,
                  ),
                ])
              }
            >
              What changes if we shrink it?
            </button>
            <button
              type="button"
              onClick={() =>
                askQuick("Why narrower?", [
                  agentLine(
                    "lumen",
                    "Most of today’s volume printed between 0.83 and 0.89. Narrower puts the same money where the trades are, so it earns more fees per dollar while price stays there.",
                  ),
                ])
              }
            >
              Why narrower?
            </button>
            <button
              type="button"
              onClick={() =>
                askQuick("Don’t ask me about moves like this", [
                  agentLine(
                    "nyx",
                    `We can’t stop asking on our own: the vault program rejects a narrower range or a swap over Tier ${view.tiers.lp.tier} without your signature. If you raise LP to Tier ${view.tiers.lp.cap}, swaps up to ${usd(view.valueUsd * lpLimits(view.tiers.lp.cap).maxShare, 0)} go through alone; width stays your call.`,
                  ),
                ])
              }
            >
              Don’t ask me about moves like this
            </button>
          </div>
          <form onSubmit={(e) => e.preventDefault()}>
            <input aria-label="Talk to the council" placeholder="Talk to the council" disabled />
            <button type="submit" className="send" aria-label="Send" disabled>
              <Icon.up />
            </button>
          </form>
        </div>
      </main>
      <VaultPanel
        view={view}
        pool={pool}
        extras={JUP_EXTRAS}
        signals={null}
        tiers={tiersOf(view)}
        paused={paused}
        open={panelOpen}
        onClose={() => setPanelOpen(false)}
        onChangeTier={() => {
          setPanelOpen(false);
          askQuick("Change tier", [
            agentLine("nyx", "Answer the request first; tiers change from the SOL/USDC screen’s sheet in this demo."),
          ]);
        }}
        onPause={() => {
          setPaused((p) => !p);
          void run([agentLine("nyx", paused ? "Resumed." : "Council paused. Nothing moves alone until you resume.")]);
        }}
        onFunds={() =>
          askQuick("Add or remove", [
            agentLine(
              "kit",
              "Deposits and withdrawals go through the vault program, which isn’t on devnet yet. They open here once it is.",
            ),
          ])
        }
      />
      {confirming && (
        <PhantomConfirm
          step={{ title: confirming.title, rows: confirming.rows }}
          address={wallet.address ? shortAddress(wallet.address) : "not connected"}
          simulated
          onAnswer={(ok) => {
            confirming.answer(ok);
            setConfirming(null);
          }}
        />
      )}
    </div>
  );
}

/** Council #17 on JUP/USDC (SPEC): Lumen wants it narrower and higher, Kit agrees, Nyx objects, it goes to the owner. */
function councilLines(plan: ReturnType<typeof checkMove>, fit: PriceRange, tierUsd: number): ChatItem[] {
  return [
    {
      kind: "divider",
      text: "Council #17 · 14:00",
      extra: [
        <Wake key="w" kind="price" text="Woke on: JUP open interest +31% in 4h" />,
        <span key="p" className="pill coral">
          Split
        </span>,
      ],
    },
    agentLine("nyx", "Token check first, as every council.", { card: "token" }),
    agentLine(
      "lumen",
      <>
        JUP is <b>{fmt(JUP_VAULT.reference.price ?? JUP_VAULT.price, 4)}</b>
        <Tool name="coingecko.simple_price" />, our devnet pool is{" "}
        {JUP_VAULT.reference.price === null
          ? "—"
          : `${(Math.abs(JUP_VAULT.price / JUP_VAULT.reference.price - 1) * 100).toFixed(1)}%`}{" "}
        off it
        <Tool name="reference_price" />. Open interest across perp venues is up 31% in 4 hours
        <Tool name="coingecko.derivatives" />, and mainnet Orca JUP/USDC traded 2.4× its 7-day volume today
        <Tool name="coingecko.pool_ohlcv" />.
      </>,
      { mood: "think" },
    ),
    agentLine(
      "lumen",
      <>
        Most of that volume printed between 0.83 and 0.89. Replaying the last 30 days of mainnet trades through{" "}
        <b>{rk(PLAN)}</b> earns about 1.8× the fees of our range
        <Tool name="backtest_range" />. I’d narrow to it.
      </>,
    ),
    agentLine(
      "kit",
      <>
        Score holds up: it beats staying put by $2.40 over the next day of pool time, over the $1.24 bar
        <Tool name="move_economics" />. I want it.
      </>,
      { to: "lumen", mood: "think" },
    ),
    agentLine(
      "nyx",
      <>
        No. Getting into that range takes a <b>{usd(plan.size, 0)}</b> swap
        <Tool name="check_limits" />. Tier {JUP_VAULT.tiers.lp.tier} stops at {usd(tierUsd, 0)}. And it’s narrower than
        the owner set, which the program only lets the owner do
        <Tool name="simulate_move" />.
      </>,
      {
        to: "kit",
        mood: "alert",
        tag: (
          <span className="pill coral" style={{ height: 20, fontSize: 11, marginLeft: 4 }}>
            Objects
          </span>
        ),
      },
    ),
    agentLine("kit", "If the volume stays up there, our range earns half of what it could.", {
      to: "nyx",
      mood: "think",
    }),
    agentLine("nyx", "Then ask the owner. Or keep the width and make it smaller.", { to: "kit" }),
    agentLine(
      "lumen",
      <>
        Same width, shrunk to fit Tier {JUP_VAULT.tiers.lp.tier}: <b>{rk(fit)}</b>
        <Tool name="check_limits" />. Catches some of it.
      </>,
    ),
    agentLine(
      "kit",
      "We don’t agree, so it’s your call. Drag it yourself, sign the full move in Phantom, or reject and we hold.",
    ),
  ];
}
