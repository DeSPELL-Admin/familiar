"use client";

import type { ReactNode } from "react";
import type { ProgramErrorName, Stamp } from "../lib/api-types.ts";
import { usd } from "../lib/format.ts";
import { checkMove, type TierLimits } from "../lib/limits.ts";
import type { PoolOption } from "../lib/pools.ts";
import type { PriceRange } from "../lib/range.ts";
import { Icon } from "./icons.tsx";
import { RangeCard } from "./range-card.tsx";
import { SourceTag, Tool } from "./sources.tsx";
import { LimitRows } from "./vault-cards.tsx";

/**
 * A range move checked against the LP tier, in the same range card the setup uses: the old range dashed, the tier's
 * limits under it, and the line the vault program would answer if the agent sent it alone (a simulated transaction).
 *
 * - edit: the owner can drag it; "Sign in Phantom" when it is over the tier or narrower, "Do it · no signature" when not.
 * - done states lock the card and show what happened.
 */

export type MoveState = "edit" | "signed" | "alone" | "rejected" | "expired" | "cancelled";

export interface MoveCardProps {
  pool: PoolOption;
  prices: number[] | null;
  valueUsd: number;
  old: PriceRange;
  range: PriceRange;
  limits: TierLimits;
  /** "Tier 1" or "LP Tier 2": how the badge and the lines name the tier. */
  tierName: string;
  title: string;
  state: MoveState;
  /** The reference is stale: the program rejects any move the agent sends alone. */
  stale?: boolean;
  /** "Reject" on a council request, "Cancel" on the owner's own adjustment. */
  rejectLabel: string;
  /** Seconds until the request expires, or null when it doesn't. */
  secondsLeft?: number | null;
  stamp: Stamp;
  onChange(r: PriceRange): void;
  onSign(el: HTMLButtonElement): void;
  onAlone(): void;
  onReject(): void;
  onFit(): void;
  /** Shown once it's done: explorer and memo links. */
  done?: ReactNode;
}

const mmss = (n: number) => `${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`;

/** The program errors the agent would get sending this alone, and the reasons in words. */
export function rejectLine(
  c: ReturnType<typeof checkMove>,
  tierName: string,
  stale: boolean,
): { errors: ProgramErrorName[]; why: ReactNode[] } {
  if (stale) return { errors: ["StaleReference"], why: ["CoinGecko reference is 3 min old · limit 2 min"] };
  const why: ReactNode[] = [];
  if (c.size > c.sizeMax + 1e-9)
    why.push(
      <span key="size">
        swap <b>{usd(c.size, 0)}</b> &gt; {tierName} <b>{usd(c.sizeMax, 0)}</b>
      </span>,
    );
  else if (c.shift > c.shiftMax + 1e-9)
    why.push(
      <span key="shift">
        shift <b>{c.shift.toFixed(1)}×</b> &gt; {tierName} <b>{c.shiftMax}×</b>
      </span>,
    );
  if (c.narrower) why.push(<span key="width">range narrower than the owner set</span>);
  return { errors: c.errors, why };
}

export function MoveCard(p: MoveCardProps) {
  const c = checkMove(p.pool.price, p.valueUsd, p.old, p.range, p.limits);
  const alone = c.alone && !p.stale;
  const badge =
    p.state === "edit" ? (
      !c.moved ? (
        <span className="pill grey">No change</span>
      ) : alone ? (
        <span className="pill mint">Within {p.tierName}</span>
      ) : (
        <span className="pill amber">Needs your signature</span>
      )
    ) : p.state === "signed" ? (
      <span className="pill mint">
        <Icon.check />
        Signed · done
      </span>
    ) : p.state === "alone" ? (
      <span className="pill mint">
        <Icon.check />
        Done alone
      </span>
    ) : (
      <span className="pill grey">
        {p.state === "rejected" ? "Rejected · holding" : p.state === "expired" ? "Expired · holding" : "Cancelled"}
      </span>
    );
  const r = rejectLine(c, p.tierName, !!p.stale);

  const actions =
    p.state !== "edit" ? (
      p.done
    ) : (
      <>
        {c.moved &&
          (alone ? (
            <div className="simrow ok" data-testid="sim-line">
              <Tool name="simulate_move" />
              <span>
                Goes through alone: swap <b>{usd(c.size, 0)}</b> ≤ {p.tierName} <b>{usd(c.sizeMax, 0)}</b>, same width
              </span>
            </div>
          ) : (
            <div className="simrow" data-testid="sim-line">
              <Tool name="simulate_move" />
              <span>Without your signature the program rejects:</span>
              <code className="err">familiar_vault · {r.errors.join(" · ")}</code>
              <span>
                {r.why.map((w, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: fixed short list
                  <span key={i}>
                    {i > 0 && " · "}
                    {w}
                  </span>
                ))}
              </span>
            </div>
          ))}
        <div className="acts">
          {c.moved &&
            (alone ? (
              <button type="button" className="btn primary" onClick={p.onAlone}>
                <Icon.check />
                Do it · no signature
              </button>
            ) : (
              <>
                <button type="button" className="btn primary" onClick={(e) => p.onSign(e.currentTarget)}>
                  <Icon.lock />
                  Sign in Phantom
                </button>
                {!p.stale && (
                  <button type="button" className="btn" onClick={p.onFit}>
                    Shrink to fit
                  </button>
                )}
              </>
            ))}
          <button type="button" className="btn ghost" onClick={p.onReject}>
            {p.rejectLabel}
          </button>
          {p.secondsLeft != null && (
            <span className="cdw">
              <span>Expires in</span>
              <b className="cd" data-testid="countdown">
                {mmss(p.secondsLeft)}
              </b>
            </span>
          )}
        </div>
      </>
    );

  return (
    <div
      className={`sigwrap${p.state === "edit" ? "" : p.state === "signed" || p.state === "alone" ? " done" : " no"}`}
    >
      <RangeCard
        pool={p.pool}
        prices={p.prices}
        range={p.range}
        mode="custom"
        locked={p.state !== "edit"}
        onChange={(next) => p.onChange(next)}
        onUse={() => {}}
        title={p.title}
        badge={
          <>
            {badge}
            <SourceTag source="devnet" stamp={p.stamp} />
          </>
        }
        now={p.old}
        actions={actions}
        stamp={p.stamp}
      >
        <LimitRows check={c} waitLabel="Wait between" wait="passed" waitShare={1} />
      </RangeCard>
    </div>
  );
}
