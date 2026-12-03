import { CHAIN_KEYS, CHAINS } from "@familiar/shared";

export default function HomePage() {
  return (
    <main>
      <h1>Familiar</h1>
      <p>Chains: {CHAIN_KEYS.map((key) => CHAINS[key].name).join(" · ")}</p>
    </main>
  );
}
