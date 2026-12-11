"use client";

import Link from "next/link";
import type { VaultView } from "../lib/api-types.ts";
import { useOwnerVaults } from "../lib/owner-vaults.ts";
import { poolById } from "../lib/pools.ts";
import { DEMO_VAULTS } from "../lib/vault-demo.ts";
import type { StoredVault } from "../lib/vault-store.ts";
import { shortAddress, usePhantom } from "../lib/wallet.tsx";
import { BrandMark } from "./brand-mark.tsx";
import { Icon, Pips } from "./icons.tsx";
import { PairIcon, SolanaLogo } from "./tokens.tsx";

/**
 * Left column: brand, New vault, the owner's vaults, Phantom. On the vault screens (`demo`) the two demo vaults are
 * listed too, after any this browser set up on the same pool; `active` is the open vault's id or pool. `latest` is the
 * open vault's latest read on its own screen: its row shows the same tiers as the vault panel (DES-1036).
 */
export function Side({
  active,
  demo = false,
  latest,
}: {
  active: "new" | string | null;
  demo?: boolean;
  latest?: VaultView | null;
}) {
  const wallet = usePhantom();
  const connected = wallet.status === "connected";
  // This browser's vaults and the wallet's vaults on chain, wherever they were made (DES-1026).
  const { vaults: stored } = useOwnerVaults(wallet.address, wallet.connection, latest);
  const vaults: StoredVault[] = demo ? withDemo(stored, wallet.address ?? "") : stored;

  return (
    <aside className="side">
      <Link className="brand" href="/">
        <BrandMark size={30} />
        <span className="word">Familiar</span>
      </Link>
      <Link className={`newv${active === "new" ? " on" : ""}${connected ? "" : " dis"}`} href="/new">
        <Icon.plus />
        New vault
      </Link>
      <h6>My vaults</h6>
      <div className="vlist">
        {!connected && !demo ? (
          <div className="vempty">Connect a wallet to see your vaults</div>
        ) : vaults.length === 0 ? (
          <div className="vempty">No vaults yet</div>
        ) : (
          vaults.map((v) => {
            const pool = poolById(v.poolId);
            const body = (
              <>
                <PairIcon token0={pool.token0} token1={pool.token1} size={26} />
                <span style={{ minWidth: 0 }}>
                  <div className="t">
                    {pool.token0} / {pool.token1}
                  </div>
                  <div className="s">
                    {v.pendingSignatures > 0 ? (
                      <>
                        <i className="dot" />
                        {v.pendingSignatures} to sign
                      </>
                    ) : (
                      <>
                        <Pips n={v.tiers.lp} cap={v.caps.lp} />
                        <span className="num">Tier {v.tiers.lp}</span>
                      </>
                    )}
                  </div>
                </span>
              </>
            );
            // A real vault opens its own screen (read from the agent); a simulated one the pool's demo screen.
            const href = v.simulated ? pool.vaultPath : `/vaults/${v.id}`;
            return href ? (
              <Link
                key={v.id}
                className={`vitem${active === v.id || (demo && active === v.poolId && isFirstOnPool(vaults, v)) ? " on" : ""}`}
                href={href}
              >
                {body}
              </Link>
            ) : (
              <div key={v.id} className="vitem" title="The vault screen comes next">
                {body}
              </div>
            );
          })
        )}
      </div>
      {connected && wallet.address ? (
        <div className="wallet">
          <span className="wic">
            <Icon.wallet />
          </span>
          <span>
            <div className="a">{shortAddress(wallet.address)}</div>
            <div className="s">
              Phantom
              <span className="wch">
                <SolanaLogo size={12} />
                Solana Devnet
              </span>
            </div>
          </span>
        </div>
      ) : (
        <button
          type="button"
          className="wallet off"
          aria-label="Connect Phantom"
          disabled={wallet.status === "connecting"}
          onClick={wallet.connect}
        >
          <span className="wic">
            <Icon.wallet />
          </span>
          <span className="lbl">
            <div style={{ fontWeight: 700 }}>{wallet.status === "connecting" ? "Connecting…" : "Connect Phantom"}</div>
            <div className="s">Not connected</div>
          </span>
        </button>
      )}
    </aside>
  );
}

/** The owner's stored vaults, then a demo vault for each pool none of them uses. */
function withDemo(stored: StoredVault[], owner: string): StoredVault[] {
  const pools = new Set(stored.map((v) => v.poolId));
  const extra = DEMO_VAULTS.filter((d) => !pools.has(d.poolId)).map(
    (d): StoredVault => ({ ...d.summary, owner, poolId: d.poolId, caps: d.caps, simulated: true, createdAt: "" }),
  );
  return [...stored, ...extra];
}

function isFirstOnPool(list: StoredVault[], v: StoredVault): boolean {
  return list.find((x) => x.poolId === v.poolId) === v;
}
