import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { DemoRecordScreen, LiveRecordScreen } from "../../../../components/record-screen.tsx";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  return {
    title: id === "sol-usdc" ? "SOL / USDC track record · Familiar on Solana" : "Track record · Familiar on Solana",
  };
}

/**
 * A vault's track record. SOL/USDC is the design's demo week (every number tagged Demo); any other id is a vault
 * account address, read from the agent API (GET /vaults/:v and /vaults/:v/record through /api/agent).
 */
export default async function RecordPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (id === "sol-usdc") return <DemoRecordScreen />;
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(id)) return <LiveRecordScreen id={id} />;
  notFound();
}
