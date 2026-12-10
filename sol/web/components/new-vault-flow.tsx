"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useAgent } from "../lib/agent-api.ts";
import type { PoolStats } from "../lib/api-types.ts";
import { type Amounts, depositValue, splitValue, startAmounts } from "../lib/deposit.ts";
import { agentAddress, createDevnetVaultClient, VaultExistsError, VaultTxError } from "../lib/devnet-vault-client.ts";
import { type ExistingVaults, existingVaults, vaultOn } from "../lib/existing-vaults.ts";
import { amount, fmt, pct, usd } from "../lib/format.ts";
import { DEFAULT_GOAL, type Goal, goalLine } from "../lib/goal.ts";
import { goalSaveLine, saveOwnerGoal } from "../lib/goal-save.ts";
import {
  type Ceilings,
  ceilingLine,
  ceilingShort,
  countWord,
  DEFAULT_CEILINGS,
  DEFAULT_SWITCHES,
  type JobSwitches,
  jobsFor,
} from "../lib/jobs.ts";
import { LST_DEMO } from "../lib/lst.ts";
import { setPendingGoal } from "../lib/pending-goal.ts";
import { hasSol, POOLS, type PoolId, poolById, START_VALUE_USD, withPrice, withStats } from "../lib/pools.ts";
import { sampleHistorySource } from "../lib/price-history.ts";
import {
  DEFAULT_RANGE_MODE,
  MAX_HALF_WIDTH,
  MIN_HALF_WIDTH,
  modeOf,
  type PriceRange,
  RANGE_PRESETS,
  type RangeMode,
  rangeAround,
  rangeCentre,
  rangeStats,
  relativeHalfWidth,
} from "../lib/range.ts";
import { parseRangeIntent } from "../lib/range-intent.ts";
import { tokenCheckPassed, tokenCheckRows } from "../lib/token-check.ts";
import { useFollowBottom } from "../lib/use-follow-bottom.ts";
import { readPoolPrice, useVaultProgram } from "../lib/use-vault-program.ts";
import {
  type CreatedVault,
  createSimulatedVaultClient,
  runSteps,
  type SignStep,
  signSteps,
  type VaultClient,
  type VaultDraft,
} from "../lib/vault-client.ts";
import { saveVault } from "../lib/vault-store.ts";
import { ENDPOINT, shortAddress, usePhantom } from "../lib/wallet.tsx";
import {
  balanceNote,
  DEPOSIT_SOL_RESERVE,
  depositBalances,
  SOL_RESERVE,
  shortTokens,
  type WalletRead,
  walletBalances,
} from "../lib/wallet-balances.ts";
import { BrandMark } from "./brand-mark.tsx";
import { type ChatItem, Thread, useThread } from "./chat.tsx";
import { Composer } from "./composer.tsx";
import { RangeCard } from "./range-card.tsx";
import {
  AutonomyCard,
  DepositCard,
  GoalCard,
  LiveCard,
  NewVaultRight,
  PhantomConfirm,
  PoolCard,
  RulesCard,
  rangeLabel,
  SafetyCard,
  SignCard,
  SLIPPAGE_PCT,
} from "./setup-cards.tsx";
import { Side } from "./side.tsx";
import { Tool } from "./sources.tsx";
import { OrcaChip, SolanaChip } from "./tokens.tsx";

/** Steps of the new-vault chat (the right column numbers them the same way). */
const STEP = { pool: 1, range: 2, deposit: 3, safety: 4, goal: 5, auto: 6, sign: 7 } as const;

/** A half-width as the owner wrote it: 0.003 → "0.3%", 0.8 → "80%". */
const pctText = (halfWidth: number) => `${Number((halfWidth * 100).toFixed(2))}%`;

