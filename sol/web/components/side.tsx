"use client";

import Link from "next/link";
import { poolById } from "../lib/pools.ts";
import { useVaults } from "../lib/vault-store.ts";
import { shortAddress, usePhantom } from "../lib/wallet.tsx";
import { BrandMark } from "./brand-mark.tsx";
import { Icon, Pips } from "./icons.tsx";
import { PairIcon, SolanaLogo } from "./tokens.tsx";

/** Left column: brand, New vault, the owner's vaults, Phantom. */
export function Side({ active }: { active: "new" | string | null }) {
  const wallet = usePhantom();
  const connected = wallet.status === "connected";
  const vaults = useVaults(wallet.address);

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
            const body = (
              <>
                <PairIcon token0={pool.token0} token1={pool.token1} size={26} />
                <span style={{ minWidth: 0 }}>
                  <div className="t">
                    {pool.token0} / {pool.token1}
                  </div>
                  <div className="s">
                    <Pips n={v.tiers.lp} cap={v.caps.lp} />
                    <span className="num">Tier {v.tiers.lp}</span>
                  </div>
                </span>
              </>
            );
            return pool.vaultPath ? (
              <Link key={v.id} className={`vitem${active === v.id ? " on" : ""}`} href={pool.vaultPath}>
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
