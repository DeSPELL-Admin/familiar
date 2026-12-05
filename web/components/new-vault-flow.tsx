"use client";

import { CHAINS, type ChainKey, goalChips, type Hex, type VaultGoal } from "@familiar/shared";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { createChainVaultClient } from "../lib/chain-vault-client.ts";
import { type Amounts, depositValue, splitValue } from "../lib/deposit.ts";
import { amount, fmt, pct, usd } from "../lib/format.ts";
import { isRealPool, type LiveSetup, NO_LIVE_SETUP, readLiveSetup, withLivePrice } from "../lib/live-pools.ts";
import { DEPLOYMENTS } from "../lib/onchain.ts";
import { DEFAULT_PRESET_ID, POOLS, type PoolOption, type PresetId, presetById } from "../lib/pools.ts";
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
import { runSigning, stepsDone } from "../lib/sign-run.ts";
import { readTokenBalances } from "../lib/token-balances.ts";
import { useFollowBottom } from "../lib/use-follow-bottom.ts";
import {
  type CreatedVault,
  createSimulatedVaultClient,
  SessionChangedError,
  type SignStep,
  type StepResult,
  type VaultClient,
  type VaultDraft,
  VaultExistsError,
} from "../lib/vault-client.ts";
import { browserAgentDirectory, type StoredVault, saveVault } from "../lib/vault-store.ts";
import { type SwitchResult, useWallet } from "../lib/wallet.tsx";
import {
  DepositCard,
  LadderCard,
  LiveCard,
  NewVaultSummary,
  PoolCard,
  PresetCard,
  rangeLabel,
  SignCard,
  SimulatedConfirm,
} from "./cards.tsx";
import { Fox } from "./characters.tsx";
import { type ChatItem, Thread, useThread } from "./chat.tsx";
import { DEFAULT_GOAL, GoalStepCard, goalSymbols } from "./goal-cards.tsx";
import { GoalConfirmCard, GoalRules } from "./goal-confirm-card.tsx";
import { Icon } from "./icons.tsx";
import { RangeCard } from "./range-card.tsx";
import { Side } from "./side.tsx";
import { ChainChip } from "./tokens.tsx";

/** Steps of the new-vault chat. */
const STEP = { pool: 1, range: 2, deposit: 3, goal: 4, preset: 5, sign: 6, live: 7 } as const;

/** Sample wallet balances for a simulated vault (a real one mints the test tokens the wallet lacks). */
const SAMPLE_BALANCES: Record<PoolOption["id"], Amounts> = {
  "eth-usdc": [0.84, 2480],
  "hbar-usdc": [3200, 2480],
};
const START_VALUE_USD = 1000;
const SLIPPAGE = 0.005;

/** Which tool worked a number out, shown as a small chip after it (a space keeps it off the number). */
function Tool({ name }: { name: string }) {
  return (
    <>
      {" "}
      <code className="tool" title={`Worked out by the ${name} tool`}>
        {name}
      </code>
    </>
  );
}

const STEP_WORDS: Record<SignStep["kind"], (pool: PoolOption, s: SignStep) => string> = {
  mint: (p, s) => `get test ${s.token === 1 ? p.token1 : p.token0}`,
  approve: (p, s) => `let the vault use your ${s.token === 1 ? p.token1 : p.token0}`,
  gas: () => "send your agent a little gas",
  deposit: () => "deposit and open the vault",
};

/** Kit's line before the sign card; follows the steps (a one-sided range skips an approve). */
export function signIntro(steps: SignStep[], pool: PoolOption): string {
  const parts = steps.map((s) => STEP_WORDS[s.kind](pool, s));
  if (parts.length === 1) return `All set. One signature to ${parts[0]}.`;
  const count = ["", "One", "Two", "Three", "Four", "Five", "Six"][parts.length] ?? String(parts.length);
  return `All set. ${count} quick signatures: ${parts.slice(0, -1).join(", ")}, then ${parts.at(-1)}.`;
}

