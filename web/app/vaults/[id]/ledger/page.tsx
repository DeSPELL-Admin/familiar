import type { Metadata } from "next";
import { LedgerScreen } from "../../../../components/ledger-screen.tsx";

export const metadata: Metadata = { title: "Track record · Familiar" };

export default async function LedgerPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <LedgerScreen id={id} />;
}
