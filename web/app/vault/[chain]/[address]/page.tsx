import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { CouncilScreen } from "../../../../components/council-screen.tsx";
import { watchedVault, watchId } from "../../../../lib/watch-vault.ts";

export const metadata: Metadata = { title: "Vault · Familiar" };

/** A vault on chain anyone can watch, read only, at an address they can share (DES-879). */
export default async function WatchedVaultPage({ params }: { params: Promise<{ chain: string; address: string }> }) {
  const { chain, address } = await params;
  const watched = watchedVault(chain, address);
  if (!watched) notFound();
  return <CouncilScreen id={watchId(watched.chain, watched.vault)} />;
}