/** `agentKey`: the agent's public key from the server (`SOL_AGENT_ADDRESS`); null keeps signing simulated. */
export function NewVaultFlow({ speed, agentKey = null }: { speed: number; agentKey?: string | null }) {
  const wallet = usePhantom();
  const { items, typing, say } = useThread(speed);

  const [step, setStep] = useState(0);
  const [poolId, setPoolId] = useState<PoolId | null>(null);
  const program = useVaultProgram(wallet, agentKey);
  /** With the program on devnet, the pool's own price from chain; the design's demo price otherwise. */
  const [livePrice, setLivePrice] = useState<number | null>(null);
  const pool = poolId ? withPrice(poolById(poolId), livePrice) : null;
  /** The pool cards' mainnet numbers from the agent (CoinGecko); the demo numbers while it can't be reached. */
  const poolStats = useAgent<PoolStats[]>("/pools");
  const statsData = poolStats.state === "ok" ? poolStats.data : null;
  const cards = useMemo(() => withStats(POOLS, statsData), [statsData]);
  const [prices, setPrices] = useState<number[] | null>(null);
  const [range, setRange] = useState<PriceRange | null>(null);
  const [mode, setMode] = useState<RangeMode>(DEFAULT_RANGE_MODE);
  const [amounts, setAmounts] = useState<Amounts>([0, 0]);
  /** The connected wallet's devnet balances for the chosen pool, keyed by account and pool; null until read. */
  const [walletRead, setWalletRead] = useState<WalletRead | null>(null);
  /** The connected wallet's vaults on the pools (DES-1022), with the account they were read for; null until read. */
  const [found, setFound] = useState<{ owner: string; vaults: ExistingVaults } | null>(null);
  /** Bumped to read the balances again (every 15 s while the deposit or sign card waits on them). */
  const [balanceTick, setBalanceTick] = useState(0);
  /** Set once the owner types an amount, so balances read late don't overwrite it. */
  const amountsEdited = useRef(false);
  const [goal, setGoal] = useState<Goal>(DEFAULT_GOAL);
  /** What the owner went on with: null when they skipped the goal. */
  const [goalSet, setGoalSet] = useState<Goal | null>(null);
  const [ceilings, setCeilings] = useState<Ceilings>(DEFAULT_CEILINGS);
  const [switches, setSwitches] = useState<JobSwitches>(DEFAULT_SWITCHES);
  const [signDone, setSignDone] = useState(0);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<CreatedVault | null>(null);
  /** Saving the picked goal with the agent after the vault is made on devnet (DES-1000); null when there is none to save. */
  const [goalSave, setGoalSave] = useState<"waiting" | "saving" | "saved" | "failed" | null>(null);
  const [confirming, setConfirming] = useState<{ step: SignStep; answer(ok: boolean): void } | null>(null);
  const talking = useRef(false);
  /** The same as `talking`, for the composer: its send button waits while the council is still talking. */
  const [talkingNow, setTalkingNow] = useState(false);
  const talk = (on: boolean) => {
    talking.current = on;
    setTalkingNow(on);
  };
  const started = useRef(false);
  /** The account that signed "Create vault". */
  const signer = useRef<string | null>(null);

  const simulatedClient = useMemo(
    () =>
      createSimulatedVaultClient((s) => new Promise<boolean>((resolve) => setConfirming({ step: s, answer: resolve }))),
    [],
  );
  /** The devnet client for the account that signs; kept across a rejected step so step 2 knows step 1's vault. */
  const devnetClient = useRef<{ owner: string; client: VaultClient } | null>(null);
  const simulated = program.mode !== "devnet";
  const clientFor = (owner: string): VaultClient => {
    const agent = agentAddress(agentKey);
    if (simulated || !agent || !wallet.publicKey || !wallet.sendTransaction) return simulatedClient;
    if (devnetClient.current?.owner !== owner) {
      devnetClient.current = {
        owner,
        client: createDevnetVaultClient({
          connection: wallet.connection,
          endpoint: ENDPOINT,
          owner: wallet.publicKey,
          agent,
          sendTransaction: wallet.sendTransaction,
        }),
      };
    }
    return devnetClient.current.client;
  };

  useFollowBottom(items.length * 2 + (typing ? 1 : 0));

  // The deposit card's balances: the connected wallet's own on devnet when the vault is really created there, read
  // when a pool is chosen and again every 15 s until signing (test tokens the team sends show up); the sample otherwise.
  const owner = simulated ? null : wallet.publicKey;
  const connection = wallet.connection;
  // biome-ignore lint/correctness/useExhaustiveDependencies: balanceTick only asks for a fresh read
  useEffect(() => {
    if (!owner || !poolId) return;
    let live = true;
    const key = `${owner.toBase58()}:${poolId}`;
    walletBalances(connection, owner, poolById(poolId)).then(
      (a) => live && setWalletRead({ key, amounts: a }),
      (error: unknown) => {
        console.warn("Couldn't read the wallet's devnet balances", error);
        // A failed re-read keeps the last balances read for this account and pool; only a first read failing shows.
        if (live) setWalletRead((prev) => (prev?.key === key && !("failed" in prev) ? prev : { key, failed: true }));
      },
    );
    return () => {
      live = false;
    };
  }, [owner, poolId, connection, balanceTick]);
  // The wallet's vaults on these pools, read once per account (DES-1022): one vault per wallet and pool, never closed,
  // so a pool where this wallet's vault holds a position can't start another and its card links to that vault. A read
  // that fails shows nothing, and signing checks again before anything is sent.
  useEffect(() => {
    if (!owner) return;
    let live = true;
    const key = owner.toBase58();
    existingVaults(connection, owner, POOLS).then(
      (vaults) => live && setFound({ owner: key, vaults }),
      (error: unknown) => console.warn("Couldn't read the wallet's vaults", error),
    );
    return () => {
      live = false;
    };
  }, [owner, connection]);
  const vaultsHere: ExistingVaults = owner && found?.owner === owner.toBase58() ? found.vaults : {};
  const waitingOnBalances = owner !== null && !created && (step === STEP.deposit || step === STEP.sign);
  useEffect(() => {
    if (!waitingOnBalances) return;
    const t = setInterval(() => setBalanceTick((n) => n + 1), 15_000);
    return () => clearInterval(t);
  }, [waitingOnBalances]);
  const balances = depositBalances(pool, owner?.toBase58() ?? null, walletRead);
  // Wallet balances that arrive while the deposit card is open set its start again, unless the owner typed one. Runs
  // once per read: the pool object is new on every render once its price is live, so it is read from a ref.
  const latest = useRef({ step, pool, range, owner });
  latest.current = { step, pool, range, owner };
  useEffect(() => {
    const { step: s, pool: p, range: r, owner: o } = latest.current;
    const b = depositBalances(p, o?.toBase58() ?? null, walletRead);
    if (b.source !== "wallet" || s !== STEP.deposit || amountsEdited.current || !p || !r) return;
    setAmounts(startAmounts(splitValue(START_VALUE_USD, p.price, r), b.amounts));
  }, [walletRead]);

  const run = async (list: ChatItem[]) => {
    talk(true);
    try {
      await say(list);
    } finally {
      talk(false);
    }
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: plays the opening lines once on mount
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (async () => {
      await run([
        { kind: "divider", text: "New vault" },
        {
          kind: "agent",
          agent: "kit",
          mood: "happy",
          text: "Hey, I’m Kit. Lumen, Nyx and I will look after one Orca position for you on Solana devnet. Let’s set it up together.",
        },
      ]);
      setStep(STEP.pool);
      await run([
        {
          kind: "agent",
          agent: "lumen",
          text: (
            <>
              I read the mainnet pools through CoinGecko. Fees here are estimated from the main pool’s last day of
              trading, not from our devnet pool
              <Tool name="coingecko.pool_trades" />
              <Tool name="coingecko.pool_ohlcv" />. Which one?
            </>
          ),
          card: "pool",
        },
      ]);
    })();
  }, []);

  const value = pool ? depositValue(amounts, pool.price) : 0;
  const checkRows = pool ? tokenCheckRows(pool, switches.lst) : [];
  const checkPassed = tokenCheckPassed(checkRows);
  const draft: VaultDraft | null =
    pool && range ? { pool, range, amounts, ceilings, switches, slippagePct: SLIPPAGE_PCT } : null;
  const steps = draft ? signSteps(draft) : [];

  /* ── handlers ── */

  const pickPool = async (id: PoolId) => {
    if (step !== STEP.pool || talking.current || vaultsHere[id]?.open) return;
    talk(true);
    const live = program.mode === "devnet" ? await readPoolPrice(wallet, poolById(id)) : null;
    const p = withPrice(poolById(id), live);
    setLivePrice(live);
    setPoolId(id);
    const r = rangeAround(p.price, RANGE_PRESETS.balanced.halfWidth, p.priceDecimals);
    setRange(r);
    setMode("balanced");
    let history: number[];
    try {
      history = await sampleHistorySource.last30Days(p);
    } finally {
      talk(false);
    }
    setPrices(history);
    setStep(STEP.range);
    const s = rangeStats(history, p.price, r, p.priceDecimals);
    await run([
      { kind: "user", text: `${p.token0} / ${p.token1} on Orca` },
      {
        kind: "agent",
        agent: "lumen",
        mood: "think",
        text: (
          <>
            I replayed the last 30 days of mainnet prices through a few ranges
            <Tool name="backtest_range" />. {p.token0} stayed between {fmt(r.lo, p.priceDecimals)} and{" "}
            {fmt(r.hi, p.priceDecimals)} {pct(s.timeInRange)} of the time. Balanced ±5% is where I’d start. Narrower
            earns more fees but loses more to fast traders, and we’d move more often.
          </>
        ),
        card: "range",
      },
    ]);
  };

  const acceptRange = async () => {
    if (!pool || !range || step !== STEP.range || talking.current) return;
    amountsEdited.current = false;
    setAmounts(startAmounts(splitValue(START_VALUE_USD, pool.price, range), balances.amounts));
    setBalanceTick((n) => n + 1); // read again now: the start fits the balances as they are when the card opens
    setStep(STEP.deposit);
    await run([
      { kind: "user", text: rangeLabel(range, pool) },
      {
        kind: "agent",
        agent: "kit",
        text: "How much goes in? Like any Orca position you deposit both tokens. Type either one and I’ll balance the other. These are devnet test tokens, so nothing here has real value.",
        card: "deposit",
      },
    ]);
  };

  /**
   * The owner's own line (DES-1015). Before the vault exists there is no council to ask, so fixed rules answer, as in
   * the Ethereum app: on the range card a line like "a bit narrower" or "±4%" changes the range; anything else gets a
   * pointer to the card. False while the council is still talking or Phantom is open (for the vault, or for the goal
   * being saved), so the line stays in the box.
   */
  const waitingOnPhantom = busy || goalSave === "waiting" || goalSave === "saving";
  const send = (line: string): boolean => {
    if (talking.current || waitingOnPhantom) return false;
    void answer(line);
    return true;
  };

  const answer = async (t: string) => {
    if (step === STEP.range && pool && range && prices) {
      const intent = parseRangeIntent(t, relativeHalfWidth(range, pool.price, mode));
      if (intent.kind === "limit") {
        await run([
          { kind: "user", text: t },
          {
            kind: "agent",
            agent: "lumen",
            text:
              intent.asked !== undefined
                ? intent.edge === "min"
                  ? `±${pctText(intent.asked)} is tighter than a range goes here: ±${MIN_HALF_WIDTH * 100}% is the narrowest. Any tighter and we’d be moving it all day. I’ve left the range as it was.`
                  : `±${pctText(intent.asked)} is wider than a range goes here: ±${MAX_HALF_WIDTH * 100}% is the widest. I’ve left the range as it was.`
                : intent.edge === "min"
                  ? `That’s as narrow as it goes: ±${MIN_HALF_WIDTH * 100}%. Any tighter and we’d be moving it all day.`
                  : `That’s as wide as it goes: ±${MAX_HALF_WIDTH * 100}%.`,
          },
        ]);
        return;
      }
      if (intent.kind !== "none") {
        // "narrower"/"wider" keep where the range sits; a preset or an explicit "±N%" centres on the price.
        const centre = intent.kind === "resize" ? rangeCentre(range, pool.price, mode) : pool.price;
        const r = rangeAround(centre, intent.halfWidth, pool.priceDecimals);
        const m = modeOf(r, pool.price, pool.priceDecimals);
        setRange(r);
        setMode(m);
        const s = rangeStats(prices, pool.price, r, pool.priceDecimals);
        const width = relativeHalfWidth(r, pool.price, m);
        await run([
          { kind: "user", text: t },
          {
            kind: "agent",
            agent: "lumen",
            text: (
              <>
                Done: ±{(width * 100).toFixed(1)}%, {rangeLabel(r, pool)}. Over the last 30 days {pool.token0} stayed in
                that range {pct(s.timeInRange)} of the time, earning about ×{s.feeMultiplier.toFixed(1)} the fees of
                Wide
                <Tool name="backtest_range" />.
              </>
            ),
          },
        ]);
        return;
      }
      await run([
        { kind: "user", text: t },
        {
          kind: "agent",
          agent: "lumen",
          text: "I can change the width for you. Try “a bit narrower”, “wider” or “±4%”.",
        },
      ]);
      return;
    }
    await run([
      { kind: "user", text: t },
      {
        kind: "agent",
        agent: "kit",
        text: created
          ? "Open the vault and the whole council will pick this up there."
          : "Let’s finish setting up first. Pick on the card above and I’ll take it from there.",
      },
    ]);
  };

  const continueDeposit = async () => {
    if (!pool || step !== STEP.deposit || talking.current) return;
    setStep(STEP.safety);
    await run([
      {
        kind: "user",
        text: `${amount(amounts[0], pool.amountDecimals)} ${pool.token0} + ${amount(amounts[1], 2)} ${pool.token1} · ${usd(value)}`,
      },
      {
        kind: "agent",
        agent: "nyx",
        text: "Before anything goes in, I check every token the vault will hold. If someone can still mint or freeze one, I won’t let the vault hold it.",
        card: "safety",
      },
    ]);
  };

  const continueSafety = async () => {
    if (!pool || step !== STEP.safety || !checkPassed || talking.current) return;
    setStep(STEP.goal);
    await run([
      { kind: "user", text: "Looks good" },
      {
        kind: "agent",
        agent: "kit",
        text: "What are you after? This changes how the three of us judge a move, not what we’re allowed to do.",
        card: "goal",
      },
    ]);
  };

  const finishGoal = async (chosen: Goal | null) => {
    if (!pool || step !== STEP.goal || talking.current) return;
    setGoalSet(chosen);
    setStep(STEP.auto);
    await run([
      {
        kind: "user",
        text: chosen ? `Goal: ${goalLine(chosen, pool).replace(" · ", " vs. holding · ")}` : "Skip · no goal",
      },
      {
        kind: "agent",
        agent: "nyx",
        text: (
          <>
            Now the limits. We do {countWord(jobsFor(pool).length)} jobs here, and each one earns its own room. How far
            may each go <b>without asking you</b>?
          </>
        ),
        card: "auto",
      },
    ]);
  };

  const confirmAuto = async () => {
    if (!pool || step !== STEP.auto || talking.current) return;
    setStep(STEP.sign);
    await run([
      { kind: "user", text: ceilingLine(pool, ceilings, switches) },
      {
        kind: "agent",
        agent: "nyx",
        text: "Everyone starts at Tier 0, where you sign every move. A job moves up when 4 of its last 5 calls beat its baseline, and drops at once if one does more than 1% worse.",
        card: "rules",
      },
      {
        kind: "agent",
        agent: "lumen",
        replyTo: "nyx",
        text: "And the vault program holds the same limits on-chain. Even if we got it wrong, it refuses anything bigger.",
      },
      {
        kind: "agent",
        agent: "kit",
        mood: "happy",
        text: `All set. Two signatures in Phantom: one creates your vault with these rules, one deposits and opens the position.${goalSet && !simulated ? " Then one message, no fee, saves your goal with us." : ""}`,
        card: "sign",
      },
    ]);
  };

  // Set from the first press until signing ends: the balance read before signing awaits, and a second press then would
  // run the steps twice (two Phantom windows, two deposits).
  const signing = useRef(false);
  const sign = async () => {
    if (signing.current) return;
    signing.current = true;
    try {
      await signOnce();
    } finally {
      signing.current = false;
    }
  };
  /**
   * This wallet already has a vault holding a position on the chosen pool (DES-1022): nothing is sent, Kit links to it,
   * and the pool card says so too. Reached when the wallet connected or changed after the pool was picked.
   */
  const sayTaken = async (vault: string) => {
    if (!pool || !wallet.address) return;
    const account = wallet.address;
    const id = pool.id;
    setFound((prev) => ({
      owner: account,
      vaults: { ...(prev?.owner === account ? prev.vaults : {}), [id]: { address: vault, open: true } },
    }));
    await run([
      {
        kind: "agent",
        agent: "kit",
        mood: "alert",
        text: (
          <>
            This wallet already has a vault on {pool.token0} / {pool.token1}, and it holds a position, so nothing was
            sent. A wallet gets one vault per pool: <a href={`/vaults/${vault}`}>open it</a> to add to it or change its
            limits, or <a href="/new">start again</a> with another pool.
          </>
        ),
      },
    ]);
  };
  const signOnce = async () => {
    if (!pool || !draft || busy || created || talking.current) return;
    if (wallet.status !== "connected" || !wallet.address) {
      wallet.connect();
      await run([{ kind: "agent", agent: "kit", text: "Connect Phantom first, then press sign again." }]);
      return;
    }
    const owner = wallet.address;
    // One vault per wallet and pool (DES-1022): a wallet whose vault here holds a position hears that first, before
    // its balances. A run that starts at step 1 asks; the client asks again as it signs, in case it changed meanwhile.
    if (!simulated && wallet.publicKey && (signDone === 0 || signer.current !== owner)) {
      setBusy(true);
      const there = await vaultOn(wallet.connection, wallet.publicKey, pool).catch(() => null);
      setBusy(false);
      if (there?.open) {
        await sayTaken(there.address);
        return;
      }
    }
    // The deposit was checked against the balances on screen then; a wallet connected only now (or emptied since) is
    // checked here before anything is signed.
    const depositLeft = steps.slice(signDone).some((s) => s.kind === "deposit");
    if (!simulated && depositLeft && wallet.publicKey) {
      // The vault already exists after a rejected or failed deposit: keep back only what the deposit costs. Another
      // account starts again from step 1 (below), so it pays for creating a vault too.
      const reserve = signDone > 0 && signer.current === owner ? DEPOSIT_SOL_RESERVE : SOL_RESERVE;
      setBusy(true);
      const short = await walletBalances(wallet.connection, wallet.publicKey, pool, reserve).then(
        (b) => shortTokens(amounts, b, pool),
        () => [],
      );
      setBusy(false);
      if (short.length > 0) {
        await run([
          {
            kind: "agent",
            agent: "kit",
            mood: "alert",
            text: `This wallet holds less ${short.join(" and ")} on devnet than the deposit needs, so nothing was signed. ${balanceNote("wallet", short, false)}, or start a new vault with a smaller deposit.`,
          },
        ]);
        return;
      }
    }
    // A vault belongs to the wallet that signed "Create vault": another account starts again from step 1.
    let from = signDone;
    if (from > 0 && signer.current !== owner) {
      from = 0;
      setSignDone(0);
      await run([
        {
          kind: "agent",
          agent: "kit",
          text: "That’s a different Phantom account from the one that created the vault, so we start again from step 1.",
        },
      ]);
    }
    signer.current = owner;
    setBusy(true);
    let n = from;
    const client = clientFor(owner);
    let failed: string | null = null;
    let taken: string | null = null;
    try {
      n = await runSteps(client, steps, draft, from, setSignDone);
    } catch (error) {
      if (error instanceof VaultExistsError) taken = error.address;
      failed = error instanceof VaultTxError ? error.message : error instanceof Error ? error.message : String(error);
    } finally {
      setBusy(false);
      setConfirming(null);
    }
    if (taken !== null) {
      await sayTaken(taken);
      return;
    }
    if (failed !== null) {
      await run([
        {
          kind: "agent",
          agent: "kit",
          mood: "alert",
          text: `That didn’t go through on devnet: ${failed}. Nothing moved from that step; press sign to try again.`,
        },
      ]);
      return;
    }
    if (n < steps.length) {
      await run([
        {
          kind: "agent",
          agent: "kit",
          text: n
            ? "Rejected in Phantom. Nothing changed: your vault exists but holds nothing yet. Press continue to deposit."
            : "Rejected in Phantom. Nothing changed.",
        },
      ]);
      return;
    }
    const made = client.created(draft);
    setCreated(made);
    saveVault({
      // A real vault is kept under its account address, which its screen (/vaults/<address>) reads from the agent.
      id: made.address ?? `${pool.id}-${Date.now()}`,
      name: `${pool.token0} / ${pool.token1}`,
      valueUsd: value,
      // Every job starts at Tier 0; a job switched off has no room at all.
      tiers: { lp: 0, rebalance: 0, hedge: 0, lst: 0 },
      pendingSignatures: 0,
      lastMeetingAt: null,
      owner,
      poolId: pool.id,
      caps: {
        lp: ceilings.lp,
        rebalance: ceilings.rebalance,
        hedge: switches.hedge ? ceilings.hedge : 0,
        lst: switches.lst && hasSol(pool) ? ceilings.lst : 0,
      },
      simulated,
      createdAt: new Date().toISOString(),
    });
    // The goal starts saving now, next to the closing lines; its outcome is said after them. It is also kept in this
    // browser, so the vault screen can still save it if the owner opens the vault or closes the tab first.
    let closed = () => {};
    const closing = new Promise<void>((r) => {
      closed = r;
    });
    let goalSaving: Promise<void> | null = null;
    if (made.address && !simulated && goalSet) {
      setPendingGoal(made.address, goalSet);
      goalSaving = saveGoal(made.address, closing);
    }
    await run([
      {
        kind: "agent",
        agent: "kit",
        text: "The position NFT sits in your vault, not with us. My key only pays network fees, and the program checks every move against your limits. It can’t withdraw.",
      },
      {
        kind: "agent",
        agent: "lumen",
        text: "We wake when the price nears an edge, or when CoinGecko shows the market heating up. I’ll bring the numbers.",
      },
      { kind: "agent", agent: "nyx", text: "I’ll bring the limits." },
    ]);
    closed();
    await goalSaving;
  };

  /** Saves the picked goal with the agent: one Phantom message, no transaction. Until it is saved the agent uses −3%. */
  const savingGoal = useRef(false);
  // Stops a goal save still waiting on the agent when the page goes away, so no Phantom prompt follows the owner.
  const leaving = useRef(new AbortController());
  useEffect(() => {
    const c = new AbortController();
    leaving.current = c;
    return () => c.abort();
  }, []);
  /**
   * Saves the picked goal with the agent: one Phantom message, no transaction. Until it is saved the agent uses −3%.
   * Signed by the account that created the vault: the owner check refuses any other.
   */
  const saveGoal = async (vault: string, after: Promise<void> = Promise.resolve()) => {
    if (!goalSet || savingGoal.current) return;
    const creator = signer.current;
    const say = async (line: ReturnType<typeof goalSaveLine>) => {
      await after; // the closing lines first, when it started with them
      await run([{ kind: "agent", ...line }]);
    };
    if (!wallet.signMessage || !wallet.address || wallet.address !== creator) {
      setGoalSave("failed");
      await say({
        agent: "kit",
        text: `To save your goal, connect Phantom on ${creator ? shortAddress(creator) : "the account that created the vault"}, then press Save goal. Until it’s saved we use −3%.`,
      });
      return;
    }
    savingGoal.current = true;
    setGoalSave("waiting");
    let r: Awaited<ReturnType<typeof saveOwnerGoal>>;
    try {
      r = await saveOwnerGoal({
        vault,
        goal: goalSet,
        owner: wallet.address,
        signMessage: wallet.signMessage,
        signal: leaving.current.signal,
        onSigning: () => setGoalSave("saving"),
      });
    } finally {
      savingGoal.current = false;
    }
    if (r.ok === false && r.why === "stopped") return;
    if (r.ok) setPendingGoal(vault, null);
    setGoalSave(r.ok ? "saved" : "failed");
    await say(goalSaveLine(r, goalSet));
  };

  /* ── cards ── */

  const renderCard = (key: string) => {
    switch (key) {
      case "pool":
        return (
          <PoolCard
            pools={cards}
            selected={poolId}
            locked={step !== STEP.pool}
            vaults={vaultsHere}
            onPick={(id) => void pickPool(id)}
          />
        );
      case "range":
        return pool && range ? (
          <RangeCard
            pool={pool}
            prices={prices}
            range={range}
            mode={mode}
            locked={step !== STEP.range}
            stamp={sampleHistorySource.stamp}
            onChange={(r, m) => {
              if (step !== STEP.range) return;
              setRange(r);
              setMode(m);
            }}
            onUse={() => void acceptRange()}
          />
        ) : null;
      case "deposit":
        return pool && range ? (
          <DepositCard
            pool={pool}
            range={range}
            amounts={amounts}
            balances={balances.amounts}
            balanceSource={balances.source}
            locked={step !== STEP.deposit}
            onChange={(a) => {
              amountsEdited.current = true;
              setAmounts(a);
            }}
            onContinue={() => void continueDeposit()}
          />
        ) : null;
      case "safety":
        return (
          <SafetyCard
            rows={checkRows}
            passed={checkPassed}
            locked={step !== STEP.safety}
            onContinue={() => void continueSafety()}
          />
        );
      case "goal":
        return pool ? (
          <GoalCard
            pool={pool}
            goal={goal}
            locked={step !== STEP.goal}
            onChange={setGoal}
            onContinue={() => void finishGoal(goal)}
            onSkip={() => void finishGoal(null)}
          />
        ) : null;
      case "auto":
        return pool ? (
          <AutonomyCard
            pool={pool}
            value={value}
            ceilings={ceilings}
            switches={switches}
            lst={LST_DEMO}
            locked={step !== STEP.auto}
            onCeiling={(k, t) => setCeilings((c) => ({ ...c, [k]: t }))}
            onSwitch={(k, on) => setSwitches((s) => ({ ...s, [k]: on }))}
            onContinue={() => void confirmAuto()}
          />
        ) : null;
      case "rules":
        return pool ? <RulesCard pool={pool} switches={switches} /> : null;
      case "sign":
        if (!pool || !range) return null;
        return created ? (
          <LiveCard
            pool={pool}
            created={created}
            simulated={simulated}
            simReason={program.reason}
            goal={
              goalSet && goalSave && created.address
                ? {
                    text: goalLine(goalSet, pool),
                    state: goalSave,
                    onSave: () => void saveGoal(created.address as string),
                  }
                : undefined
            }
          />
        ) : (
          <SignCard
            pool={pool}
            range={range}
            amounts={amounts}
            goalText={goalSet ? goalLine(goalSet, pool) : "No goal"}
            ceilingText={ceilingLine(pool, ceilings, switches)}
            steps={steps}
            done={signDone}
            busy={busy}
            simulated={simulated}
            simReason={program.reason}
            onSign={() => void sign()}
          />
        );
      default:
        return null;
    }
  };

  return (
    <div className="app">
      <Side active="new" />
      <main className="main">
        <header className="top">
          <BrandMark size={32} />
          <div>
            <div className="title">New vault</div>
            <div className="sub">Set up with your council</div>
          </div>
          <span className="chips">
            <SolanaChip />
            <OrcaChip />
          </span>
        </header>
        <Thread items={items} typing={typing} renderCard={renderCard} />
        <Composer
          onSend={send}
          disabled={talkingNow || waitingOnPhantom}
          quick={step === STEP.range ? ["A bit narrower", "A bit wider", "±4%"] : []}
          placeholder={step === STEP.range ? "Tell Lumen how wide, e.g. “a bit narrower”" : "Ask the council anything"}
        />
      </main>
      <NewVaultRight
        p={{
          step,
          pool,
          rangeText: pool && range ? rangeLabel(range, pool) : null,
          depositText: usd(value),
          checkPassed,
          goalText: pool ? (goalSet ? goalLine(goalSet, pool) : "No goal") : null,
          autonomyText: pool ? ceilingShort(pool, ceilings, switches) : null,
          live: created !== null,
        }}
      />
      {confirming && (
        <PhantomConfirm
          step={confirming.step}
          address={wallet.address ? shortAddress(wallet.address) : ""}
          simulated={simulated}
          simReason={program.reason}
          onAnswer={(ok) => {
            const c = confirming;
            setConfirming(null);
            c.answer(ok);
          }}
        />
      )}
    </div>
  );
}
