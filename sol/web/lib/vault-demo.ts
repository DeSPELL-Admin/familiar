import type { JobTiers, MemoRef, SignalsView, SignatureRequest, Tier, VaultSummary, VaultView } from "./api-types.ts";
import { DEMO_STAMP } from "./demo.ts";
import { LST_DEMO, type LstFigures } from "./lst.ts";
import type { PoolId } from "./pools.ts";

/**
 * The two demo vaults the vault screens show until the agent API serves them (sol/agent GET /vaults/:v, /signals,
 * /signatures). Shaped exactly like the API's types and stamped "demo", so every number is drawn with the Demo tag and
 * the screens switch to the API by swapping this module for a fetch. The numbers are the Solana plan's (SPEC).
 */

const AT = DEMO_STAMP.fetchedAt;

function tiers(t: Record<keyof JobTiers, [Tier, Tier, "results" | "owner"]>): JobTiers {
  const one = (job: keyof JobTiers) => {
    const [tier, cap, setBy] = t[job];
    return { job, tier, cap, setBy, changedAt: AT };
  };
  return { lp: one("lp"), rebalance: one("rebalance"), hedge: one("hedge"), lst: one("lst") };
}

/** SOL/USDC just after Council #14 moved the range (SPEC "회의 #14"). */
export const SOL_VAULT: VaultView = {
  id: "sol-usdc",
  name: "SOL/USDC",
  owner: "7xKpQ2mVb8sWcY1dRfT3hJ6nLzA4eGu5kPq9oXiN9fQ2",
  agent: "AgentFeePayer1111111111111111111111111111111",
  program: "FamiLiarVau1tProgram11111111111111111111111",
  pool: "J4oNgtxVZCJHpwnbFGb1AGqPN9CikWovhw9HbTgAQv5Y",
  feeBps: 20,
  price: 142.38,
  reference: {
    price: 142.95,
    at: AT,
    stale: false,
    ageSec: 12,
    label: "CoinGecko ref · 12s ago",
    ...DEMO_STAMP,
  },
  valueUsd: 1021.8,
  depositUsd: 1000,
  feesUsd: 18.42,
  range: { lower: 138.1, upper: 151.2 },
  holdings: { lpSol: 3.52, usdc: 439.38, jitoSol: 0.5333, jitoSolInSol: 0.5706, idleSol: 0 },
  targetSolShare: 0.5,
  tiers: tiers({ lp: [2, 2, "results"], rebalance: [1, 2, "results"], hedge: [1, 2, "results"], lst: [2, 2, "owner"] }),
  hedge: { deltaSol: 3.52, paperShortSol: 0.88, targetRatio: 0.25, on: true },
  goal: { maxBehindHold: -0.03, vsHold: 0.004 },
  paused: false,
  lastMoveAt: "2026-12-08T13:00:41.000Z",
  pendingSignatures: 0,
};

/** JUP/USDC at LP Tier 1 (cap 2) with one signature waiting (SPEC "서명 화면"). Test tokens, no SOL, hedge off. */
export const JUP_VAULT: VaultView = {
  id: "jup-usdc",
  name: "JUP/USDC",
  owner: SOL_VAULT.owner,
  agent: SOL_VAULT.agent,
  program: SOL_VAULT.program,
  pool: "",
  feeBps: 20,
  price: 0.842,
  reference: { price: 0.8445, at: AT, stale: false, ageSec: 9, label: "CoinGecko ref · 9s ago", ...DEMO_STAMP },
  valueUsd: 1240,
  depositUsd: 1200,
  feesUsd: 9.84,
  range: { lower: 0.8, upper: 0.88 },
  holdings: { lpSol: 0, usdc: 0, jitoSol: 0, jitoSolInSol: 0, idleSol: 0 },
  targetSolShare: 0.5,
  tiers: tiers({ lp: [1, 2, "results"], rebalance: [1, 2, "results"], hedge: [0, 1, "owner"], lst: [0, 0, "owner"] }),
  hedge: { deltaSol: 0, paperShortSol: 0, targetRatio: 0, on: false },
  goal: { maxBehindHold: -0.03, vsHold: 0.006 },
  paused: false,
  lastMoveAt: null,
  pendingSignatures: 1,
};

/** The reference chip when CoinGecko hasn't updated for 3 minutes (the stale scene). */
export function staleReference(v: VaultView): VaultView {
  return {
    ...v,
    reference: { ...v.reference, price: 147.8, ageSec: 180, stale: true, label: "CoinGecko stale · 3m" },
  };
}

