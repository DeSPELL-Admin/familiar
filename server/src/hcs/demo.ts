/**
 * Writes council decisions (two moves, compressed, and a hold summary) and tier changes to the HCS topic, then reads the
 * topic back from the Mirror Node, joins the chunks and checks every entry came back byte for byte. The meetings are the council demo's (scripted model, fake
 * chain); the HCS writes and reads are real on Hedera testnet with `--live`.
 *
 *   pnpm --filter @familiar/server hcs:demo [out-dir]               # in memory, no key, nothing sent
 *   HEDERA_TOPIC_ID=0.0.x HEDERA_ACCOUNT_ID=0.0.y node --env-file=<team key file> scripts/with-key.mjs -- \
 *     node server/src/hcs/demo.ts --live [out-dir]                  # Hedera testnet
 */
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  decisionEntry,
  type HcsEntry,
  hashscanTopicUrl,
  holdEntry,
  type MeetingRecord,
  tierChangeEntry,
} from "@familiar/shared";
import { Council } from "../agents/council.ts";
import { demoModel } from "../agents/fake.ts";
import { NOW, smallGain, staleReference, trendMove } from "../agents/scenarios.ts";
import { describeEntry } from "./describe.ts";
import { hcsLogFromEnv, loadHcsSettings, topicReader } from "./index.ts";
import { HcsLog } from "./log.ts";
import { MemoryTopic } from "./memory.ts";
import { MirrorTopicReader } from "./mirror.ts";

const live = process.argv.includes("--live");
const outArg = process.argv.slice(2).find((a) => !a.startsWith("--"));
const out = resolve(outArg ?? join(tmpdir(), "familiar-hcs-demo"));
await mkdir(out, { recursive: true });

let log: HcsLog;
let reader: MirrorTopicReader;
let close = () => {};
if (live) {
  const settings = loadHcsSettings();
  if (!settings) {
    console.error("hcs:demo --live: set HEDERA_TOPIC_ID and HEDERA_ACCOUNT_ID, and pass the key through with-key");
    process.exit(2);
  }
  log = hcsLogFromEnv(settings);
  reader = topicReader(settings);
  // Start after what is already on the topic, so the check below only sees this run's entries.
  await reader.catchUp();
  close = () => log.close();
} else {
  const topic = new MemoryTopic();
  log = new HcsLog({ topicId: "0.0.7001", submitter: topic });
  reader = new MirrorTopicReader({
    mirrorUrl: "https://mirror.memory",
    topicId: "0.0.7001",
    payer: topic.payer,
    fetch: topic.fetch,
  });
}

async function meeting(make: typeof trendMove): Promise<MeetingRecord> {
  const s = make();
  const council = new Council({ ports: s.world.ports(), model: demoModel(), now: () => NOW });
  await council.meet(s.request);
  const record = s.world.logged.at(-1);
  if (!record) throw new Error(`${s.name}: the council logged nothing`);
  return record;
}

try {
  const unichain = await meeting(trendMove);
  const hedera = await meeting(staleReference);
  const held = await meeting(smallGain);
  const at = new Date().toISOString();
  const sent: HcsEntry[] = [
    decisionEntry(unichain),
    decisionEntry(hedera),
    holdEntry(held),
    tierChangeEntry({
      chain: unichain.chain,
      vault: unichain.vault,
      from: 3,
      to: 2,
      by: "scorer",
      reason: "Demo: the scored decisions did worse than holding, so the scorer lowered the tier",
      meetings: [unichain.id],
      txHash: null,
      at,
    }),
    tierChangeEntry({
      chain: unichain.chain,
      vault: unichain.vault,
      from: 2,
      to: 3,
      by: "owner",
      reason: "Demo: the owner signed a raise back to Tier 3",
      meetings: [],
      txHash: null,
      at: new Date(Date.parse(at) + 1000).toISOString(),
    }),
  ];
  for (const entry of sent) {
    const { ref, submitted } = await log.write(entry);
    console.log(`sent ${entry.kind} ${entry.id}: ${ref} tx ${submitted.transactionId}`);
  }
  await writeFile(join(out, "sent.json"), `${JSON.stringify(sent, null, 2)}\n`);

  // Mirror Node lags consensus by a few seconds.
  const deadline = Date.now() + 90_000;
  const read = [] as Awaited<ReturnType<MirrorTopicReader["poll"]>>;
  while (read.length < sent.length && Date.now() < deadline) {
    read.push(...(await reader.poll()));
    if (read.length < sent.length) await new Promise((r) => setTimeout(r, 3000));
  }
  await writeFile(join(out, "read.json"), `${JSON.stringify(read, null, 2)}\n`);

  console.log(
    `\nread back from ${live ? "the Mirror Node" : "the in-memory mirror"}: ${read.length} of ${sent.length}`,
  );
  let ok = read.length === sent.length;
  for (const entry of sent) {
    const got = read.find((e) => e.entry.kind === entry.kind && e.entry.id === entry.id);
    const same = got !== undefined && isDeepStrictEqual(got.entry, entry);
    ok &&= same;
    console.log(`\n${same ? "MATCH" : "MISMATCH"} ${entry.kind} ${entry.id}`);
    if (got) console.log(describeEntry(got));
  }
  const vault = reader.vault(unichain.chain, unichain.vault);
  console.log(
    `\nscorecard data for ${unichain.vault} on ${unichain.chain}: ${vault.decisions.length} decision(s), ${vault.holds.length} hold summary(ies), tier changes ${vault.tierChanges.map((t) => `${t.entry.change.from}->${t.entry.change.to} by ${t.entry.change.by}`).join(", ")}`,
  );
  console.log(`reader status ${JSON.stringify(reader.status())}`);
  if (live) console.log(hashscanTopicUrl(reader.topicId));
  console.log(`wrote ${out}/sent.json and read.json`);
  if (!ok) process.exitCode = 1;
} finally {
  close();
}
