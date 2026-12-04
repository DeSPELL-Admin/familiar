import type { Metadata } from "next";
import { CouncilScreen } from "../../../components/council-screen.tsx";

export const metadata: Metadata = { title: "Vault · Familiar" };

export default async function VaultPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <CouncilScreen id={id} />;
}
