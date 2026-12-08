// Copies the IDL and its TypeScript type from Anchor's build output into client/idl, where the package exports them.
// Run by `pnpm idl` after `anchor build`.
import { copyFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const copies = [
  ["target/idl/familiar_vault.json", "client/idl/familiar_vault.json"],
  ["target/types/familiar_vault.ts", "client/idl/familiar_vault.ts"],
  ["target/types/familiar_vault_errors.ts", "client/idl/familiar_vault_errors.ts"],
];
for (const [from, to] of copies) {
  const source = join(root, from);
  if (!existsSync(source)) {
    console.error(`missing ${from}: run anchor build first`);
    process.exit(1);
  }
  copyFileSync(source, join(root, to));
  console.log(`${from} -> ${to}`);
}
