"use client";

import {
  AGENT_NAMES,
  type AgentName,
  goalChips,
  type Hex,
  type MeetingRecord,
  type Tier,
  tierPolicy,
  type VaultGoal,
} from "@familiar/shared";
import { type FormEvent, Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { tierAfterCap } from "../lib/ceiling-call.ts";
import { setCapWithWallet } from "../lib/ceiling-signer.ts";
import { ownerChatSession } from "../lib/chat-session.ts";
import { type ChatAnswer, sendChat } from "../lib/council-chat.ts";
import { councilCsv } from "../lib/council-csv.ts";
import {
  aloneLimit,
  currentTier,
  type Logged,
  meetingItems,
  parseTierCommand,
  revertedFor,
  revertedRanges,
  stampAfter,
  type TierEvent,
  tierEvents,
  tierMove,
  type VaultLog,
  vaultValue,
} from "../lib/council-log.ts";
import { depositValue } from "../lib/deposit.ts";
import { amount, usd } from "../lib/format.ts";
import { type GoalApplied, goalWiden } from "../lib/goals.ts";
import { addressOf, type GoalCardStatus, withGoalCard } from "../lib/group-chat.ts";
import { AGENT_LABEL } from "../lib/mention.ts";
import { DEPLOYMENTS, rangeAtTicks } from "../lib/onchain.ts";
import { isClosed, publicRead, readHoldings, type VaultHoldings } from "../lib/owner-liquidity.ts";
import { clearOwnerSession } from "../lib/owner-session.ts";
import { WalletStep } from "../lib/owner-wallet.ts";
import type { FlowWait } from "../lib/position-read.ts";
import { explorerTxUrl, finishRaise, type RaiseOutcome, raiseWithWallet } from "../lib/raise-signer.ts";
import { requestForMeeting, type SignatureRequest, unplaced, whySign } from "../lib/signatures.ts";
import { localTierPort, useLocalTierChanges } from "../lib/tier-port.ts";
import { useFollowBottom } from "../lib/use-follow-bottom.ts";
import { useGoal } from "../lib/use-goal.ts";
import { useSignatureRequests } from "../lib/use-signature-requests.ts";
import { useVaultLog } from "../lib/use-vault-log.ts";
import { useVaultRef, type VaultRef } from "../lib/vault-ref.ts";
import { patchVault, saveVault } from "../lib/vault-store.ts";
import { shortAddress, useWallet } from "../lib/wallet.tsx";
import { AdjustCard } from "./adjust-card.tsx";
import { rangeLabel } from "./cards.tsx";
import { AGENTS, Avatar } from "./characters.tsx";
import { AgentMessage, CouncilDivider } from "./chat.tsx";
import {
  CAP_IDLE,
  CapSheet,
  type CapStep,
  Erc8004Link,
  type FailedMove,
  HeldBlock,
  MeetingBlock,
  RaiseCard,
  type RaiseStatus,
  ScoringBlock,
  SimulatedTierSign,
  TierChangeCard,
  TierSheet,
  timeText,
} from "./council-cards.tsx";
import { GoalAlert, GoalSheet, GoalStatusCard, goalSymbols } from "./goal-cards.tsx";
import { GoalConfirmCard } from "./goal-confirm-card.tsx";
import { GoalWidenCard } from "./goal-widen-card.tsx";
import { GroupComposer } from "./group-composer.tsx";
import { Icon, Pips } from "./icons.tsx";
import { AddCard, CloseCard, type LiquidityDone, type LiquidityTarget, RemoveCard } from "./liquidity-cards.tsx";
import { PositionCard, usePositionOnChain } from "./position-card.tsx";
import { CallResult, scoredCount, useScoredCalls } from "./scored-calls.tsx";
import { Side } from "./side.tsx";
import { MoveSignCard, TxLink } from "./sign-card.tsx";
import { VaultGate, VaultTop } from "./vault-top.tsx";

type DecisionLogged = Logged<Extract<Logged["entry"], { kind: "decision" }>>;
type HoldLogged = Logged<Extract<Logged["entry"], { kind: "hold" }>>;

/** Chat lines from this visit (not logged anywhere): what the owner typed and the replies. */
type SessionItem =
  /** `to`: the agent the owner addressed with "@" (DES-931). */
  | { key: string; at: string; kind: "user"; text: string; to?: AgentName | null }
  | {
      key: string;
      at: string;
      kind: "agent";
      agent: AgentName;
      text: ReactNode;
      /** Answering the owner's "@": the line says so, and a quiet note says the other two only listened. */
      answering?: boolean;
    }
  /** A goal the owner's line asked for ("Be careful this week"), applied from its card (DES-931, DES-932). */
  | {
      key: string;
      at: string;
      kind: "goal";
      proposal: VaultGoal;
      previous: VaultGoal | null;
      /** A newer card replaces one still waiting, so an old card cannot set a goal built on a stale "before". */
      status: GoalCardStatus;
    }
  | {
      key: string;
      at: string;
      kind: "raise";
      from: Tier;
      to: Tier;
      status: RaiseStatus;
      /** A real vault's raise (DES-829): the wallet's last word and the `setTier` transaction once sent. */
      note?: { text: string; dim?: boolean } | null;
      txUrl?: string | null;
      hash?: Hex | null;
    }
  /** The owner's Add liquidity, Remove liquidity or Close vault card (DES-890). */
  | { key: string; at: string; kind: "liquidity"; op: LiquidityDone["op"] }
  /** A goal the owner set from Change goal (DES-932): the goal card, applied. */
  | { key: string; at: string; kind: "goal-set"; previous: VaultGoal | null; set: GoalApplied }
  | AdjustItem;
type RaiseItem = Extract<SessionItem, { kind: "raise" }>;
/** "Adjust the range": the owner's range card, and the signature request it handed over (shown in its place). */
type AdjustItem = { key: string; at: string; kind: "adjust"; tier: Tier; requestId?: string };

type TimelineItem =
  | { at: string; kind: "meeting"; logged: DecisionLogged; index: number }
  | { at: string; kind: "held"; logged: HoldLogged; index: number }
  | { at: string; kind: "tier"; event: TierEvent; key: string }
  | { at: string; kind: "session"; item: SessionItem }
  | { at: string; kind: "sign"; request: SignatureRequest }
  | { at: string; kind: "opened" };

/** Screen ②: the council's meetings for one vault, the owner's tier controls, and the tier summary on the right. */
export function CouncilScreen({ id }: { id: string }) {
  const state = useVaultRef(id);
  if (state.status !== "ready") return <VaultGate id={id} state={state} />;
  return <Council key={state.ref.id} vref={state.ref} />;
}

/** The meeting's move the chain reverted, if any, with the ranges its card prints. */
function failedMove(log: VaultLog | null, record: MeetingRecord, vref: VaultRef): FailedMove | null {
  const logged = revertedFor(log, record.id);
  if (!logged) return null;
  const d = DEPLOYMENTS[vref.pool.id];
  return { logged, ...revertedRanges(record, logged.entry.move, (ticks) => rangeAtTicks(d, ticks)) };
}

let seq = 0;
const nextKey = () => `s${++seq}`;

function Council({ vref }: { vref: VaultRef }) {
  const logState = useVaultLog(vref.chain, vref.vault);
  const local = useLocalTierChanges(vref.chain, vref.vault);
  const log = logState.state === "ready" ? logState.log : null;
  const decisions = useMemo(
    () =>
      [...(log?.decisions ?? [])].sort(
        (a, b) => Date.parse(a.entry.record.startedAt) - Date.parse(b.entry.record.startedAt),
      ),
    [log],
  );
  /** Every meeting, full and hold summaries, oldest first: the council numbers and the last calls count them all. */
  const meetings = useMemo(() => meetingItems(log), [log]);
  const latest = decisions.at(-1)?.entry.record ?? null;
  /** A cap set on this visit, until the stored vault (or, for the demo, nothing else) carries it. */
  const [capSet, setCapSet] = useState<Tier | null>(null);
  const cap: Tier = capSet ?? vref.cap ?? latest?.decision.preset ?? 3;
  const value =
    (latest ? vaultValue(latest) : null) ??
    (vref.stored ? depositValue(vref.stored.amounts, vref.stored.price ?? vref.pool.price) : null);
  const tier = currentTier(log, local, vref.startTier);
  // The sidebar lists this browser's vaults with their kept tier: keep the one the log shows now.
  const storedId = vref.stored?.id ?? null;
  useEffect(() => {
    if (storedId && log) patchVault(storedId, { tierSeen: tier });
  }, [storedId, log, tier]);
  /** The executor and the scorer know vaults deployed on chain, not the demo vault or ones made in simulation. */
  const real = !vref.demo && vref.stored !== null && !vref.stored.simulated;
  const wallet = useWallet();
  const signatures = useSignatureRequests(vref.chain, vref.vault, real);
  const requests = signatures.state === "ready" ? signatures.requests : [];
  const events = tierEvents(log, local);
  /** Who set the tier now: the last change, or the owner when it is still the tier they started with. */
  const lastBy = events.at(-1)?.by ?? null;
  const scored = useScoredCalls(vref.chain, vref.vault);
  const lastFive = meetings.slice(-5).reverse();
  const widenOffer = goalWiden(meetings.at(-1), DEPLOYMENTS[vref.pool.id].tickSpacing);

  const [session, setSession] = useState<SessionItem[]>([]);
  /** Times a line was rewritten in place (Kit's "Thinking…" turning into the answer): growth the page follows too. */
  const [rewrites, setRewrites] = useState(0);
  /** The "Adjust the range" cards whose move within the tier landed on chain this visit. */
  const [ownMoves, setOwnMoves] = useState<string[]>([]);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [sheet, setSheet] = useState(false);
  const [capSheet, setCapSheet] = useState(false);
  const [capStep, setCapStep] = useState<CapStep>(CAP_IDLE);
  const [signing, setSigning] = useState<string | null>(null);
  const [text, setText] = useState("");
  /** The agent the composer's "@" chip names, or null: the whole council hears the line and Kit answers. */
  const [to, setTo] = useState<AgentName | null>(null);
  const [menu, setMenu] = useState(false);
  /** The owner's vault on chain: the Add, Remove and Close cards act on it (DES-890). */
  // `vref` is built afresh each render: the card's target keeps its identity while the vault stays the same.
  const ownerAddress = real ? (vref.stored?.owner ?? null) : null;
  const rangeText = vref.stored ? rangeLabel(vref.stored.range, vref.pool) : "";
  const { chain, vault, pool } = vref;
  const target = useMemo<LiquidityTarget | null>(
    () =>
      ownerAddress
        ? {
            chain,
            vault: vault as Hex,
            owner: ownerAddress as Hex,
            pool,
            deployment: DEPLOYMENTS[pool.id],
            range: rangeText,
          }
        : null,
    [ownerAddress, chain, vault, pool, rangeText],
  );
  const [holdings, refreshHoldings, holdingsVersion] = useHoldingsOnChain(target);
  /** Vaults on chain show the position read from it (DES-900); the demo vault and simulated ones keep what was stored. */
  const onChain = real || vref.watch;
  /** The owner's goal (DES-932): the server measures the vault against it every minute. */
  const { goal, put: putGoal } = useGoal(vref.chain, vref.vault, onChain);
  const goalView = goal.state === "ready" ? goal.view : null;
  const goalStatus = goalView?.record ? goalView.status : null;
  const symbols = goalSymbols(vref.pool);
  const [goalSheet, setGoalSheet] = useState(false);
  /** The signature request the goal's widen card handed over, shown in the card's place. */
  const [widenRequest, setWidenRequest] = useState<string | null>(null);
  /** The owner's last deposits and withdrawals: the card's history lines wait until the explorer shows them. */
  const [flowWait, setFlowWait] = useState<FlowWait | null>(null);
  // Range moves the screen knows: meetings that handed a move to the executor, and signed or shrunk moves the chain
  // confirmed. A new one has the position card look for its range.
  const moved = [
    ...(log?.decisions ?? []).filter((d) => d.entry.record.outcome === "handed-over").map((d) => d.entry.record.id),
    ...requests.filter((r) => r.kind === "move" && r.status === "confirmed").map((r) => r.id),
    // The owner's own moves within the tier ("Adjust the range", Apply): neither a decision nor a signature request.
    ...ownMoves,
  ]
    .sort()
    .join(",");
  const movesKnown = logState.state !== "loading" && signatures.state !== "loading";
  const position = usePositionOnChain(
    vref.pool,
    onChain ? vref.vault : null,
    holdingsVersion,
    flowWait,
    movesKnown ? moved : null,
  );
  const closed = holdings !== null && isClosed(holdings);
  const empty = holdings !== null && holdings.amounts[0] === 0 && holdings.amounts[1] === 0;
  const floor = Math.max(
    0,
    ...meetings.map((m) => Date.parse(m.decidedAt)),
    ...events.map((e) => Date.parse(e.at)),
    ...session.map((x) => Date.parse(x.at)),
  );
  const stamp = (offset = 0) => stampAfter(floor, Date.now(), offset);

  // A new line at the end of the thread (a reply, a raise card, a tier change, a new meeting or signature request) is
  // brought into view while the owner is at the bottom; one reading further up is left there. The first read of the
  // log is the starting point, not new lines.
  // A signed request leaves `requests` as its decision joins the log, so requests count once each, ever seen.
  const requestIds = useRef(new Set<string>());
  for (const r of requests) requestIds.current.add(r.id);
  // `meetings` counts held meetings (a hold summary) as well as full ones: both are new blocks in the thread.
  // A rewrite counts as a line: an answer that replaces "Thinking…" can run many lines past the bottom it scrolled to.
  const lines = session.length + local.length + meetings.length + requestIds.current.size + rewrites;
  const { follow } = useFollowBottom(lines, logState.state !== "loading" && signatures.state !== "loading");

  const add = (...items: SessionItem[]) => setSession((xs) => [...xs, ...items]);
  const setRaise = (key: string, status: RaiseStatus, more: Pick<RaiseItem, "note" | "txUrl" | "hash"> = {}) =>
    setSession((xs) => xs.map((x) => (x.key === key && x.kind === "raise" ? { ...x, status, ...more } : x)));

  /** `here`: change it on this screen only (the server has no council for this vault). */
  async function changeTier(to: Tier, said: string | null, here = false) {
    const move = tierMove(tier, to);
    // A real vault's lower, from the sheet, a chip or a line, goes to the council on the server (DES-828): the scorer
    // sends it and the tier on screen follows the log. Without a council there it is lowered here, as before.
    const toServer = move === "lower" && real && !here;
    const userAt = stamp();
    if (said && !toServer) add({ key: nextKey(), at: userAt, kind: "user", text: said });
    if (move === "same") {
      add({ key: nextKey(), at: stamp(1), kind: "agent", agent: "kit", text: `We’re already at Tier ${to}.` });
      return;
    }
    // One open raise at a time, and only from the tier it was made at: any other change retires the waiting cards.
    setSession((xs) =>
      xs.map((x) => (x.kind === "raise" && x.status === "waiting" ? { ...x, status: "replaced" } : x)),
    );
    if (move === "lower") {
      if (toServer) await ask(said, to);
      else
        await localTierPort.apply({
          chain: vref.chain,
          vault: vref.vault,
          from: tier,
          to,
          signed: false,
          at: stamp(1),
        });
      return;
    }
    add(
      {
        key: nextKey(),
        at: stamp(1),
        kind: "agent",
        agent: "kit",
        text: `Raising to Tier ${to} needs your signature. This is what we could then do alone:`,
      },
      { key: nextKey(), at: stamp(2), kind: "raise", from: tier, to, status: "waiting" },
    );
  }

  async function answerSign(key: string, ok: boolean) {
    setSigning(null);
    const item = session.find((x) => x.key === key);
    if (item?.kind !== "raise") return;
    if (!ok) {
      setRaise(key, "rejected");
      add({ key: nextKey(), at: stamp(), kind: "agent", agent: "kit", text: `Okay, we stay at Tier ${item.from}.` });
      return;
    }
    if (retire(item)) return;
    setRaise(key, "signed");
    await localTierPort.apply({
      chain: vref.chain,
      vault: vref.vault,
      from: tier,
      to: item.to,
      signed: true,
      at: stamp(),
    });
  }

  /** A raise card made at another tier no longer applies: say so instead of signing it. */
  function retire(item: RaiseItem): boolean {
    if (item.status !== "replaced" && item.from === tier && tierMove(tier, item.to) === "raise") return false;
    setRaise(item.key, "replaced");
    add({
      key: nextKey(),
      at: stamp(),
      kind: "agent",
      agent: "kit",
      text: `We’re at Tier ${tier} now, so that card no longer applies. Ask again if you still want Tier ${item.to}.`,
    });
    return true;
  }

  /**
   * A real vault's raise: the owner's MetaMask sends the scorer's `setTier` and the scorer logs it (DES-828). The tier
   * on screen follows the log, like every other tier change.
   */
  async function signRaise(key: string) {
    const item = session.find((x) => x.key === key);
    if (item?.kind !== "raise" || retire(item)) return;
    setRaise(key, "signing", { note: null, txUrl: null, hash: null });
    // Waiting for the chain stops with the screen, as the chat turns do.
    const signal = chatStop.current?.signal;
    const out = await raiseWithWallet(
      wallet,
      vref.chain,
      vref.vault,
      item.to,
      (hash) => setRaise(key, "sending", { txUrl: explorerTxUrl(vref.chain, hash), hash }),
      signal,
    );
    if (signal?.aborted) return;
    showRaise(key, out);
  }

  /** The chain was slow to show the owner's `setTier`: look for it again, and have the scorer log it once it is in. */
  async function checkRaise(key: string) {
    const item = session.find((x) => x.key === key);
    if (item?.kind !== "raise" || !item.hash) return;
    setRaise(key, "sending", { note: null });
    const signal = chatStop.current?.signal;
    const out = await finishRaise(vref.chain, vref.vault, item.hash, signal);
    if (signal?.aborted) return;
    showRaise(key, out);
  }

  function showRaise(key: string, out: RaiseOutcome) {
    if (out.status === "waiting") setRaise(key, "waiting", { note: { text: out.note, dim: out.closed } });
    else if (out.status === "failed") setRaise(key, "waiting", { note: { text: out.note }, txUrl: out.txUrl });
    else setRaise(key, out.status, { note: out.note ? { text: out.note } : null, txUrl: out.txUrl });
  }

  /**
   * The owner sets the cap from the Cap sheet. A vault on chain: their MetaMask sends `setTierCeiling` and the vault
   * in this browser keeps the new cap; a cap below the tier drops the tier on chain, and the log shows it once the
   * scorer has it. The demo and simulated vaults change it on this screen.
   */
  async function setCap(to: Tier) {
    const from = cap;
    const drops = tierAfterCap(tier, from, to) !== tier;
    const done = (note: string | null) => {
      setCapSet(to);
      if (vref.stored) saveVault({ ...vref.stored, preset: to });
      setCapSheet(false);
      setCapStep(CAP_IDLE);
      add({
        key: nextKey(),
        at: stamp(),
        kind: "agent",
        agent: "kit",
        text:
          `Cap Tier ${from} → ${to}. We climb by results up to Tier ${to}` +
          (drops ? `, so the tier drops from ${tier} to ${to}.` : ". You can still set the tier yourself anytime.") +
          (note ? ` ${note}` : ""),
      });
    };
    if (!real || !vref.stored) {
      if (drops)
        await localTierPort.apply({ chain: vref.chain, vault: vref.vault, from: tier, to, signed: false, at: stamp() });
      done(null);
      return;
    }
    setCapStep({ state: "signing", target: to, note: null, txUrl: null });
    const signal = chatStop.current?.signal;
    const out = await setCapWithWallet(
      wallet,
      vref.chain,
      vref.vault as Hex,
      vref.stored.owner as Hex,
      to,
      drops,
      (hash) => setCapStep({ state: "sending", target: to, note: null, txUrl: explorerTxUrl(vref.chain, hash) }),
      signal,
    );
    if (signal?.aborted) return;
    if (out.status === "set") done(out.note);
    else if (out.status === "waiting") setCapStep({ state: "idle", target: to, note: out.note, txUrl: null });
    else {
      setCapStep({ state: "idle", target: to, note: out.note, txUrl: out.txUrl });
      // The sheet may have been closed while the chain answered: the chat keeps what happened to the transaction.
      add({
        key: nextKey(),
        at: stamp(),
        kind: "agent",
        agent: "kit",
        text:
          out.status === "failed"
            ? `The cap change to Tier ${to} reverted; the cap stays Tier ${from}. The Cap sheet links the transaction.`
            : `The cap change to Tier ${to} was sent, but the chain did not show it yet: ${out.note} The Cap sheet links the transaction.`,
      });
    }
  }

  function openLiquidity(op: LiquidityDone["op"]) {
    setMenu(false);
    const said = op === "add" ? "Add liquidity" : op === "remove" ? "Remove liquidity" : "Close vault";
    const intro =
      op === "add"
        ? empty
          ? "The vault is empty, so the split follows its range at today's price. Type either token."
          : "Same range as the vault, so the split follows what it holds now. Type either token."
        : op === "remove"
          ? "How much comes out? It goes straight to your wallet, with the fees earned so far."
          : "Closing takes everything out and takes our permission away. The log stays on Hedera.";
    add(
      { key: nextKey(), at: stamp(), kind: "user", text: said },
      { key: nextKey(), at: stamp(1), kind: "agent", agent: op === "close" ? "nyx" : "kit", text: intro },
      { key: nextKey(), at: stamp(2), kind: "liquidity", op },
    );
  }

  function liquidityDone(d: LiquidityDone) {
    setFlowWait({ txs: d.flowTxs, at: Date.now() });
    refreshHoldings();
    const [base, quote] = d.amounts;
    const tokens = `${amount(base, vref.pool.amountDecimals)} ${vref.pool.token0} and ${amount(quote, 2)} ${vref.pool.token1}`;
    // No fees line when the preview did not know them or there were none to speak of.
    const fees = d.fees === null || d.fees < 0.005 ? "" : `, plus ${usd(d.fees)} in fees`;
    const say = (agent: "kit" | "nyx" | "lumen", text: string, offset: number) =>
      ({ key: nextKey(), at: stamp(offset), kind: "agent", agent, text }) as const;
    if (d.op === "add") {
      add(say("kit", `Added ${usd(d.value)}: ${tokens}. Same range.`, 0));
      return;
    }
    if (d.op === "remove") {
      add(
        say("kit", `Sent ${tokens} to your wallet${fees}.`, 0),
        d.shareBps === 10_000
          ? say("nyx", "The vault is empty now. Add liquidity to put it back to work.", 1)
          : say("nyx", "Limits follow the smaller vault from the next council.", 1),
      );
      return;
    }
    add(
      say("kit", `Vault closed. ${tokens}${fees} are in your wallet.`, 0),
      say("nyx", "Our permission is revoked. We can’t touch anything now.", 1),
      say("lumen", "It was a good run. The full log stays on Hedera.", 2),
    );
  }

  /** "Adjust the range": the owner moves the range themselves, checked against the tier as they go. */
  function adjustRange() {
    add({ key: nextKey(), at: stamp(), kind: "user", text: "Adjust the range" });
    if (!real || !vref.stored) {
      add({
        key: nextKey(),
        at: stamp(1),
        kind: "agent",
        agent: "kit",
        text: "This vault is not on chain, so there is no range of ours to move here.",
      });
      return;
    }
    add({ key: nextKey(), at: stamp(1), kind: "adjust", tier });
  }

  function whyThisRange() {
    const at = stamp();
    add({ key: nextKey(), at, kind: "user", text: "Why this range?" });
    const last = meetings.at(-1);
    add({
      key: nextKey(),
      at: stamp(1),
      kind: "agent",
      agent: "kit",
      text: !last
        ? "We haven’t met about this vault yet. The first council picks the range from the pool’s numbers."
        : last.kind === "full"
          ? `${last.logged.entry.record.decision.reasons.kit} The full table is in Council #${meetings.length}.`
          : `${last.logged.entry.hold.why} Council #${meetings.length} held the range; its summary is on the log.`,
    });
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    // A line typed as "@Nyx why…", or the chip: the agent it is for. Only a question is that agent's to answer.
    const { to: addressee, text: said } = addressOf(text, to);
    if (!said) return;
    setText("");
    setTo(null);
    const toTier = parseTierCommand(said);
    // A raise (or the tier we are at) stays on this screen: the raise card is signed here, not sent as chat.
    if (toTier !== null && tierMove(tier, toTier) !== "lower") {
      void changeTier(toTier, said);
      return;
    }
    void ask(said, toTier, addressee);
  }

  // Chat turns still being asked about stop when the screen goes (a meeting can run for minutes).
  const chatStop = useRef<AbortController | null>(null);
  useEffect(() => {
    const c = new AbortController();
    chatStop.current = c;
    return () => c.abort();
  }, []);

  /**
   * One line to the council on the server (DES-828): a question, "move now", or a lower read from the line, sent with
   * the owner's session for a vault on chain. When the server has no council for this vault (or the vault is not on
   * chain), the screen answers as before (and lowers on this screen only); a refused session lowers nothing.
   */
  async function ask(said: string | null, lowerTo: Tier | null, addressee: AgentName | null = null) {
    const signal = chatStop.current?.signal;
    const waiting = nextKey();
    const kitSays = (text: ReactNode, agent?: AgentName) => {
      setSession((xs) =>
        xs.map((x) =>
          x.key === waiting && x.kind === "agent"
            ? { ...x, text, ...(agent ? { agent, answering: addressee !== null && agent === addressee } : {}) }
            : x,
        ),
      );
      setRewrites((n) => n + 1);
    };
    add(...(said ? [{ key: nextKey(), at: stamp(), kind: "user" as const, text: said, to: addressee }] : []), {
      key: waiting,
      at: stamp(1),
      kind: "agent",
      // The addressed agent thinks; the answer may still come from Kit (a line that acts is Kit's).
      agent: addressee ?? "kit",
      text: <span className="dim">Thinking…</span>,
    });
    const input =
      lowerTo === null
        ? { chain: vref.chain, vault: vref.vault, text: said ?? "", ...(addressee ? { to: addressee } : {}) }
        : { chain: vref.chain, vault: vref.vault, lowerTo };
    let answer: ChatAnswer;
    if (!real || !vref.stored) {
      // The server's council knows vaults deployed on chain only: the demo vault and simulated ones answer here.
      answer = { kind: "off", reason: "this vault is not on chain" };
    } else {
      // Only the vault's owner chats (DES-828): one session signature per vault, kept for 24 hours.
      let session: string;
      try {
        session = await ownerChatSession(wallet, vref.chain, vref.vault as Hex, vref.stored.owner as Hex, () =>
          kitSays(
            <span className="dim">Sign in with MetaMask first: one signature for this vault, good for 24 hours…</span>,
            "kit",
          ),
        );
      } catch (e) {
        if (signal?.aborted) return;
        kitSays(
          `Nothing was sent. ${e instanceof WalletStep ? e.message : "MetaMask did not sign the session."}`,
          "kit",
        );
        return;
      }
      if (signal?.aborted) return;
      kitSays(<span className="dim">Thinking…</span>, addressee ?? "kit");
      answer = await sendChat(input, {
        session,
        onRunning: () => kitSays(<span className="dim">On it. A council meeting takes a few minutes…</span>, "kit"),
        // As the signature card does: forget the session the server refused, so the next line signs a new one.
        onSessionRefused: () => clearOwnerSession(vref.chain, vref.vault as Hex),
        signal,
      });
    }
    if (signal?.aborted) return;
    if (answer.kind === "said") {
      kitSays(answer.text, answer.agent);
      const goal = answer.goal;
      if (goal) {
        const card = { key: nextKey(), at: stamp(2), kind: "goal" as const, ...goal, status: "waiting" as const };
        setSession((xs) => withGoalCard<SessionItem>(xs, card));
      }
      const raise = answer.raise;
      if (raise) {
        // One open raise at a time, as when the raise is typed here: the new card retires the waiting ones.
        setSession((xs) => [
          ...xs.map((x) => (x.kind === "raise" && x.status === "waiting" ? { ...x, status: "replaced" as const } : x)),
          { key: nextKey(), at: stamp(2), kind: "raise", ...raise, status: "waiting" },
        ]);
      }
      return;
    }
    if (lowerTo !== null) {
      setSession((xs) => xs.filter((x) => x.key !== waiting));
      await changeTier(lowerTo, null, true);
      return;
    }
    kitSays(
      "From here I can change your tier: try “Drop to Tier 1” or “Raise to Tier 3”. Questions to the whole council need the council running on the server.",
      "kit",
    );
  }

  // The goal's widen card shows while the loss is past 80% of the limit, and stays once it handed a request over.
  const widenShown =
    target !== null &&
    widenOffer !== null &&
    (widenRequest !== null || (goalStatus !== null && goalStatus.state !== "ok"));
  const handed = new Set([
    ...session.flatMap((x) => (x.kind === "adjust" && x.requestId ? [x.requestId] : [])),
    ...(widenShown && widenRequest ? [widenRequest] : []),
  ]);
  const timeline: TimelineItem[] = [
    ...(vref.stored ? [{ at: vref.stored.createdAt, kind: "opened" as const }] : []),
    ...meetings.map(
      (m, i): TimelineItem =>
        m.kind === "full"
          ? { at: m.startedAt, kind: "meeting", logged: m.logged, index: i + 1 }
          : { at: m.startedAt, kind: "held", logged: m.logged, index: i + 1 },
    ),
    ...events.map((event, i) => ({ at: event.at, kind: "tier" as const, event, key: `t${i}` })),
    ...session.map((item) => ({ at: item.at, kind: "session" as const, item })),
    ...unplaced(requests, new Set(decisions.map((d) => d.entry.record.id)))
      // A request an "Adjust the range" card handed over shows in that card's place.
      .filter((r) => !handed.has(r.id))
      .map((request) => ({
        at: request.createdAt,
        kind: "sign" as const,
        request,
      })),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

  const toggle = (meetingId: string) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(meetingId)) n.delete(meetingId);
      else n.add(meetingId);
      return n;
    });

  const raising = signing ? session.find((x) => x.key === signing) : undefined;
  const policy = tierPolicy(tier);
  const topicUrl = logState.state === "ready" ? logState.topicUrl : null;

  /** The council log as a CSV file in the viewer's downloads (DES-900). */
  function exportLog() {
    setMenu(false);
    if (!log) return;
    const url = URL.createObjectURL(new Blob([councilCsv(log, symbols)], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `council-log-${vref.chain}-${vref.vault.slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /** The header's ⋯ menu: the log for anyone who opens the vault, Close vault for its owner only. */
  const vaultMenu = (
    <div className="menuw">
      <button
        type="button"
        className="menubtn"
        aria-label="Vault menu"
        aria-expanded={menu}
        onClick={() => setMenu((m) => !m)}
      >
        ⋯
      </button>
      {menu && (
        <div className="menu" role="menu">
          <button
            type="button"
            role="menuitem"
            disabled={!log || meetings.length + log.tierChanges.length === 0}
            onClick={exportLog}
          >
            <Icon.down />
            Export council log (CSV)
          </button>
          {topicUrl ? (
            <a role="menuitem" href={topicUrl} target="_blank" rel="noreferrer" onClick={() => setMenu(false)}>
              <Icon.ext />
              Council log on HashScan
            </a>
          ) : (
            <button type="button" role="menuitem" disabled>
              <Icon.ext />
              Council log on HashScan
            </button>
          )}
          {target && (
            <button
              type="button"
              role="menuitem"
              className="danger"
              disabled={closed}
              onClick={() => openLiquidity("close")}
            >
              {closed ? "Vault closed" : "Close vault"}
            </button>
          )}
        </div>
      )}
    </div>
  );

  return (
    <div className="app">
      <Side active={vref.id} />
      <main className="main">
        <VaultTop
          vref={vref}
          tab="council"
          extra={
            vref.watch ? (
              <>
                <span className="tierchip">
                  <Pips n={tier} cap={cap} />
                  <span className="num">Tier {tier}</span>
                </span>
                {vaultMenu}
              </>
            ) : (
              <>
                <button type="button" className="tierchip" onClick={() => setSheet(true)} aria-label="Change tier">
                  <Pips n={tier} cap={cap} />
                  <span className="num">Tier {tier}</span>
                </button>
                {vaultMenu}
              </>
            )
          }
        />
        <div className="thread" aria-live="polite">
          {logState.state === "loading" && <div className="lognote">Reading the decision log from Hedera…</div>}
          {logState.state === "off" && <div className="lognote">Decision log is off: {logState.reason}</div>}
          {logState.state === "ready" && logState.skipped > 0 && (
            <div className="lognote">
              {logState.skipped} entr{logState.skipped === 1 ? "y" : "ies"} on the topic in another format left out.
            </div>
          )}
          {timeline.map((t) => {
            if (t.kind === "opened") {
              return (
                <div key="opened">
                  <CouncilDivider text="Vault opened" />
                  <AgentMessage agent="kit" mood="happy">
                    We’re on it. Your range is {vref.stored ? rangeLabel(vref.stored.range, vref.pool) : "set"} and we
                    start at Tier {vref.startTier}
                    {vref.startTier === 0 ? ", so every move comes to you to sign first." : "."}
                  </AgentMessage>
                </div>
              );
            }
            if (t.kind === "meeting") {
              const mid = t.logged.entry.record.id;
              const request = requestForMeeting(requests, mid);
              return (
                <MeetingBlock
                  key={mid}
                  logged={t.logged}
                  index={t.index}
                  open={open.has(mid)}
                  onToggle={() => toggle(mid)}
                  sign={request && <MoveSignCard request={request} onUpdate={signatures.put} />}
                  failed={failedMove(log, t.logged.entry.record, vref)}
                />
              );
            }
            if (t.kind === "held") return <HeldBlock key={t.logged.entry.id} logged={t.logged} index={t.index} />;
            if (t.kind === "sign") {
              return (
                <AgentMessage
                  key={t.request.id}
                  agent="kit"
                  card={<MoveSignCard request={t.request} onUpdate={signatures.put} />}
                >
                  {whySign(t.request)}
                </AgentMessage>
              );
            }
            if (t.kind === "tier") return <TierLine key={t.key} event={t.event} cap={cap} value={value} />;
            const it = t.item;
            if (it.kind === "user") {
              return (
                <div key={it.key} className="msg-u in">
                  {it.to && (
                    <span className="at" style={{ color: AGENTS[it.to].color }}>
                      @{AGENT_LABEL[it.to]}
                    </span>
                  )}
                  {it.text}
                </div>
              );
            }
            if (it.kind === "agent") {
              const others = it.answering ? AGENT_NAMES.filter((a) => a !== it.agent).map((a) => AGENT_LABEL[a]) : [];
              return (
                <Fragment key={it.key}>
                  <AgentMessage agent={it.agent} answering={it.answering}>
                    {it.text}
                  </AgentMessage>
                  {others.length > 0 && (
                    <div className="quiet">{others.join(" and ")} saw this, but stay quiet unless you @ them.</div>
                  )}
                </Fragment>
              );
            }
            if (it.kind === "goal") {
              // Goal cards come from the server's council, so only for a vault on chain with its owner stored.
              if (!vref.stored) return null;
              if (it.status === "replaced") {
                return (
                  <AgentMessage key={it.key} agent="kit">
                    <span className="dim">This goal card was replaced by the newer one below.</span>
                  </AgentMessage>
                );
              }
              return (
                <AgentMessage
                  key={it.key}
                  agent="kit"
                  card={
                    <GoalConfirmCard
                      chain={vref.chain}
                      vault={vref.vault as Hex}
                      owner={vref.stored.owner as Hex}
                      wallet={wallet}
                      proposal={it.proposal}
                      previous={it.previous}
                      symbols={symbols}
                      onApplied={(set) => {
                        putGoal(set);
                        setSession((xs) =>
                          // Only a waiting card: one a newer card replaced while its Apply was on the way stays replaced.
                          xs.map((x) =>
                            x.key === it.key && x.kind === "goal" && x.status === "waiting"
                              ? { ...x, status: "applied" }
                              : x,
                          ),
                        );
                      }}
                    />
                  }
                />
              );
            }
            if (it.kind === "goal-set") {
              return (
                <AgentMessage
                  key={it.key}
                  agent="kit"
                  card={
                    target && (
                      <GoalConfirmCard
                        chain={vref.chain}
                        vault={target.vault}
                        owner={target.owner}
                        wallet={wallet}
                        proposal={it.set.record.goal}
                        previous={it.previous}
                        symbols={symbols}
                        title="Goal changed"
                        applied={it.set}
                      />
                    )
                  }
                >
                  Here’s what each of us changes for that goal:
                </AgentMessage>
              );
            }
            if (it.kind === "liquidity") {
              if (!target) return null;
              const props = {
                target,
                wallet,
                fallbackPrice: vref.stored?.price ?? vref.pool.price,
                onDone: liquidityDone,
              };
              return (
                <div key={it.key} className="liqcard">
                  {it.op === "add" ? (
                    <AddCard {...props} />
                  ) : it.op === "remove" ? (
                    <RemoveCard {...props} />
                  ) : (
                    <CloseCard
                      {...props}
                      logLink={
                        logState.state === "ready" && logState.topicUrl ? (
                          <a className="link" href={logState.topicUrl} target="_blank" rel="noreferrer">
                            HCS topic {logState.topicId}
                            <Icon.ext />
                          </a>
                        ) : (
                          "Stays on Hedera"
                        )
                      }
                    />
                  )}
                </div>
              );
            }
            if (it.kind === "adjust") {
              return (
                <AgentMessage
                  key={it.key}
                  agent="kit"
                  card={
                    <AdjustCard
                      vref={vref}
                      tier={it.tier}
                      request={requests.find((r) => r.id === it.requestId)}
                      onRequest={(record) => {
                        signatures.put(record);
                        setSession((xs) =>
                          xs.map((x) => (x.key === it.key && x.kind === "adjust" ? { ...x, requestId: record.id } : x)),
                        );
                      }}
                      onMoved={() => setOwnMoves((xs) => [...xs, it.key])}
                      onSay={(lines) =>
                        add(
                          ...lines.map((l, i) => ({
                            key: nextKey(),
                            at: stamp(i + 1),
                            kind: "agent" as const,
                            agent: l.agent,
                            text: l.text,
                          })),
                        )
                      }
                    />
                  }
                >
                  Here’s where we are. Move it and I’ll check it against Tier {it.tier}.
                </AgentMessage>
              );
            }
            return (
              <AgentMessage
                key={it.key}
                agent="kit"
                card={
                  <RaiseCard
                    chain={vref.chain}
                    from={it.from}
                    to={it.to}
                    cap={cap}
                    value={value}
                    status={it.status}
                    simulated={!real && localTierPort.simulated}
                    note={it.note ?? null}
                    links={it.txUrl ? <TxLink chain={vref.chain} url={it.txUrl} /> : undefined}
                    onSign={() => {
                      if (real) {
                        void signRaise(it.key);
                        return;
                      }
                      setRaise(it.key, "signing");
                      setSigning(it.key);
                    }}
                    onReject={() => void answerSign(it.key, false)}
                    onCheck={it.hash && it.note ? () => void checkRaise(it.key) : undefined}
                  />
                }
              />
            );
          })}
          {goalView?.record && goalStatus && goalStatus.state !== "ok" && (
            <GoalAlert status={goalStatus} limit={goalView.record.goal.lossLimit} />
          )}
          {widenShown && target && widenOffer && (
            <AgentMessage
              agent="nyx"
              mood="alert"
              card={
                <GoalWidenCard
                  vref={vref}
                  from={widenOffer.from}
                  widen={widenOffer.widen}
                  request={requests.find((r) => r.id === widenRequest)}
                  onRequest={(r) => {
                    signatures.put(r);
                    setWidenRequest(r.id);
                  }}
                />
              }
            >
              {goalStatus?.state === "over"
                ? "We’re at your loss limit, so every move waits for you. Widening the same center to ±10% swaps nothing and keeps us earning; it changes the width, so only you can sign it."
                : "We hold rather than lock in the loss with a swap. Widening the same center to ±10% swaps nothing and keeps us earning; it changes the width, so only you can sign it."}
            </AgentMessage>
          )}
          {logState.state === "ready" && meetings.length === 0 && (
            <AgentMessage agent="lumen">
              No council yet. We meet when the price nears an edge or leaves the range, when the market moves, or when
              you ask.
            </AgentMessage>
          )}
        </div>
        {vref.watch ? (
          // A watched vault has no owner on this page: nothing here talks to the council or changes the tier.
          <div className="composer" data-read-only>
            <div className="lognote" style={{ margin: 0 }}>
              Read only. Only the owner’s wallet talks to the council, changes the tier or signs a move.
            </div>
          </div>
        ) : (
          // The owner's own line from here always brings the thread to the bottom.
          <div className="composer" onClickCapture={follow} onSubmitCapture={follow}>
            <GroupComposer
              text={text}
              setText={setText}
              to={to}
              setTo={setTo}
              onSubmit={submit}
              quick={
                <>
                  {target && goal.state === "ready" && (
                    <button type="button" className="goal-qr" onClick={() => setGoalSheet(true)}>
                      Change goal
                    </button>
                  )}
                  {tier > 0 && (
                    <button
                      type="button"
                      onClick={() => void changeTier((tier - 1) as Tier, `Drop to Tier ${tier - 1}`)}
                    >
                      Drop to Tier {tier - 1}
                    </button>
                  )}
                  {tier < 3 && (
                    <button
                      type="button"
                      onClick={() => void changeTier((tier + 1) as Tier, `Raise to Tier ${tier + 1}`)}
                    >
                      Raise to Tier {tier + 1}
                    </button>
                  )}
                  {/* A plain "move it now" opens a meeting on the server; the council still decides. */}
                  <button type="button" onClick={() => void ask("Move it now", null)}>
                    Move it now
                  </button>
                  <button type="button" onClick={() => setSheet(true)}>
                    Change tier
                  </button>
                  {/* A closed or empty vault holds no position: no range to move. */}
                  {!closed && !empty && (
                    <button type="button" onClick={adjustRange}>
                      Adjust the range
                    </button>
                  )}
                  <button type="button" onClick={whyThisRange}>
                    Why this range?
                  </button>
                  {target && !closed && (
                    <button type="button" onClick={() => openLiquidity("add")}>
                      Add liquidity
                    </button>
                  )}
                  {target && !empty && (
                    <button type="button" onClick={() => openLiquidity("remove")}>
                      Remove liquidity
                    </button>
                  )}
                  <button type="button" onClick={() => void ask("How are we doing today?", null)}>
                    How are we doing today?
                  </button>
                </>
              }
            />
          </div>
        )}
      </main>
      <aside className="right">
        {goalView && (goalView.record || target) && (
          <GoalStatusCard view={goalView} symbols={symbols} onChange={target ? () => setGoalSheet(true) : undefined} />
        )}
        {onChain ? (
          <PositionCard
            pool={vref.pool}
            read={position}
            owner={real}
            beat={scored.beat}
            scorerOff={scored.scorerOff}
            actions={
              target && (
                <div className="posbtns">
                  <button type="button" className="btn sm" disabled={closed} onClick={() => openLiquidity("add")}>
                    <Icon.plus />
                    Add liquidity
                  </button>
                  <button type="button" className="btn sm" disabled={empty} onClick={() => openLiquidity("remove")}>
                    <Icon.minus />
                    Remove
                  </button>
                </div>
              )
            }
          />
        ) : (
          vref.stored && (
            <>
              <div className="rtitle">POSITION</div>
              <div className="card" style={{ padding: "4px 16px" }} data-card="position">
                <div className="kv">
                  <span className="k">Deposited</span>
                  <span className="v num">
                    {usd(depositValue(vref.stored.amounts, vref.stored.price ?? vref.pool.price))}
                  </span>
                </div>
                <div className="kv">
                  <span className="k">{vref.pool.token0}</span>
                  <span className="v num">{amount(vref.stored.amounts[0], vref.pool.amountDecimals)}</span>
                </div>
                <div className="kv">
                  <span className="k">{vref.pool.token1}</span>
                  <span className="v num">{amount(vref.stored.amounts[1], 2)}</span>
                </div>
                <div className="kv">
                  <span className="k">Range</span>
                  <span className="v num">{rangeLabel(vref.stored.range, vref.pool)}</span>
                </div>
              </div>
            </>
          )
        )}
        <div className="rtitle">AUTONOMY</div>
        <div className="card tierc" data-card="autonomy">
          <div className="row">
            {vref.watch ? (
              <span className="big num">{tier}</span>
            ) : (
              <button
                type="button"
                className="big num"
                onClick={() => setSheet(true)}
                aria-label={`Tier ${tier}. Change tier`}
              >
                {tier}
              </button>
            )}
            <Pips n={tier} cap={cap} />
            <span className={`pill ${lastBy === "owner" ? "lilac" : "grey"}`} style={{ marginLeft: "auto" }}>
              {lastBy === "owner"
                ? vref.watch
                  ? "Set by the owner"
                  : "Set by you"
                : lastBy === "scorer"
                  ? "By results"
                  : vref.watch
                    ? "Tier now"
                    : "Starting tier"}
            </span>
          </div>
          <div className="kv">
            <span className="k">Alone, per move</span>
            <span className="v num">{aloneLimit(tier, value)}</span>
          </div>
          <div className="kv">
            <span className="k">Range shift</span>
            <span className="v num">{policy.maxShift ? `${policy.maxShift}×` : "—"}</span>
          </div>
          <div className="kv">
            <span className="k">Wait between</span>
            <span className="v num">{policy.cooldownMin ? `${policy.cooldownMin} min` : "—"}</span>
          </div>
          <div className="kv">
            <span className="k">Climbs by results up to</span>
            <span className="v num">
              Tier {cap}
              {!vref.watch && (
                <button
                  type="button"
                  className="capbtn"
                  onClick={() => {
                    setCapSheet(true);
                  }}
                  aria-label={`Cap Tier ${cap}. Change cap`}
                >
                  Cap
                  <Icon.chev />
                </button>
              )}
            </span>
          </div>
          {vref.watch ? (
            <div className="note" data-read-only>
              Only the owner’s wallet changes the tier.
            </div>
          ) : (
            <>
              <button type="button" className="btn sm" onClick={() => setSheet(true)}>
                Change tier
              </button>
              <div className="note">Lowering is instant. Raising needs your signature.</div>
            </>
          )}
        </div>
        <div className="rtitle">{vref.watch ? "AGENT" : "YOUR AGENT"}</div>
        <div className="card agentc">
          <div className="row">
            <Avatar agent="kit" size={30} />
            {vref.stored ? (
              <span>
                <div className="mono">{shortAddress(vref.stored.agent.address)}</div>
                <div className="sub">
                  {vref.stored.agent.agentId === null
                    ? "ERC-8004 not registered yet"
                    : `ERC-8004 #${vref.stored.agent.agentId}`}{" "}
                  · only yours
                </div>
              </span>
            ) : (
              <span>
                <div className="mono">{shortAddress(vref.vault)}</div>
                <div className="sub">{vref.watch ? "Vault · read only" : "Demo vault · agent of the demo run"}</div>
              </span>
            )}
          </div>
          <div className="row wrap">
            <Erc8004Link label="ERC-8004 reputation" url={scored.kitEntry?.link ?? null} />
          </div>
        </div>
        <div className="rtitle rt2">
          LAST 5 CALLS VS. HOLDING
          <span className="num">
            {lastFive.length
              ? `${scoredCount(
                  scored,
                  lastFive.map((m) => m.id),
                )} scored`
              : ""}
          </span>
        </div>
        <div className="card res">
          {meetings.length === 0 ? (
            <div className="r dim">No calls yet</div>
          ) : (
            lastFive.map((m) => (
              <div key={m.id} className="r">
                <CallResult
                  calls={scored}
                  meetingId={m.id}
                  held={m.kind === "held" || m.logged.entry.record.outcome === "held"}
                >
                  <span className="num dim">{timeText(m.startedAt)}</span>
                </CallResult>
              </div>
            ))
          )}
        </div>
      </aside>
      {sheet && (
        <TierSheet
          current={tier}
          cap={cap}
          value={value}
          onClose={() => setSheet(false)}
          onApply={(to) => {
            setSheet(false);
            void changeTier(to, null);
          }}
          onCap={() => {
            setSheet(false);
            setCapSheet(true);
          }}
        />
      )}
      {goalSheet && target && (
        <GoalSheet
          chain={vref.chain}
          vault={target.vault}
          owner={target.owner}
          wallet={wallet}
          current={goalView?.record?.goal ?? null}
          setOn={goalView?.record?.at ?? null}
          symbols={symbols}
          onClose={() => setGoalSheet(false)}
          onApplied={(set) => {
            const previous = goalView?.record?.goal ?? null;
            putGoal(set);
            setGoalSheet(false);
            add(
              {
                key: nextKey(),
                at: stamp(),
                kind: "user",
                text: `Goal: ${goalChips(set.record.goal, symbols).join(" · ")}`,
              },
              { key: nextKey(), at: stamp(1), kind: "goal-set", previous, set },
            );
          }}
        />
      )}
      {capSheet && (
        <CapSheet
          cap={cap}
          tier={tier}
          wallet={real && vref.stored !== null}
          step={capStep}
          onClose={() => {
            setCapSheet(false);
            // A refusal or a failure shown in the sheet is read; a change still on its way keeps its state.
            if (capStep.state === "idle") setCapStep(CAP_IDLE);
          }}
          onApply={(to) => void setCap(to)}
        />
      )}
      {raising && raising.kind === "raise" && (
        <SimulatedTierSign
          from={raising.from}
          to={raising.to}
          onAnswer={(ok) => void answerSign(raising.key, ok)}
          onClose={() => {
            setRaise(raising.key, "waiting");
            setSigning(null);
          }}
        />
      )}
    </div>
  );
}

