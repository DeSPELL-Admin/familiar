import { StartScreen } from "../components/start-screen.tsx";

/** `?fast=1` plays the council's typing quickly (screenshots and tests). */
export default async function HomePage({ searchParams }: { searchParams: Promise<{ fast?: string }> }) {
  const { fast } = await searchParams;
  return <StartScreen speed={fast === "1" ? 8 : 1} />;
}
