import type { Metadata } from "next";
import { VaultScreen } from "../../../components/vault-screen.tsx";

export const metadata: Metadata = { title: "Vault · Familiar" };

export default async function VaultPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <VaultScreen id={id} />;
}
