"use client";

import { PublicKey } from "@solana/web3.js";
import { useEffect, useState } from "react";
import type { VaultView } from "../lib/api-types.ts";
import { explorerTx, sendVaultTransaction, VaultTxError } from "../lib/devnet-vault-client.ts";
import { usd } from "../lib/format.ts";
import type { PoolOption } from "../lib/pools.ts";
import {
  ALL,
  type FundsResult,
  type OwnerSend,
  type RemoveRest,
  restFromJson,
  restToJson,
  runAdd,
  runCollect,
  runRemove,
  runWithdraw,
} from "../lib/vault-funds.ts";
import { ENDPOINT, shortAddress, usePhantom } from "../lib/wallet.tsx";
import { DEPOSIT_SOL_RESERVE, walletBalances } from "../lib/wallet-balances.ts";
import { AmountInput } from "./setup-cards.tsx";

/**
 * The vault screen's Add liquidity · Remove · Collect (DES-1017): the owner signs familiar_vault transactions in
 * Phantom (lib/vault-funds.ts says how each is built). Any other wallet sees why it can't.
 */

export type FundsMode = "add" | "remove" | "collect";

/** A Remove's unsent second step, per vault: it outlives a closed sheet or a reload until it is sent. */
const restKey = (vault: string) => `familiar.removeRest.${vault}`;
const loadRest = (vault: string) => {
  try {
    return restFromJson(window.localStorage.getItem(restKey(vault)));
  } catch {
    return null;
  }
};
const saveRest = (vault: string, rest: RemoveRest | null) => {
  try {
    if (rest) window.localStorage.setItem(restKey(vault), restToJson(rest));
    else window.localStorage.removeItem(restKey(vault));
  } catch {
    // Storage off: the sheet still has it while it stays open.
  }
};
const LEFT_OVER =
  "An earlier Remove closed the position but didn’t send the tokens yet. They wait in the vault: Send the rest sends them, without closing anything again. Discard forgets that step; the tokens stay in the vault.";

const TITLE: Record<FundsMode, string> = { add: "Add liquidity", remove: "Remove", collect: "Collect fees" };
const SHARES = [
  [2_500, "25%"],
  [5_000, "50%"],
  [7_500, "75%"],
  [ALL, "All"],
] as const;

type Phase =
  | { at: "idle" }
  | { at: "signing"; line: string }
  | { at: "error"; line: string }
  | { at: "done"; line: string; signatures: string[] }
  /** A Remove whose first step landed and whose second didn't: `rest` is what is left to send. */
  | { at: "partial"; line: string; signatures: string[]; rest: RemoveRest };