/** A tier change in the chat, said by the agent who owns it: Nyx for results, Kit for the owner's own changes. */
function TierLine({ event, cap, value }: { event: TierEvent; cap: Tier; value: number | null }) {
  if (event.by === "scorer") return <ScoringBlock event={event} cap={cap} value={value} />;
  const card = <TierChangeCard event={event} cap={cap} />;
  if (event.to < event.from) {
    return (
      <AgentMessage agent="nyx" card={card}>
        Lowered to Tier {event.to}. Lowering is always instant, no signature. Alone from now:{" "}
        {aloneLimit(event.to, value)}.
      </AgentMessage>
    );
  }
  return (
    <AgentMessage agent="kit" mood="happy" card={card}>
      Signed. Tier {event.to} from the next council: alone {aloneLimit(event.to, value)}.
      {event.to > cap ? " That’s above your cap, so Nyx watches closer." : ""}
    </AgentMessage>
  );
}

/** The owner's vault on chain: what it holds and its agent, read again after the owner adds, removes or closes. */
function useHoldingsOnChain(target: LiquidityTarget | null): [VaultHoldings | null, () => void, number] {
  const [read, setRead] = useState<{ vault: string; h: VaultHoldings } | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!target) return;
    let stop = false;
    void tick;
    readHoldings(target.deployment, target.vault, publicRead(target.deployment))
      .then((h) => !stop && setRead({ vault: target.vault, h }))
      .catch(() => undefined);
    return () => {
      stop = true;
    };
  }, [target, tick]);
  return [read && target && read.vault === target.vault ? read.h : null, () => setTick((n) => n + 1), tick];
}
