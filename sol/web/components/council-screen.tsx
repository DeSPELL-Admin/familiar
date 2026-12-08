"use client";

import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Job, SignalsView, Tier, VaultView } from "../lib/api-types.ts";
import { DEMO_STAMP } from "../lib/demo.ts";
import { fmt } from "../lib/format.ts";
import { checkMove, lpLimits, shrinkToFit } from "../lib/limits.ts";
import { LST_DEMO } from "../lib/lst.ts";
import { poolById } from "../lib/pools.ts";
import { sampleHistory } from "../lib/price-history.ts";
import { amountsPerLiquidity, type PriceRange } from "../lib/range.ts";
import { useFollowBottom } from "../lib/use-follow-bottom.ts";
import {
  demoMemo,
  SOL_EXTRAS,
  SOL_SIGNALS,
  SOL_SIGNALS_FUNDING,
  SOL_VAULT,
  staleReference,
  type VaultExtras,
} from "../lib/vault-demo.ts";
import { shortAddress, usePhantom } from "../lib/wallet.tsx";
import { type ChatItem, Thread, useThread } from "./chat.tsx";
import {
  agentLine,
  council,
  depeg,
  drift,
  fail,
  funding,
  hedgeUpA,
  hedgeUpB,
  lowerLines,
  MOVE_14,
  REPLIES,
  type Reply,
  replyLines,
  SCORE_14,
  SCORE_BAR,
  SCORE_NOW,
  type Scene,
  type ScriptInput,
  safety,
  stale,
  userLine,
} from "./council-script.tsx";
import { Icon, Pips } from "./icons.tsx";
import { MoveCard, type MoveState } from "./move-card.tsx";
import { RangeCard } from "./range-card.tsx";
import { PhantomConfirm } from "./setup-cards.tsx";
import { Side } from "./side.tsx";
import { SourceTag } from "./sources.tsx";
import {
  ExplorerLink,
  FailCard,
  GuardCard,
  HedgeCard,
  LimitRows,
  Links,
  LstCard,
  LstDepegCard,
  MemoLink,
  Mini,
  OutsideCard,
  ScoreCard,
  StaleCard,
  TokenBlockedCard,
  TokenCheckCard,
  TriggerList,
} from "./vault-cards.tsx";
import { jobName, TierSheet, tierLine, VaultPanel } from "./vault-panel.tsx";
import { VaultTop } from "./vault-top.tsx";

/**
 * The SOL/USDC vault: the council's meeting played back (Council #13 and #14), quick questions, the seven exception
 * scenes (?scene=), and the right column. Numbers come from the demo vault shaped like the agent API (lib/vault-demo);
 * signing is simulated until the vault program is on devnet (DES-961).
 */

interface Adjust {
  old: PriceRange;
  range: PriceRange;
  state: MoveState;
}

const tiersOf = (v: VaultView): Record<Job, Tier> => ({
  lp: v.tiers.lp.tier,
  rebalance: v.tiers.rebalance.tier,
  hedge: v.tiers.hedge.tier,
  lst: v.tiers.lst.tier,
});

/** After an owner move: the LP's SOL and USDC at the new range, JitoSOL kept aside. */
function withRange(v: VaultView, r: PriceRange): VaultView {
  const jito = v.holdings.jitoSolInSol * v.price;
  const lp = v.valueUsd - jito;
  const { x, y } = amountsPerLiquidity(v.price, r);
  const l = lp / (x * v.price + y);
  return {
    ...v,
    range: { lower: r.lo, upper: r.hi },
    holdings: { ...v.holdings, lpSol: x * l, usdc: y * l },
  };
}

function sceneView(scene: Scene | null): VaultView {
  if (scene === "stale") return staleReference(SOL_VAULT);
  if (scene === "hedge-up")
    return { ...SOL_VAULT, tiers: { ...SOL_VAULT.tiers, hedge: { ...SOL_VAULT.tiers.hedge, tier: 0 } } };
  if (scene === "funding") return { ...SOL_VAULT, hedge: { ...SOL_VAULT.hedge, paperShortSol: 0.44 } };
  return SOL_VAULT;
}

const SCENE_EXTRAS: Partial<Record<Scene, VaultExtras>> = {
  funding: { ...SOL_EXTRAS, hedgeSwing: -0.12 },
};

