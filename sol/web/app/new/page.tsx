import type { Metadata } from "next";
import { NewVaultFlow } from "../../components/new-vault-flow.tsx";

export const metadata: Metadata = { title: "New vault · Familiar on Solana" };

/**
 * `?fast=1` plays the council's typing quickly (screenshots and tests). With `SOL_AGENT_ADDRESS` set and the vault
 * program on the RPC's cluster, "Create vault" sends real devnet transactions from Phantom; otherwise it stays simulated.
 */
export default async function NewVaultPage({ searchParams }: { searchParams: Promise<{ fast?: string }> }) {
  const { fast } = await searchParams;
  // The agent's public key, read at request time so a deploy sets it without a rebuild (not a secret).
  const agentKey = process.env.SOL_AGENT_ADDRESS?.trim() || null;
  return <NewVaultFlow speed={fast === "1" ? 8 : 1} agentKey={agentKey} />;
}
