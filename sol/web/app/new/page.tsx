import type { Metadata } from "next";
import { NewVaultFlow } from "../../components/new-vault-flow.tsx";

export const metadata: Metadata = { title: "New vault · Familiar on Solana" };

/** `?fast=1` plays the council's typing quickly (screenshots and tests). */
export default async function NewVaultPage({ searchParams }: { searchParams: Promise<{ fast?: string }> }) {
  const { fast } = await searchParams;
  return <NewVaultFlow speed={fast === "1" ? 8 : 1} />;
}
