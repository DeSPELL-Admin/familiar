import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { CouncilScreen } from "../../../components/council-screen.tsx";
import { isScene } from "../../../components/council-script.tsx";
import { LiveVaultScreen } from "../../../components/live-vault-screen.tsx";
import { SignScreen } from "../../../components/sign-screen.tsx";

const TITLES: Record<string, string> = {
  "sol-usdc": "SOL / USDC vault · Familiar on Solana",
  "jup-usdc": "JUP / USDC vault · Familiar on Solana",
};

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  return { title: TITLES[id] ?? "Vault · Familiar on Solana" };
}

/**
 * A vault: SOL/USDC plays the council (`?scene=` picks an exception scene: hedge-up, safety, stale, drift, fail,
 * funding, depeg); JUP/USDC is the request waiting for the owner's signature (`?expire=` sets the seconds left).
 * `?fast=1` plays the typing quickly (screenshots and tests). Any other id is a vault account address: its screen reads
 * the agent API (components/live-vault-screen.tsx).
 */
export default async function VaultPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ fast?: string; scene?: string; expire?: string }>;
}) {
  const [{ id }, q] = await Promise.all([params, searchParams]);
  const speed = q.fast === "1" ? 8 : 1;
  if (id === "sol-usdc")
    return <CouncilScreen key={q.scene ?? ""} scene={isScene(q.scene) ? q.scene : null} speed={speed} />;
  if (id === "jup-usdc") {
    const n = Number(q.expire);
    return <SignScreen speed={speed} expireIn={Number.isFinite(n) && n >= 0 && q.expire ? Math.floor(n) : null} />;
  }
  // Any other id is a real vault's account address, read from the agent API.
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(id)) return <LiveVaultScreen id={id} />;
  notFound();
}
