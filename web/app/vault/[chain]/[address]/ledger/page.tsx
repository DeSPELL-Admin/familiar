import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { LedgerScreen } from "../../../../../components/ledger-screen.tsx";
import { watchedVault, watchId } from "../../../../../lib/watch-vault.ts";

export const metadata: Metadata = { title: "Track record · Familiar" };

/** The track record of a vault anyone can watch (DES-879). */
export default async function WatchedLedgerPage({ params }: { params: Promise<{ chain: string; address: string }> }) {
  const { chain, address } = await params;
  const watched = watchedVault(chain, address);
  if (!watched) notFound();
  return <LedgerScreen id={watchId(watched.chain, watched.vault)} />;
}