export function VaultFundsSheet({
  mode,
  view,
  pool,
  onClose,
  onDone,
}: {
  mode: FundsMode;
  view: VaultView;
  pool: PoolOption;
  onClose(): void;
  /** After a move landed: the screen reads the vault again. */
  onDone(): void;
}) {
  const wallet = usePhantom();
  const owner = wallet.publicKey;
  const isOwner = owner?.toBase58() === view.owner;
  const open = view.positionOpen !== false;
  const [amounts, setAmounts] = useState<[number, number]>([0, 0]);
  const [invalid, setInvalid] = useState<[boolean, boolean]>([false, false]);
  const [balances, setBalances] = useState<[number, number] | null>(null);
  const [share, setShare] = useState<number>(5_000);
  const [phase, setPhase] = useState<Phase>({ at: "idle" });
  // A Remove left half done (this sheet closed, or the page reloaded) comes back as its second step.
  useEffect(() => {
    if (mode !== "remove") return;
    const rest = loadRest(view.id);
    if (rest) {
      setShare(rest.share);
      setPhase({ at: "partial", line: LEFT_OVER, signatures: [], rest });
    }
  }, [mode, view.id]);
  const busy = phase.at === "signing";
  /** Inputs stay as they were once a move went out: what the done or partial line describes. */
  const locked = busy || phase.at === "done" || phase.at === "partial";

  const { token0, token1 } = pool;
  // The add reads the wallet's devnet balances, as the new-vault deposit card does (DES-992).
  useEffect(() => {
    if (mode !== "add" || !owner || !isOwner) return;
    let live = true;
    walletBalances(wallet.connection, owner, { token0, token1 }, DEPOSIT_SOL_RESERVE)
      .then((b) => live && setBalances(b))
      .catch(() => live && setBalances(null));
    return () => {
      live = false;
    };
    // Keyed on the symbols, not `pool`: the screen builds that object again on every render.
  }, [mode, owner, isOwner, wallet.connection, token0, token1]);

  const over = balances !== null && (amounts[0] > balances[0] + 1e-12 || amounts[1] > balances[1] + 1e-12);
  const canGo =
    isOwner &&
    !locked &&
    Boolean(wallet.sendTransaction) &&
    (mode === "add"
      ? (amounts[0] > 0 || amounts[1] > 0) && !invalid[0] && !invalid[1] && !over
      : mode === "collect"
        ? open
        : share > 0);

  const go = async () => {
    if (!owner || !wallet.sendTransaction) return;
    const sendTransaction = wallet.sendTransaction;
    const vault = new PublicKey(view.id);
    const send: OwnerSend = (ixs, signers) =>
      sendVaultTransaction({ connection: wallet.connection, owner, sendTransaction }, ixs, signers);
    const earlier = phase.at === "partial" ? phase : null;
    if (!earlier) setSentFrom(view.valueUsd);
    setPhase({ at: "signing", line: earlier ? "Send the rest · confirm in Phantom…" : "Confirm in Phantom…" });
    try {
      let result: FundsResult;
      if (earlier) result = await runWithdraw(wallet.connection, vault, owner, earlier.rest, send);
      else if (mode === "add")
        result = await runAdd(wallet.connection, vault, owner, amounts, send, [pool.token0, pool.token1]);
      else if (mode === "collect") result = await runCollect(wallet.connection, vault, owner, send);
      else
        result = await runRemove(wallet.connection, vault, owner, share, send, (step, of) =>
          setPhase({
            at: "signing",
            line:
              of === 1
                ? "Confirm in Phantom…"
                : step === 1
                  ? "Step 1 of 2 · close the position and reopen what stays. Confirm in Phantom…"
                  : "Step 2 of 2 · send the tokens to your wallet. Confirm in Phantom…",
          }),
        );
      if (result === "rejected") {
        setPhase(earlier ?? { at: "idle" });
        return;
      }
      const signatures = [...(earlier?.signatures ?? []), ...result.signatures];
      if (result.complete) {
        if (mode === "remove") saveRest(view.id, null);
        // A resume that found nothing left to send sent nothing: say so, not "sent".
        const sent = earlier && result.signatures.length === 0 ? 0 : signatures.length;
        setPhase({ at: "done", line: doneNote(mode, share, sent, open), signatures });
      } else {
        saveRest(view.id, result.rest);
        setPhase({ at: "partial", line: partialNote(result.error), signatures, rest: result.rest });
      }
      onDone();
    } catch (error) {
      const line =
        error instanceof VaultTxError
          ? error.message
          : error instanceof Error
            ? error.message
            : "The transaction didn’t go through.";
      // A failed "send the rest" leaves the rest to send: the button stays.
      if (earlier) setPhase({ ...earlier, line: `${line} Nothing was sent.` });
      else setPhase({ at: "error", line });
    }
  };

  // Frozen once the move went out: the view reloads after it, and the line should still say what was sent.
  const [sentFrom, setSentFrom] = useState<number | null>(null);
  const removeUsd = ((locked && sentFrom !== null ? sentFrom : view.valueUsd) * share) / ALL;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the backdrop closes the sheet; the Close button is the keyboard path
    // biome-ignore lint/a11y/useKeyWithClickEvents: the Close button is the keyboard path
    <div className="tier-bg" onClick={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="tsheet" role="dialog" aria-label={TITLE[mode]} data-testid="funds-sheet">
        <div className="hdr">
          <b style={{ fontSize: 18 }}>{TITLE[mode]}</b>
          <span className="pill grey num">
            {pool.token0}/{pool.token1} · Devnet
          </span>
        </div>

        {!owner ? (
          <div className="note">
            Connect the vault owner’s Phantom wallet to {mode === "add" ? "add to" : "take from"} this vault.
            <div style={{ marginTop: 10 }}>
              <button type="button" className="btn primary sm" onClick={wallet.connect}>
                Connect Phantom
              </button>
            </div>
          </div>
        ) : !isOwner ? (
          <div className="note" data-testid="funds-not-owner">
            Only the vault’s owner ({shortAddress(view.owner)}) can do this. The connected wallet is{" "}
            {shortAddress(owner.toBase58())}.
          </div>
        ) : mode === "add" ? (
          <>
            {[0, 1].map((i) => (
              <AmountInput
                key={i}
                symbol={i === 0 ? pool.token0 : pool.token1}
                amount={amounts[i] ?? 0}
                decimals={i === 0 ? pool.amountDecimals : 2}
                usdValue={i === 0 ? amounts[0] * view.price : amounts[1]}
                balance={balances ? (balances[i] ?? 0) : null}
                locked={locked}
                onValid={(ok) => setInvalid((v) => (i === 0 ? [!ok, v[1]] : [v[0], !ok]))}
                onAmount={(n) => setAmounts((a) => (i === 0 ? [n, a[1]] : [a[0], n]))}
              />
            ))}
            <span className="note">
              {open
                ? "Goes into the current range in one signature. Whatever doesn’t fit the range’s mix waits in the vault for the council."
                : "No position is open, so the tokens wait in the vault for the council’s next meeting."}
              {over && " · More than the wallet holds."}
            </span>
          </>
        ) : mode === "remove" ? (
          <>
            <div className="seg" role="radiogroup" aria-label="How much to remove">
              {SHARES.map(([bps, label]) => (
                // biome-ignore lint/a11y/useSemanticElements: segmented control styled as buttons
                <button
                  key={bps}
                  type="button"
                  role="radio"
                  aria-checked={share === bps}
                  className={share === bps ? "on" : ""}
                  disabled={locked}
                  onClick={() => setShare(bps)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="num" style={{ fontSize: 15, fontWeight: 700 }}>
              About {usd(removeUsd)} to your wallet
            </div>
            {view.holdings.jitoSol > 0 && (
              <span className="note">
                The LST job’s JitoSOL leaves in the same share, as JitoSOL: it isn’t unstaked to SOL.
              </span>
            )}
            <span className="note">
              {open
                ? `Two signatures: the first closes the position${share < ALL ? " and reopens the part that stays in the same range" : ""}, the second sends ${share < ALL ? "that share of" : "every"} ${pool.token0} and ${pool.token1} to your wallet. Fees the close collects come out with it.`
                : `One signature: ${share < ALL ? "that share of" : "every"} idle ${pool.token0} and ${pool.token1} goes to your wallet.`}
            </span>
          </>
        ) : open ? (
          <span className="note">
            One signature closes the position, which takes the fees it has not yet collected into the vault, and opens
            the same range again. The fees then wait in the vault as idle {pool.token0} and {pool.token1}; Remove sends
            them to your wallet.
          </span>
        ) : (
          <span className="note">No position is open, so there are no fees to collect.</span>
        )}

        {isOwner && open && (mode === "collect" || (mode === "remove" && share < ALL)) && (
          <span className="note" style={{ color: "var(--dim)" }}>
            Reopening a range restarts the LP job’s cooldown. The new position’s accounts take a little SOL from your
            wallet (about 0.002 SOL on devnet today); most of it comes back when the position closes.
          </span>
        )}

        {phase.at === "done" || phase.at === "partial" ? (
          <div className="note" data-testid={phase.at === "done" ? "funds-done" : "funds-partial"}>
            {phase.line}
            {phase.signatures.map((sig) => (
              <div key={sig}>
                <a href={explorerTx(sig, ENDPOINT)} target="_blank" rel="noreferrer">
                  {shortAddress(sig)} on Solana Explorer
                </a>
              </div>
            ))}
          </div>
        ) : (
          phase.at !== "idle" && (
            <span
              className={phase.at === "error" ? "pill coral" : "note"}
              data-testid="funds-phase"
              style={phase.at === "error" ? { height: "auto", whiteSpace: "normal" } : undefined}
            >
              {phase.line}
            </span>
          )
        )}

        <div className="acts" style={{ display: "flex", gap: 10 }}>
          <button type="button" className="btn sm ghost" onClick={onClose} disabled={busy}>
            Close
          </button>
          {isOwner && phase.at === "partial" && (
            <>
              <button
                type="button"
                className="btn sm ghost"
                title="Forget this step: the tokens stay in the vault, and a new Remove starts over"
                onClick={() => {
                  saveRest(view.id, null);
                  setPhase({ at: "idle" });
                }}
              >
                Discard
              </button>
              <button type="button" className="btn primary sm" disabled={!wallet.sendTransaction} onClick={go}>
                Send the rest
              </button>
            </>
          )}
          {isOwner && phase.at !== "done" && phase.at !== "partial" && (
            <button type="button" className="btn primary sm" disabled={!canGo} onClick={go}>
              {mode === "add" ? "Add" : mode === "collect" ? "Collect" : share === ALL ? "Remove all" : "Remove"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** What the sheet says once the move landed, above its explorer links. */
export function doneNote(mode: FundsMode, share: number, signatures: number, open: boolean): string {
  if (mode === "add")
    return open
      ? "Added to the vault and its range. The vault card updates with the agent’s next read."
      : "Added to the vault. The tokens wait for the council’s next meeting.";
  if (mode === "collect") return "Fees collected into the vault, and the range reopened.";
  const what = share >= ALL ? "Everything" : `${share / 100}%`;
  return signatures === 0
    ? "Nothing was left to send."
    : `${what} sent to your wallet${signatures > 1 ? " in two transactions" : ""}.`;
}

/**
 * What the sheet says when a Remove's first step landed and its second didn't: the tokens wait idle in the vault, and
 * Send the rest sends them (a new Remove would close the position again and take a share of what stayed).
 */
export function partialNote(error?: string): string {
  const why = error ? `The second step failed (${error}).` : "The second signature was turned down.";
  return `The position closed, but the tokens didn’t leave yet. ${why} They wait in the vault: Send the rest sends them, without closing anything again.`;
}
