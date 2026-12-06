"use client";

import { CHAINS } from "@familiar/shared";
import Link from "next/link";
import { poolById } from "../lib/pools.ts";
import { useChainTiers } from "../lib/use-chain-tiers.ts";
import { type StoredVault, useVaults } from "../lib/vault-store.ts";
import { shownTier } from "../lib/vault-tier.ts";
import { chainKeyOf, shortAddress, useWallet } from "../lib/wallet.tsx";
import { LIVE_VAULTS, watchedVault, watchId, watchPath } from "../lib/watch-vault.ts";
import { BrandMark } from "./brand-mark.tsx";
import { Icon, Pips } from "./icons.tsx";
import { ChainLogo, PairIcon } from "./tokens.tsx";

/** No wallet, no list to read tiers for (one array, so the reads do not restart on every render). */
const NO_VAULTS: readonly StoredVault[] = [];

/** Left column: brand, New vault, the user's vaults, wallet. */
export function Side({ active }: { active: "new" | string | null }) {
  const wallet = useWallet();
  const vaults = useVaults(wallet.account);
  // The tier the vault has now (the owner and the scorer change it), not the one it was made with.
  const connected = wallet.status === "connected";
  const tiers = useChainTiers(connected ? vaults : NO_VAULTS);
  const chain = chainKeyOf(wallet.chainId);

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
        {!connected ? (
          <div className="vempty">Connect a wallet to see your vaults</div>
        ) : vaults.length === 0 ? (
          <div className="vempty">No vaults yet</div>
        ) : (
          vaults.map((v) => {
            const pool = poolById(v.poolId);
            if (!pool) return null;
            const tier = shownTier(v, tiers[v.id]);
            return (
              <Link key={v.id} className={`vitem${active === v.id ? " on" : ""}`} href={`/vaults/${v.id}`}>
                <PairIcon token0={pool.token0} token1={pool.token1} chain={pool.chain} size={26} />
                <span style={{ minWidth: 0 }}>
                  <div className="t">
                    {pool.token0} / {pool.token1}
                  </div>
                  <div className="s">
                    <Pips n={tier} cap={v.preset} />
                    <span className="num">Tier {tier}</span>
                  </div>
                </span>
              </Link>
            );
          })
        )}
      </div>
      <h6>Live vaults · read only</h6>
      <div className="vlist">
        {LIVE_VAULTS.map((v) => {
          const w = watchedVault(v.chain, v.vault);
          if (!w) return null;
          const id = watchId(w.chain, w.vault);
          return (
            <Link key={id} className={`vitem${active === id ? " on" : ""}`} href={watchPath(w.chain, w.vault)}>
              <PairIcon token0={w.pool.token0} token1={w.pool.token1} chain={w.chain} size={26} />
              <span style={{ minWidth: 0 }}>
                <div className="t">
                  {w.pool.token0} / {w.pool.token1}
                </div>
                <div className="s mono">{shortAddress(w.vault)}</div>
              </span>
            </Link>
          );
        })}
      </div>
      {connected && wallet.account ? (
        <div className="wallet">
          <span className="wic">
            <Icon.wallet />
          </span>
          <span>
            <div className="a">{shortAddress(wallet.account)}</div>
            <div className="s">
              MetaMask
              {chain ? (
                <>
                  <ChainLogo chain={chain} size={12} />
                  {CHAINS[chain].name}
                </>
              ) : (
                <span>· other network</span>
              )}
            </div>
          </span>
        </div>
      ) : (
        <button
          type="button"
          className="wallet off"
          aria-label={wallet.status === "no-wallet" ? "Install MetaMask" : "Connect MetaMask"}
          onClick={() => void wallet.connect()}
        >
          <span className="wic">
            <Icon.wallet />
          </span>
          <span className="lbl">
            <div style={{ fontWeight: 700 }}>
              {wallet.status === "no-wallet" ? "Install MetaMask" : "Connect MetaMask"}
            </div>
            <div className="s">Not connected</div>
          </span>
        </button>
      )}
    </aside>
  );
}