export function NewVaultFlow({ speed }: { speed: number }) {
  const router = useRouter();
  const wallet = useWallet();
  const { items, typing, say } = useThread(speed);

  const [step, setStep] = useState(0);
  /** The pool as picked, with the price it had then: the range and amounts are worked out from that price. */
  const [pool, setPool] = useState<PoolOption | null>(null);
  const poolId = pool?.id ?? null;
  /** Live prices and whether the executor runs; a pool picked while both are there gets a real vault. */
  const [live, setLive] = useState<LiveSetup>(NO_LIVE_SETUP);
  const [real, setReal] = useState(false);
  /** The steps fixed for the draft being signed (the real client reads them from the chain when signing starts). */
  const [planned, setPlanned] = useState<SignStep[] | null>(null);
  const [prices, setPrices] = useState<number[] | null>(null);
  const [range, setRange] = useState<PriceRange | null>(null);
  const [mode, setMode] = useState<RangeMode>(DEFAULT_RANGE_MODE);
  const [amounts, setAmounts] = useState<Amounts>([0, 0]);
  const [preset, setPreset] = useState<PresetId>(DEFAULT_PRESET_ID);
  /** The goal step (DES-932): the choice on the card, and what the owner went on with (null: skipped). */
  const [goalPick, setGoalPick] = useState<VaultGoal>(DEFAULT_GOAL);
  const [goal, setGoal] = useState<VaultGoal | null>(null);
  /** The new vault's owner: the goal is set with their session once the vault is open. */
  const [createdOwner, setCreatedOwner] = useState<Hex | null>(null);
  const [signDone, setSignDone] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedVault | null>(null);
  const [text, setText] = useState("");
  const [confirming, setConfirming] = useState<{ step: SignStep; answer(ok: boolean): void } | null>(null);
  /** The wallet's balances of the pool's two tokens, for a real vault (a simulated one shows sample balances). */
  const [held, setHeld] = useState<
    { state: "idle" | "loading" | "failed" | "no-wallet" } | { state: "ready"; amounts: Amounts }
  >({ state: "idle" });
  /** MetaMask is on another network for signing: add: it doesn't know the chain · switch: it stayed on another one. */
  const [network, setNetwork] = useState<{ chain: ChainKey; need: "add" | "switch" } | null>(null);
  /** Kit's last line about the network, so pressing again doesn't repeat it. */
  const networkLine = useRef<string | null>(null);
  /** Receipts by step index for the draft being signed; kept across tries so a signed step is never asked again. */
  const signing = useRef<{ draft: VaultDraft; steps: SignStep[]; results: (StepResult | undefined)[] } | null>(null);
  /** Held from the first click until the run ends, so a double click can't open two confirmations. */
  const signLock = useRef(false);
  const unsaved = useRef<StoredVault | null>(null);
  const started = useRef(false);
  const talking = useRef(false);

  const simulatedClient = useMemo(
    () =>
      createSimulatedVaultClient({
        confirm: (s) => new Promise<boolean>((resolve) => setConfirming({ step: s, answer: resolve })),
        session: () => wallet.readSession(),
        chainIdOf: (c) => CHAINS[c].chainId,
        agents: browserAgentDirectory(),
      }),
    // readSession is stable (useCallback with no deps).
    [wallet.readSession],
  );
  const chainClient = useMemo(
    () =>
      createChainVaultClient({
        request: (args) => {
          const eth = window.ethereum;
          if (!eth) return Promise.reject(new Error("MetaMask is not available"));
          return eth.request(args);
        },
        session: () => wallet.readSession(),
      }),
    [wallet.readSession],
  );
  const client: VaultClient = real ? chainClient : simulatedClient;
  const pools = useMemo(() => POOLS.map((p) => withLivePrice(p, live)), [live]);

  // The thread follows new lines (and the typing dots) while the reader is at the bottom.
  const { follow } = useFollowBottom(items.length * 2 + (typing ? 1 : 0));

  // A real vault's deposit card shows what the connected wallet holds of both tokens on the pool's chain.
  // Read again when the owner comes back to the tab (they may have got tokens elsewhere).
  const account = wallet.status === "connected" ? wallet.account : null;
  const walletLoading = wallet.status === "loading";
  const atDeposit = step >= STEP.deposit;
  useEffect(() => {
    if (!real || !poolId || !atDeposit || walletLoading) return;
    if (!account) {
      setHeld({ state: "no-wallet" });
      return;
    }
    let on = true;
    // Only the latest read lands: a slow first read can't overwrite a newer one from a focus.
    let seq = 0;
    let shown = false;
    const read = () => {
      const mine = ++seq;
      if (!shown) setHeld({ state: "loading" });
      readTokenBalances(DEPLOYMENTS[poolId], account)
        .then((amounts) => {
          if (!on || mine !== seq) return;
          shown = true;
          setHeld({ state: "ready", amounts });
        })
        .catch((e: unknown) => {
          console.error(e);
          // A failed re-read keeps the balances already shown.
          if (on && mine === seq && !shown) setHeld({ state: "failed" });
        });
    };
    read();
    const onFocus = () => read();
    window.addEventListener("focus", onFocus);
    return () => {
      on = false;
      window.removeEventListener("focus", onFocus);
    };
  }, [real, poolId, account, atDeposit, walletLoading]);

  /** The live setup request; a pool picked before it answers waits for it, so the choice of client isn't a race. */
  const liveSetup = useRef<Promise<LiveSetup> | null>(null);
  useEffect(() => {
    let on = true;
    const request = readLiveSetup();
    liveSetup.current = request;
    void request.then((l) => on && setLive(l));
    return () => {
      on = false;
    };
  }, []);

  const run = async (list: ChatItem[]) => {
    talking.current = true;
    try {
      await say(list);
    } finally {
      talking.current = false;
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
          text: "Hey, I’m Kit. Lumen, Nyx and I will look after one liquidity pool for you. Let’s set it up together.",
        },
      ]);
      setStep(STEP.pool);
      await run([
        {
          kind: "agent",
          agent: "lumen",
          text: "I read the markets. These two pools are paying the most fees for their risk right now. Which one?",
          card: "pool",
        },
      ]);
    })();
  }, []);

  const value = pool ? depositValue(amounts, pool.price) : 0;

  /* ── handlers ── */

  const pickPool = async (id: PoolOption["id"]) => {
    if (step !== STEP.pool || talking.current) return;
    const base = POOLS.find((x) => x.id === id);
    if (!base) return;
    talking.current = true; // hold chat input until the range card is in the thread
    const setup = (await liveSetup.current) ?? live;
    const p = withLivePrice(base, setup);
    setPool(p);
    setReal(isRealPool(p, setup));
    const r = rangeAround(p.price, RANGE_PRESETS.balanced.halfWidth, p.priceDecimals);
    setRange(r);
    setMode("balanced");
    let history: number[];
    try {
      history = await sampleHistorySource.last7Days(p);
    } finally {
      talking.current = false;
    }
    setPrices(history);
    setStep(STEP.range);
    const s = rangeStats(history, p.price, r, p.priceDecimals);
    await run([
      { kind: "user", text: `${p.token0} / ${p.token1} on ${CHAINS[p.chain].name}` },
      {
        kind: "agent",
        agent: "lumen",
        mood: "think",
        text: (
          <>
            {p.token0} spent {pct(s.timeInRange)} of the last 7 days between {fmt(r.lo, p.priceDecimals)} and{" "}
            {fmt(r.hi, p.priceDecimals)}
            <Tool name="time_in_range" />. Balanced ±5% is where I’d start. Narrower earns more, but we’ll have to move
            more often. You can also tell me “a bit narrower”.
          </>
        ),
        card: "range",
      },
    ]);
  };

  const changeRange = (r: PriceRange, m: RangeMode) => {
    if (step !== STEP.range) return;
    setRange(r);
    setMode(m);
  };

  const acceptRange = async () => {
    if (!pool || !range || step !== STEP.range || talking.current) return;
    setAmounts(splitValue(START_VALUE_USD, pool.price, range));
    setStep(STEP.deposit);
    await run([
      { kind: "user", text: rangeLabel(range, pool) },
      {
        kind: "agent",
        agent: "kit",
        text: "How much goes in? Like any Uniswap position you deposit both tokens. Type either one and I’ll balance the other for this range.",
        card: "deposit",
      },
    ]);
  };

  const continueDeposit = async () => {
    if (!pool || step !== STEP.deposit || talking.current) return;
    setStep(STEP.goal);
    await run([
      {
        kind: "user",
        text: `${amount(amounts[0], pool.amountDecimals)} ${pool.token0} + ${amount(amounts[1], 2)} ${pool.token1} · ${usd(value)}`,
      },
      {
        kind: "agent",
        agent: "kit",
        text: "Deposit set. One more thing before the tier: what are you after? This changes how the three of us judge a move, not what we’re allowed to do.",
        card: "goal",
      },
    ]);
  };

  const askPreset: ChatItem = {
    kind: "agent",
    agent: "nyx",
    text: (
      <>
        My job is to stop the others when a move is too big. How big a move can they make <b>without asking you</b>?
      </>
    ),
    card: "preset",
  };

  /** The goal step's Continue, or Skip (`chosen` null): the goal is set on the server once the vault is open. */
  const finishGoal = async (chosen: VaultGoal | null) => {
    if (!pool || step !== STEP.goal || talking.current) return;
    setGoal(chosen);
    setStep(STEP.preset);
    await run(
      chosen
        ? [
            { kind: "user", text: `Goal: ${goalChips(chosen, goalSymbols(pool)).join(" · ")}` },
            { kind: "agent", agent: "kit", text: "Here’s what each of us changes for that goal:", card: "goal-rules" },
            {
              kind: "agent",
              agent: "nyx",
              replyTo: "kit",
              text: "And I’ll hold the council if the loss reaches 80% of the limit.",
            },
            askPreset,
          ]
        : [{ kind: "user", text: "Skip · no goal" }, askPreset],
    );
  };

  const confirmPreset = async () => {
    if (!pool || !range || step !== STEP.preset || talking.current) return;
    setStep(STEP.sign);
    const p = presetById(preset);
    await run([
      { kind: "user", text: p.name },
      {
        kind: "agent",
        agent: "nyx",
        text: preset
          ? `Got it. We don’t start there, though. Everyone starts at Tier 0, where you sign every move. Each time 4 of our last 5 calls beat simply holding, we unlock the next tier, up to ${usd(value * p.share, 0)}.`
          : "Got it. You’ll sign every move. We’ll still meet every hour and tell you what we’d do.",
        ...(preset ? { card: "ladder" } : {}),
      },
      {
        kind: "agent",
        agent: "lumen",
        replyTo: "nyx",
        text: "And if we do worse than holding by more than 1%, you drop us a tier right away.",
      },
      { kind: "agent", agent: "nyx", replyTo: "lumen", mood: "alert", text: "Without hesitation." },
      {
        kind: "agent",
        agent: "kit",
        mood: "happy",
        text:
          signIntro(client.steps({ pool, range, amounts, preset, slippage: SLIPPAGE, owner: "0x" }), pool) +
          (client.simulated ? "" : " After that, one free signature so the council knows it’s you."),
        card: "sign",
      },
    ]);
  };

  /** Kit says a network line once; pressing the button again after the same refusal doesn't repeat it. */
  const needNetwork = async (chain: ChainKey, need: "add" | "switch", line: string) => {
    setNetwork({ chain, need });
    if (networkLine.current === line) return;
    networkLine.current = line;
    await run([{ kind: "agent", agent: "kit", text: line }]);
  };

  /**
   * Asks MetaMask to switch to the pool's chain. True once it is there; otherwise the sign card's button becomes "Add
   * <chain> to MetaMask" (MetaMask doesn't have it, 4902) or "Switch to <chain>" (it stayed on another network).
   */
  const reachChain = async (key: ChainKey): Promise<boolean> => {
    const name = CHAINS[key].name;
    let result: SwitchResult | "failed";
    setBusy("Switch network…");
    try {
      result = await wallet.switchChain(key);
    } catch (e) {
      console.error(e);
      result = "failed";
    } finally {
      setBusy(null);
    }
    if (result === "switched") {
      const now = await wallet.readSession().catch(() => null);
      if (now?.chainId === CHAINS[key].chainId) {
        setNetwork(null);
        networkLine.current = null;
        return true;
      }
    }
    if (result === "failed") {
      await needNetwork(
        key,
        "switch",
        `MetaMask didn’t switch to ${name}. Open MetaMask (a request may be waiting there), then press “Switch to ${name}”.`,
      );
      return false;
    }
    if (result === "missing") {
      await needNetwork(
        key,
        "add",
        `MetaMask doesn’t have ${name} yet. Press “Add ${name} to MetaMask” below and I’ll carry on from there.`,
      );
    } else {
      await needNetwork(
        key,
        "switch",
        `MetaMask stayed on another network. Press “Switch to ${name}” below when you’re ready.`,
      );
    }
    return false;
  };

  /** The sign card's network button: add the chain to MetaMask when it lacks it, then sign (which switches to it). */
  const fixNetwork = async () => {
    if (!pool || !network || signLock.current) return;
    if (network.need === "add") {
      const name = CHAINS[network.chain].name;
      // Held until sign() takes over (or Kit has answered), so a second press can't start another request.
      signLock.current = true;
      let added: boolean;
      try {
        setBusy(`Add ${name}…`);
        try {
          added = await wallet.addChain(network.chain);
        } catch (e) {
          console.error(e);
          added = false;
        }
        setBusy(null);
        if (!added) {
          await needNetwork(network.chain, "add", `MetaMask didn’t add ${name}. Press the button to try again.`);
          return;
        }
        setNetwork({ chain: network.chain, need: "switch" });
      } finally {
        signLock.current = false;
        setBusy(null);
      }
    }
    await sign();
  };

  const sign = async () => {
    if (!pool || !range || step !== STEP.sign || signLock.current) return;
    signLock.current = true;
    try {
      await signOnce(pool, range);
    } finally {
      signLock.current = false;
      setBusy(null);
      setConfirming(null);
    }
  };

  const signOnce = async (pool: PoolOption, range: PriceRange) => {
    const say = (text: string) => run([{ kind: "agent", agent: "kit", text }]);
    const chain = CHAINS[pool.chain];
    let current = signing.current;
    // Once the deposit has a receipt the vault is the depositor's: finish it for them whatever the wallet shows now.
    const deposited = current !== null && stepsDone(current.results, current.steps.length) === current.steps.length;
    if (!deposited) {
      // Read the account from connect() itself: the wallet state in this closure is from before the click.
      let owner = wallet.status === "connected" ? wallet.account : null;
      if (!owner) {
        setBusy("Connect MetaMask…");
        owner = await wallet.connect().catch(() => null);
        setBusy(null);
        if (!owner) return say("I need your wallet to open the vault. Press sign again when you’re ready.");
      }
      let session = await wallet.readSession().catch(() => null);
      if (session?.chainId !== chain.chainId) {
        if (!(await reachChain(pool.chain))) return;
        // Read MetaMask again: the owner may have picked another account in it.
        session = await wallet.readSession().catch(() => null);
      } else {
        setNetwork(null);
        networkLine.current = null;
      }
      // The account MetaMask has now, not the one this closure saw before the click.
      owner = session?.account ?? owner;
      // Signatures given earlier only count for the same account (the draft is fixed by now).
      if (!current || current.draft.owner.toLowerCase() !== owner.toLowerCase()) {
        const draft: VaultDraft = { pool, range, amounts, preset, slippage: SLIPPAGE, owner };
        let steps: SignStep[];
        try {
          setBusy("Checking your wallet…");
          steps = client.plan ? await client.plan(draft) : client.steps(draft);
        } catch (e) {
          if (e instanceof SessionChangedError) {
            return say(
              e.what === "account"
                ? "MetaMask changed account while I was checking. Nothing was sent. Press sign again."
                : `MetaMask moved off ${chain.name} while I was checking. Nothing was sent. Switch back and press sign again.`,
            );
          }
          if (e instanceof VaultExistsError) {
            return say(
              `You already have a vault on this pool (${e.vault.slice(0, 6)}…${e.vault.slice(-4)}). Familiar keeps one per pool, so this one can’t be opened.`,
            );
          }
          console.error(e);
          return say(
            `I couldn’t read your wallet and agent before signing: ${e instanceof Error ? e.message : String(e)}. Nothing was sent. Press sign to try again.`,
          );
        } finally {
          setBusy(null);
        }
        current = { draft, steps, results: [] };
        signing.current = current;
        setPlanned(steps);
        setSignDone(0);
        const before = client.steps(draft);
        if (steps.length !== before.length || steps.some((s, i) => s.kind !== before[i]?.kind)) {
          await say(`Checked your wallet. ${signIntro(steps, pool).replace(/^All set\. /, "")}`);
        }
      }
    }
    if (!current) return;
    const { draft } = current;
    const outcome = await runSigning({
      client,
      draft,
      steps: current.steps,
      results: current.results,
      check: async () => {
        const now = await wallet.readSession();
        if (now.account?.toLowerCase() !== draft.owner.toLowerCase()) return "account";
        return now.chainId === chain.chainId ? "ok" : "chain";
      },
      onProgress: (done, label) => {
        setSignDone(done);
        setBusy(label);
      },
    });
    if (outcome.kind === "changed" && outcome.done === current.steps.length) {
      // The deposit is in: the vault is the owner's, and only signing in for it is left.
      return say(
        outcome.what === "account"
          ? `Your vault is open. Switch MetaMask back to ${draft.owner.slice(0, 6)}…${draft.owner.slice(-4)} and press continue to finish.`
          : `Your vault is open. Switch MetaMask back to ${chain.name} and press continue to finish.`,
      );
    }
    if (outcome.kind === "changed") {
      // Nothing after the last receipt was signed; earlier receipts only help the same account, so start over.
      signing.current = null;
      setPlanned(null);
      setSignDone(0);
      return say(
        outcome.what === "account"
          ? "MetaMask is on a different account now. Signatures start again from the first step for that account."
          : `MetaMask moved to another network. Switch back to ${chain.name} and sign again from the first step.`,
      );
    }
    if (outcome.kind === "rejected") {
      return say(
        outcome.done === current.steps.length
          ? "Your vault is open. Sign the message (no gas) so the council knows it’s you, then it can register your agent. Press continue when you’re ready."
          : outcome.done
            ? "Rejected in MetaMask. The earlier steps are kept. Press continue when you’re ready."
            : "Rejected in MetaMask. Nothing was sent.",
      );
    }
    if (outcome.kind === "failed") {
      console.error(outcome.error);
      return say(
        outcome.done === current.steps.length
          ? "Your deposit went through, but opening the vault failed. Press continue to try again; nothing is signed twice."
          : "Something went wrong talking to MetaMask. Signed steps are kept. Press continue to try again.",
      );
    }
    const v = outcome.vault;
    signing.current = null;
    setPlanned(null);
    const record: StoredVault = {
      ...v,
      poolId: pool.id,
      owner: draft.owner,
      range: draft.range,
      amounts: draft.amounts,
      price: draft.pool.price,
      preset: draft.preset,
      tier: 0,
      simulated: client.simulated,
      createdAt: new Date().toISOString(),
    };
    unsaved.current = saveVault(record) ? null : record;
    setCreatedOwner(draft.owner);
    setCreated(v);
    setStep(STEP.live);
    if (unsaved.current) {
      await say(
        "The vault is open, but this browser couldn’t remember it (storage is full or blocked). Free up site storage, then press Open vault and I’ll save it again.",
      );
    }
    await run([
      { kind: "agent", agent: "kit", card: "live" },
      {
        kind: "agent",
        agent: "kit",
        text: "I got my own wallet for this vault. It only pays gas and can only move your range inside your limits. It can’t withdraw.",
      },
      {
        kind: "agent",
        agent: "lumen",
        text: "We wake up when the price nears an edge, or every 30 minutes to check. I’ll bring the charts.",
      },
      { kind: "agent", agent: "nyx", text: "I’ll bring the limits." },
      // The goal waits for the vault: the server measures it against the vault's tokens from now on.
      ...(goal && !client.simulated
        ? [
            {
              kind: "agent" as const,
              agent: "kit" as const,
              text: "Last thing: your goal. Apply it now that the vault is open. No transaction, just your sign-in.",
              card: "goal-apply",
            },
          ]
        : []),
    ]);
  };

  const openVault = async () => {
    if (!created) return;
    if (unsaved.current) {
      if (!saveVault(unsaved.current)) {
        await run([
          {
            kind: "agent",
            agent: "kit",
            text: "Still couldn’t save it in this browser. Free up site storage and try again.",
          },
        ]);
        return;
      }
      unsaved.current = null;
    }
    router.push(`/vaults/${created.id}`);
  };

  const send = async (line: string) => {
    const t = line.trim();
    if (!t || talking.current) return;
    setText("");
    if (step === STEP.range && pool && range && prices) {
      const intent = parseRangeIntent(t, relativeHalfWidth(range, pool.price, mode));
      if (intent.kind === "limit") {
        await run([
          { kind: "user", text: t },
          {
            kind: "agent",
            agent: "lumen",
            text:
              intent.edge === "min"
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
        changeRange(r, m);
        const s = rangeStats(prices, pool.price, r, pool.priceDecimals);
        const width = relativeHalfWidth(r, pool.price, m);
        await run([
          { kind: "user", text: t },
          {
            kind: "agent",
            agent: "lumen",
            text: (
              <>
                Done: ±{(width * 100).toFixed(1)}%, {rangeLabel(r, pool)}. Over the last 7 days that range held the
                price {pct(s.timeInRange)} of the time
                <Tool name="time_in_range" /> and earns about ×{s.feeMultiplier.toFixed(1)} the fees of Wide
                <Tool name="fee_vs_wide" />.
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
        text:
          step === STEP.live
            ? "Open the vault and the whole council will pick this up there."
            : "Let’s finish setting up first. Pick on the card above and I’ll take it from there.",
      },
    ]);
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void send(text);
  };

  /* ── cards inside the thread ── */

  const renderCard = (key: string) => {
    switch (key) {
      case "pool":
        return <PoolCard pools={pools} selected={poolId} locked={step !== STEP.pool} onPick={pickPool} />;
      case "range":
        return pool && range ? (
          <RangeCard
            pool={pool}
            prices={prices}
            range={range}
            mode={mode}
            locked={step !== STEP.range}
            sample
            onChange={changeRange}
            onUse={acceptRange}
          />
        ) : null;
      case "deposit":
        return pool && range ? (
          <DepositCard
            pool={pool}
            range={range}
            amounts={amounts}
            balances={real ? (held.state === "ready" ? held.amounts : null) : SAMPLE_BALANCES[pool.id]}
            balanceNote={
              !real
                ? null
                : held.state === "loading"
                  ? "Reading your balances…"
                  : held.state === "failed"
                    ? "Couldn’t read your balances"
                    : held.state === "no-wallet"
                      ? "Connect MetaMask to see your balances"
                      : null
            }
            mintable={real}
            sampleBalances={!real}
            locked={step !== STEP.deposit}
            onChange={(a) => step === STEP.deposit && setAmounts(a)}
            onContinue={continueDeposit}
          />
        ) : null;
      case "preset":
        return (
          <div
            className={step !== STEP.preset ? "locked" : ""}
            style={{ display: "flex", flexDirection: "column", gap: 10 }}
          >
            <PresetCard
              value={value}
              selected={preset}
              locked={step !== STEP.preset}
              onPick={(id) => step === STEP.preset && setPreset(id)}
            />
            <div className="hide-when-locked" style={{ display: "flex", justifyContent: "flex-end" }}>
              <button type="button" className="btn primary sm" onClick={confirmPreset}>
                Use {presetById(preset).name}
              </button>
            </div>
          </div>
        );
      case "goal":
        return pool ? (
          <GoalStepCard
            value={goalPick}
            onChange={setGoalPick}
            symbols={goalSymbols(pool)}
            stepLabel="Step 4 of 6"
            locked={step !== STEP.goal}
            onContinue={() => void finishGoal(goalPick)}
            onSkip={() => void finishGoal(null)}
          />
        ) : null;
      case "goal-rules":
        return pool && goal ? (
          <div className="goal-card" data-card="goal-confirm">
            <div className="goal-hd">
              New goal
              <span className="pill grey" style={{ marginLeft: "auto" }}>
                {client.simulated ? "Simulated vault" : "Set when the vault opens"}
              </span>
            </div>
            <GoalRules proposal={goal} previous={null} symbols={goalSymbols(pool)} />
          </div>
        ) : null;
      case "goal-apply":
        return pool && goal && created && createdOwner ? (
          <GoalConfirmCard
            chain={created.chain}
            vault={created.vault}
            owner={createdOwner}
            wallet={wallet}
            proposal={goal}
            previous={null}
            symbols={goalSymbols(pool)}
            title="Your goal"
          />
        ) : null;
      case "ladder":
        return <LadderCard value={value} cap={preset} />;
      case "sign":
        return pool && range && step >= STEP.sign && !created ? (
          <SignCard
            pool={pool}
            range={range}
            amounts={amounts}
            preset={preset}
            steps={
              planned ??
              client.steps({ pool, range, amounts, preset, slippage: SLIPPAGE, owner: wallet.account ?? "0x" })
            }
            done={signDone}
            busy={busy}
            simulated={client.simulated}
            network={
              network && network.chain === pool.chain && wallet.chainId !== CHAINS[pool.chain].chainId
                ? {
                    label:
                      network.need === "add"
                        ? `Add ${CHAINS[pool.chain].name} to MetaMask`
                        : `Switch to ${CHAINS[pool.chain].name}`,
                    onPress: () => void fixNetwork(),
                  }
                : null
            }
            onSign={() => void sign()}
          />
        ) : null;
      case "live":
        return pool && created ? (
          <LiveCard pool={pool} created={created} simulated={client.simulated} onOpen={openVault} />
        ) : null;
      default:
        return null;
    }
  };

  const quick = step === STEP.range ? ["A bit narrower", "A bit wider", "±4%"] : [];

  return (
    <div className="app">
      <Side active="new" />
      <main className="main">
        <header className="top">
          <span className="ava kit" style={{ width: 32, height: 32 }}>
            <Fox size={28} mood="happy" />
          </span>
          <div>
            <div className="title">New vault</div>
            <div className="sub">Set up with your council</div>
          </div>
          <span className="chips">
            <ChainChip chain="unichain-sepolia" />
            <ChainChip chain="hedera-testnet" />
          </span>
        </header>
        <Thread items={items} typing={typing} renderCard={renderCard} />
        {/* The owner's own line from here always brings the thread to the bottom. */}
        <div className="composer" onClickCapture={follow} onSubmitCapture={follow}>
          {quick.length > 0 && (
            <div className="qr">
              {quick.map((q) => (
                <button key={q} type="button" onClick={() => void send(q)}>
                  {q}
                </button>
              ))}
            </div>
          )}
          <form onSubmit={onSubmit}>
            <input
              aria-label="Message the council"
              placeholder={
                step === STEP.range ? "Tell Lumen how wide, e.g. “a bit narrower”" : "Ask the council anything"
              }
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <button type="submit" className="send" aria-label="Send" disabled={!text.trim()}>
              <Icon.up />
            </button>
          </form>
        </div>
      </main>
      <NewVaultSummary
        pool={pool}
        step={step}
        range={range}
        value={pool ? value : null}
        goal={step > STEP.goal ? (goal && pool ? goalChips(goal, goalSymbols(pool)) : []) : null}
        preset={step > STEP.preset ? preset : null}
        live={step === STEP.live}
      />
      {confirming && pool && (
        <SimulatedConfirm
          step={confirming.step}
          chain={pool.chain}
          onAnswer={(ok) => {
            setConfirming(null);
            confirming.answer(ok);
          }}
        />
      )}
    </div>
  );
}