/** What Lumen saw outside the pool at 13:00 (SPEC: open interest +24% in 1h, funding 3.1× its 7-day average). */
export const SOL_SIGNALS: SignalsView = {
  vault: SOL_VAULT.id,
  at: AT,
  openInterestChange1h: 0.24,
  fundingHourly: 0.00004,
  fundingVs7d: 3.1,
  risk: true,
  wakeOn: "open interest +24% in 1h",
  source: "mainnet-data",
  ...DEMO_STAMP,
};

/** Funding after it flipped against shorts (the funding scene): shorts pay 0.09% a day. */
export const SOL_SIGNALS_FUNDING: SignalsView = {
  ...SOL_SIGNALS,
  openInterestChange1h: -0.06,
  fundingHourly: -0.0000375,
  fundingVs7d: null,
  wakeOn: "funding flipped against shorts",
};

/** Fields the screens show that the API's vault view doesn't carry yet (they come with the data layer). */
export interface VaultExtras {
  /** Uncollected fees by token; null when unknown (shown as "—"). */
  feeAmounts: [number, number] | null;
  /** Pool price volatility from 1m candles (as sol/data judges it), per hour and over the day (fraction). */
  volatility: { hourly: number; day: number } | null;
  /** JitoSOL's market price against the stake pool's own rate (SOL per JitoSOL), for the peg line. */
  peg: { market: number; pool: number } | null;
  lst: LstFigures | null;
  /** Hedge swing cut over 24h against the unhedged LP (fraction, negative = less swing). */
  hedgeSwing: number | null;
}

export const SOL_EXTRAS: VaultExtras = {
  feeAmounts: [0.0612, 9.7],
  volatility: { hourly: 0.0062, day: 0.0048 },
  peg: { market: 1.0698, pool: 1.07 },
  lst: LST_DEMO,
  hedgeSwing: -0.23,
};

/** A vault read from the agent API: these fields aren't in its view yet, so the screens show "—". */
export const NO_EXTRAS: VaultExtras = {
  feeAmounts: null,
  volatility: null,
  peg: null,
  lst: null,
  hedgeSwing: null,
};

export const JUP_EXTRAS: VaultExtras = {
  feeAmounts: [5.62, 5.11],
  volatility: null,
  peg: null,
  lst: null,
  hedgeSwing: null,
};

/** The pending request on the JUP/USDC vault: Council #17 wants 0.8300 – 0.8900, over Tier 1 and narrower. */
export const JUP_REQUEST: SignatureRequest = {
  id: "sig-17-lp",
  vault: JUP_VAULT.id,
  meeting: "jup-usdc-17",
  job: "lp",
  choice: { kind: "move_range", candidate: "volume", lower: 0.83, upper: 0.89, widthChange: true },
  reason: "OverTierLimit",
  detail: "swap over Tier 1 · range narrower than the owner set",
  sizeUsd: 408,
  limitUsd: 124,
  transaction: null,
  status: "pending",
  createdAt: "2026-12-08T14:00:18.000Z",
  signature: null,
};

/** How long an owner approval stays valid (the program rejects it after this). */
export const REQUEST_TTL_SEC = 10 * 60;

/** A Memo log entry the demo cards link to, kept off-chain until the agent writes real memos. */
export function demoMemo(seq: number): MemoRef {
  return { seq, signature: null, explorer: null, hash: "", at: AT };
}

/** The vaults the left column lists on the vault screens, with their pool and the owner's caps. */
export interface DemoVaultEntry {
  summary: VaultSummary;
  poolId: PoolId;
  caps: VaultSummary["tiers"];
}

function entry(v: VaultView, poolId: PoolId): DemoVaultEntry {
  return {
    summary: {
      id: v.id,
      name: v.name,
      valueUsd: v.valueUsd,
      tiers: {
        lp: v.tiers.lp.tier,
        rebalance: v.tiers.rebalance.tier,
        hedge: v.tiers.hedge.tier,
        lst: v.tiers.lst.tier,
      },
      pendingSignatures: v.pendingSignatures,
      lastMeetingAt: AT,
    },
    poolId,
    caps: { lp: v.tiers.lp.cap, rebalance: v.tiers.rebalance.cap, hedge: v.tiers.hedge.cap, lst: v.tiers.lst.cap },
  };
}

export const DEMO_VAULTS: readonly DemoVaultEntry[] = [entry(SOL_VAULT, "sol-usdc"), entry(JUP_VAULT, "jup-usdc")];

export function demoVaultById(id: string): VaultView | null {
  return id === SOL_VAULT.id ? SOL_VAULT : id === JUP_VAULT.id ? JUP_VAULT : null;
}
