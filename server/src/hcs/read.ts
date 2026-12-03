/**
 * Reads the HCS topic back from the Mirror Node, joins chunked entries and prints them (no key needed):
 *
 *   HEDERA_TOPIC_ID=0.0.x HEDERA_ACCOUNT_ID=0.0.y pnpm --filter @familiar/server hcs:read [--json out.json]
 */
import { writeFile } from "node:fs/promises";
import { describeEntry } from "./describe.ts";
import { loadHcsSettings, topicReader } from "./index.ts";

const settings = loadHcsSettings();
if (!settings) {
  console.error("hcs:read: set HEDERA_TOPIC_ID and HEDERA_ACCOUNT_ID");
  process.exit(2);
}
const reader = topicReader(settings);
const entries = await reader.catchUp();
for (const e of entries) console.log(describeEntry(e));
console.log(JSON.stringify(reader.status()));
const at = process.argv.indexOf("--json");
const out = at > 0 ? process.argv[at + 1] : undefined;
if (out) await writeFile(out, `${JSON.stringify(entries, null, 2)}\n`);