export function CouncilScreen({ scene, speed }: { scene: Scene | null; speed: number }) {
  const wallet = usePhantom();
  const pool0 = poolById("sol-usdc");
  const [view, setView] = useState<VaultView>(() => sceneView(scene));
  const pool = useMemo(() => ({ ...pool0, price: view.price }), [pool0, view.price]);
  const signals: SignalsView = scene === "funding" ? SOL_SIGNALS_FUNDING : SOL_SIGNALS;
  const extras = (scene && SCENE_EXTRAS[scene]) || SOL_EXTRAS;
  const lst = extras.lst ?? LST_DEMO;
  const [tiers, setTiers] = useState<Record<Job, Tier>>(() => tiersOf(sceneView(scene)));
  const [paused, setPaused] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [sheet, setSheet] = useState<{ job: Job; pick: Tier } | null>(null);
  const [hedgeTarget, setHedgeTarget] = useState(SOL_VAULT.hedge.targetRatio);
  const [confirming, setConfirming] = useState<{
    title: string;
    rows: [string, string][];
    answer(ok: boolean): void;
  } | null>(null);
  const [adjusts, setAdjusts] = useState<Record<string, Adjust>>({});
  const [staleState, setStaleState] = useState<"ask" | "signed" | "waiting">("ask");
  const nextAdjust = useRef(0);
  const busy = useRef(false);
  const { items, typing, say, reset } = useThread(speed);
  useFollowBottom(items.length * 2 + (typing ? 1 : 0));

  const prices = useMemo(() => sampleHistory(SOL_VAULT.price, SOL_VAULT.id), []);
  const moved = useMemo(
    () => checkMove(SOL_VAULT.price, SOL_VAULT.valueUsd, MOVE_14.from, MOVE_14.to, lpLimits(2)),
    [],
  );

  /** Asks Phantom (simulated window); with no wallet connected, starts connecting and says so instead. */
  const sign = async (title: string, rows: [string, string][]): Promise<"ok" | "rejected" | "no-wallet"> => {
    if (wallet.status !== "connected") {
      wallet.connect();
      await say([agentLine("kit", "Connect Phantom first, then sign it again.")]);
      return "no-wallet";
    }
    const ok = await new Promise<boolean>((resolve) => setConfirming({ title, rows, answer: resolve }));
    return ok ? "ok" : "rejected";
  };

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

  const replay = useRef<() => void>(() => {});
  const input: ScriptInput = {
    view: SOL_VAULT,
    signals: SOL_SIGNALS,
    extras: SOL_EXTRAS,
    lst,
    moved,
    hedgeTier: scene === "hedge-up" ? 0 : SOL_VAULT.tiers.hedge.tier,
    replay: (
      <button type="button" className="replay" onClick={() => replay.current()}>
        <Icon.replay />
        Replay
      </button>
    ),
  };
  const inputRef = useRef(input);
  inputRef.current = input;

  const playScene = useCallback(async () => {
    const s = inputRef.current;
    if (!(await run(council(s)))) return;
    if (scene === "hedge-up") {
      if (!(await run(hedgeUpA()))) return;
      setTiers((t) => ({ ...t, hedge: 1 }));
      await run(hedgeUpB(SOL_VAULT));
    } else if (scene === "safety") {
      if (await run(safety())) setPaused(true);
    } else if (scene === "stale") await run(stale(staleReference(SOL_VAULT)));
    else if (scene === "drift") await run(drift());
    else if (scene === "fail") await run(fail());
    else if (scene === "funding") await run(funding(SOL_SIGNALS_FUNDING));
    else if (scene === "depeg") await run(depeg(SOL_VAULT, { market: 1.0614, pool: 1.07 }));
  }, [run, scene]);

  replay.current = () => {
    reset();
    if (scene === "hedge-up") setTiers((t) => ({ ...t, hedge: 0 }));
    if (scene === "safety") setPaused(false);
    void playScene();
  };

  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void playScene();
  }, [playScene]);

  const ask = async (r: Reply) => {
    if (busy.current) return;
    if (r === "lower") {
      if (tiers.lp <= 1) return;
      const lines = lowerLines({ ...view, tiers: { ...view.tiers, lp: { ...view.tiers.lp, tier: tiers.lp } } });
      setTiers((t) => ({ ...t, lp: 1 }));
      await run(lines);
      return;
    }
    if (r === "adjust") {
      const id = `adj${++nextAdjust.current}`;
      const old = { lo: view.range.lower, hi: view.range.upper };
      setAdjusts((m) => ({ ...m, [id]: { old, range: old, state: "edit" } }));
      await run([
        userLine("Adjust the range"),
        agentLine(
          "kit",
          `Here’s where we are. Move it and I’ll check it against LP Tier ${tiers.lp}. A narrower width always needs your signature.`,
          { card: `adjust:${id}` },
        ),
      ]);
      return;
    }
    await run(replyLines(r, { ...inputRef.current, view }));
  };

  const setAdjust = (id: string, patch: Partial<Adjust>) =>
    setAdjusts((m) => {
      const cur = m[id];
      return cur ? { ...m, [id]: { ...cur, ...patch } } : m;
    });

  const limitsNow = lpLimits(paused ? 0 : tiers.lp);

  const finishAdjust = async (id: string, how: "signed" | "alone" | "cancelled") => {
    const ad = adjusts[id];
    if (!ad || ad.state !== "edit") return;
    const at = `${fmt(ad.range.lo)} – ${fmt(ad.range.hi)}`;
    if (how === "signed") {
      const c = checkMove(view.price, view.valueUsd, ad.old, ad.range, limitsNow);
      const ok = await sign("Move range", [
        ["From", `${fmt(ad.old.lo)} – ${fmt(ad.old.hi)}`],
        ["To", at],
        ["Swap", `$${fmt(c.size, 0)}`],
        ["Program", "familiar_vault · owner_move"],
        ["Simulation", "success · 41,212 CU"],
      ]);
      if (ok === "no-wallet") return;
      if (ok === "rejected") {
        await run([agentLine("kit", "Rejected in Phantom. Nothing moved.")]);
        return;
      }
    }
    if (how === "cancelled") {
      setAdjust(id, { state: "cancelled", range: ad.old });
      await run([agentLine("kit", `Kept ${fmt(ad.old.lo)} – ${fmt(ad.old.hi)}.`)]);
      return;
    }
    setAdjust(id, { state: how });
    setView((v) => withRange(v, ad.range));
    await run(
      how === "signed"
        ? [
            agentLine("kit", `Signed. Moved to ${at}.`, { mood: "happy" }),
            agentLine("nyx", "Logged as your call, not ours. It isn’t scored against our LP tier."),
          ]
        : [
            agentLine("kit", `Moved to ${at}. Inside LP Tier ${tiers.lp}, so no signature.`),
            agentLine("nyx", "Logged as your call. Next council starts from here."),
          ],
    );
  };

  const signStale = async (el: HTMLButtonElement) => {
    el.disabled = true;
    const ok = await sign("Move range", [
      ["From", `${fmt(view.range.lower)} – ${fmt(view.range.upper)}`],
      ["To", "142.70 – 155.80"],
      ["Reference", "Stale · signed by owner"],
      ["Simulation", "success · 38,904 CU"],
    ]);
    el.disabled = false;
    if (ok === "no-wallet") return;
    if (ok === "rejected") return void run([agentLine("kit", "Rejected in Phantom. Nothing moved.")]);
    setStaleState("signed");
    setView((v) => withRange(v, { lo: 142.7, hi: 155.8 }));
    await run([
      agentLine("kit", "Signed. Moved to 142.70 – 155.80.", { mood: "happy" }),
      agentLine("nyx", "Logged as your call, made on a stale reference. Not scored against our LP tier."),
    ]);
  };

  const applyTier = async () => {
    if (!sheet) return;
    const { job, pick } = sheet;
    const from = tiers[job];
    setSheet(null);
    if (pick === from) return;
    const name = jobName(job);
    if (pick < from) {
      setTiers((t) => ({ ...t, [job]: pick }));
      await run([
        agentLine("nyx", `${name} lowered to Tier ${pick}. Instant, no signature.`, {
          card: `tier:${job}:${from}:${pick}:owner`,
        }),
      ]);
      return;
    }
    const cap = view.tiers[job].cap;
    const rows: [string, string][] = [
      ["Job", name],
      ["Alone", tierLine(job, pick, view)],
    ];
    if (pick > cap) rows.push(["Your cap", `Tier ${cap} (going above)`]);
    const ok = await sign(`Raise ${name} to Tier ${pick}`, rows);
    if (ok === "no-wallet") return;
    if (ok === "rejected") {
      await run([agentLine("kit", "Rejected in Phantom. Nothing changed.")]);
      return;
    }
    setTiers((t) => ({ ...t, [job]: pick }));
    await run([
      agentLine(
        "nyx",
        pick > cap
          ? `Signed above your cap. ${name} Tier ${pick} it is. I’ll be watching closer.`
          : `Signed. ${name} Tier ${pick} now.`,
        { mood: "alert" },
      ),
      agentLine("kit", `${tierLine(job, pick, view)}, from the next council.`, {
        card: `tier:${job}:${from}:${pick}:owner`,
      }),
    ]);
  };

  const funds = (what: "add" | "remove" | "collect") => {
    if (busy.current) return;
    setPanelOpen(false);
    const label = what === "add" ? "Add liquidity" : what === "remove" ? "Remove" : "Collect fees";
    void run([
      userLine(label),
      agentLine(
        "kit",
        "Deposits, withdrawals and fee collection go through the vault program, which isn’t on devnet yet. They open here once it is; until then the position is the demo’s.",
      ),
    ]);
  };

  const pause = () => {
    if (busy.current) return;
    const next = !paused;
    setPaused(next);
    void run([
      agentLine(
        "nyx",
        next
          ? "Council paused. Nothing moves alone until you resume; you can still sign moves yourself."
          : "Resumed. We pick up from the next council.",
      ),
    ]);
  };

  const hedgeCard = (kind: "hedge" | "hedge-shadow" | "hedge-on" | "hedge-funding") => {
    const d = SOL_VAULT.hedge.deltaSol;
    const t = SOL_VAULT.hedge.targetRatio;
    const memo = demoMemo(kind === "hedge-on" ? 218 : kind === "hedge-funding" ? 221 : 215);
    if (kind === "hedge-funding")
      return (
        <HedgeCard
          title="LP hedge cut"
          time="14:00:08"
          why="④ Funding costs shorts over 0.05% a day"
          delta={[d, d]}
          short={[0.88, 0.44]}
          note="half of target until funding is back under 0.05%"
          fundingHourly={SOL_SIGNALS_FUNDING.fundingHourly}
          price={SOL_VAULT.price}
          swing={extras.hedgeSwing}
          memo={memo}
          stamp={SOL_SIGNALS_FUNDING}
        />
      );
    if (kind === "hedge-on")
      return (
        <HedgeCard
          title="LP hedge on"
          time="14:00:20"
          why="Hedge Tier 0 → 1 · the shadow short becomes the paper short"
          delta={[d, d]}
          short={[0, d * t]}
          note={`target ${Math.round(t * 100)}% of delta · Hedge Tier 1 allows 25%`}
          fundingHourly={SOL_SIGNALS.fundingHourly}
          price={SOL_VAULT.price}
          swing={extras.hedgeSwing}
          memo={memo}
          stamp={SOL_SIGNALS}
        />
      );
    const shadow = kind === "hedge-shadow";
    return (
      <HedgeCard
        title={shadow ? "LP hedge · shadow only" : "LP hedge re-sized"}
        time="13:00:41"
        why="① Right after an LP range move"
        delta={[3.1, d]}
        short={[3.1 * t, d * t]}
        note={
          shadow
            ? "Hedge Tier 0 · scored only, not held"
            : `target ${Math.round(t * 100)}% of delta · Hedge Tier 1 allows 25%`
        }
        fundingHourly={SOL_SIGNALS.fundingHourly}
        price={SOL_VAULT.price}
        swing={extras.hedgeSwing}
        shadow={shadow}
        memo={memo}
        stamp={SOL_SIGNALS}
      />
    );
  };

  const renderCard = (key: string): ReactNode => {
    if (key.startsWith("adjust:")) {
      const id = key.slice(7);
      const ad = adjusts[id];
      if (!ad) return null;
      return (
        <MoveCard
          pool={pool}
          prices={prices}
          valueUsd={view.valueUsd}
          old={ad.old}
          range={ad.range}
          limits={limitsNow}
          tierName={`LP Tier ${tiers.lp}`}
          title="Adjust range"
          state={ad.state}
          stale={view.reference.stale}
          rejectLabel="Cancel"
          stamp={DEMO_STAMP}
          onChange={(r) => setAdjust(id, { range: r })}
          onSign={() => void finishAdjust(id, "signed")}
          onAlone={() => void finishAdjust(id, "alone")}
          onReject={() => void finishAdjust(id, "cancelled")}
          onFit={() =>
            setAdjust(id, {
              range: shrinkToFit(view.price, view.valueUsd, ad.old, ad.range, limitsNow, pool.priceDecimals),
            })
          }
          done={
            ad.state === "cancelled" ? null : (
              <Links>
                <ExplorerLink url={null} />
                <MemoLink memo={demoMemo(219)} />
              </Links>
            )
          }
        />
      );
    }
    if (key.startsWith("tier:")) {
      const [, job, from, to, by] = key.split(":") as [string, Job, string, string, string];
      const cap = view.tiers[job]?.cap ?? 3;
      return (
        <Mini>
          <Pips n={Number(from)} cap={cap} />
          <span>→</span>
          <Pips n={Number(to)} cap={cap} />
          <b className="num" style={{ color: "var(--text)" }}>
            {jobName(job)} · Tier {from} → {to}
          </b>
          {job === "hedge" && <SourceTag source="paper" />}
          <span className={`pill ${by === "owner" ? "lilac" : "grey"}`}>
            {by === "owner" ? "Set by you" : "By results"}
          </span>
          <span className="r">
            <MemoLink memo={demoMemo(218)} />
          </span>
        </Mini>
      );
    }
    switch (key) {
      case "held-212":
        return (
          <Mini>
            <span className="pill grey">Held</span>
            <span className="num">Rebalance held · 57 / 43 kept</span>
            <span className="r">
              <MemoLink memo={demoMemo(212)} />
            </span>
          </Mini>
        );
      case "outside":
        return <OutsideCard signals={SOL_SIGNALS} view={SOL_VAULT} extras={SOL_EXTRAS} />;
      case "token-ok":
        return <TokenCheckCard stamp={DEMO_STAMP} />;
      case "token-bad":
        return <TokenBlockedCard memo={demoMemo(216)} />;
      case "guard":
        return (
          <GuardCard pool={SOL_VAULT.price} reference={SOL_VAULT.reference.price} limit={0.02} memo={demoMemo(213)} />
        );
      case "guard-drift":
        return <GuardCard pool={146.1} reference={142.4} limit={0.02} memo={demoMemo(216)} />;
      case "score":
        return <ScoreCard rows={SCORE_14} bar={SCORE_BAR} stamp={DEMO_STAMP} />;
      case "score-now":
        return <ScoreCard rows={SCORE_NOW} bar={SCORE_BAR} stamp={DEMO_STAMP} />;
      case "moved":
        return (
          <RangeCard
            pool={{ ...pool0, price: SOL_VAULT.price }}
            prices={prices}
            range={MOVE_14.to}
            mode="custom"
            locked
            onChange={() => {}}
            onUse={() => {}}
            title="Range moved"
            now={MOVE_14.from}
            badge={
              <>
                <span className="pill mint">
                  <Icon.check />
                  Done alone
                </span>
                <SourceTag source="devnet" stamp={DEMO_STAMP} />
                <span className="num" style={{ fontSize: 12, color: "var(--dim)" }}>
                  13:00:41
                </span>
              </>
            }
            actions={
              <>
                <div className="srcline">
                  <SourceTag source="mainnet-data" stamp={DEMO_STAMP} />
                  Fees and LVR from 30 days of mainnet Orca SOL/USDC price history.
                  <SourceTag source="devnet" stamp={DEMO_STAMP} />
                  Executed on our devnet pool.
                </div>
                <Links>
                  <ExplorerLink url={null} />
                  <MemoLink memo={demoMemo(214)} />
                </Links>
              </>
            }
          >
            <LimitRows check={moved} waitLabel="Next move in" wait="15 min" waitShare={0} />
          </RangeCard>
        );
      case "hedge":
      case "hedge-shadow":
      case "hedge-on":
      case "hedge-funding":
        return hedgeCard(key);
      case "hedge-score":
        return (
          <Mini>
            <SourceTag source="paper" />
            <span className="num">swing −23% · −11% · −18% · +4% · −9%</span>
            <b className="num r" style={{ color: "var(--mint)" }}>
              4 / 5
            </b>
          </Mini>
        );
      case "lst":
        return (
          <LstCard
            figures={lst}
            peg={SOL_EXTRAS.peg}
            staked={[SOL_VAULT.holdings.jitoSolInSol, SOL_VAULT.holdings.jitoSol]}
            price={SOL_VAULT.price}
            tier={SOL_VAULT.tiers.lst.tier}
            tierLimitUsd={SOL_VAULT.valueUsd * 0.1}
            memo={demoMemo(217)}
            depegLimit={0.005}
          />
        );
      case "lst-depeg":
        return (
          <LstDepegCard peg={{ market: 1.0614, pool: 1.07 }} limit={0.005} memo={demoMemo(220)} stamp={DEMO_STAMP} />
        );
      case "stale":
        return (
          <StaleCard
            reference={view.reference.price}
            ageSec={view.reference.ageSec}
            limitSec={120}
            proposed="142.70 – 155.80"
            state={staleState}
            onSign={(el) => void signStale(el)}
            onWait={() => {
              setStaleState("waiting");
              void run([agentLine("kit", "OK. I’ll ask again when the reference updates.")]);
            }}
            memo={demoMemo(219)}
          />
        );
      case "fail":
        return <FailCard range={`${fmt(MOVE_14.to.lo)} – ${fmt(MOVE_14.to.hi)}`} memo={demoMemo(216)} />;
      case "triggers":
        return (
          <div className="card excard">
            <TriggerList />
          </div>
        );
      case "today":
        return (
          <Mini>
            <b style={{ color: "var(--text)" }} className="num">
              +{fmt(view.goal.vsHold * 100, 1)}%
            </b>
            vs. holding
            <span className="num">LP 2 of 3 · Hedge 1 of 1 · Rebalance 1 of 1 · LST 1 of 1</span>
            <span className="r num">$6.10 fees</span>
          </Mini>
        );
      default:
        return null;
    }
  };

  return (
    <div className="app">
      <Side active="sol-usdc" demo />
      <main className="main">
        <VaultTop view={view} pool={pool} onOpenPanel={() => setPanelOpen(true)} recordHref="/vaults/sol-usdc/record" />
        <Thread items={items} typing={typing} renderCard={renderCard} />
        <div className="composer vc">
          <div className="qr">
            {REPLIES.map(([k, label]) => (
              <button key={k} type="button" onClick={() => void ask(k)}>
                {label}
              </button>
            ))}
          </div>
          <form onSubmit={(e) => e.preventDefault()}>
            <input
              aria-label="Talk to the council"
              placeholder="Talk to the council · type @ to ask one agent"
              disabled
              title="Typing to the council opens with the agent API (sol/agent)"
            />
            <button type="submit" className="send" aria-label="Send" disabled>
              <Icon.up />
            </button>
          </form>
        </div>
      </main>
      <VaultPanel
        view={view}
        pool={pool}
        extras={extras}
        signals={signals}
        tiers={tiers}
        paused={paused}
        open={panelOpen}
        onClose={() => setPanelOpen(false)}
        onChangeTier={() => {
          setPanelOpen(false);
          setSheet({ job: "lp", pick: tiers.lp });
        }}
        onPause={pause}
        onFunds={funds}
      />
      {sheet && (
        <TierSheet
          view={view}
          pool={pool}
          tiers={tiers}
          job={sheet.job}
          pick={sheet.pick}
          hedgeTarget={hedgeTarget}
          onJob={(j) => setSheet({ job: j, pick: tiers[j] })}
          onPick={(t) => setSheet((s) => (s ? { ...s, pick: t } : s))}
          onTarget={setHedgeTarget}
          onClose={() => setSheet(null)}
          onApply={() => void applyTier()}
        />
      )}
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
