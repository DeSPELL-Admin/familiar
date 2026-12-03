/**
 * Runs the council on the fixed scenarios with the scripted model and a fake chain, and writes one HTML page per
 * meeting (plus the JSON record) so the meetings can be read by eye:
 *
 *   pnpm --filter @familiar/server council:demo [out-dir]
 */
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { MeetingRecord } from "@familiar/shared";
import { Council } from "./council.ts";
import { demoModel, type FakeWorld } from "./fake.ts";
import { renderIndexHtml, renderMeetingHtml } from "./render.ts";
import { buildWorld, NOW, request, SCENARIOS, SECOND_VAULT, VAULT, WIDTH } from "./scenarios.ts";

const out = resolve(process.argv[2] ?? join(tmpdir(), "familiar-council-demo"));
await mkdir(out, { recursive: true });
const index: { file: string; title: string; summary: string }[] = [];

async function write(name: string, title: string, world: FakeWorld, record: MeetingRecord) {
  const signature = world.signatures.findLast((s) => s.meetingId === record.id) ?? null;
  const executed = world.executed.find((e) => e.decision.meetingId === record.id);
  const html = renderMeetingHtml(record, {
    title,
    signature,
    txHash: executed ? `0x${record.id.replace(/-/g, "").padEnd(64, "0")}` : null,
  });
  await writeFile(join(out, `${name}.html`), html);
  await writeFile(join(out, `${name}.json`), `${JSON.stringify(record, null, 2)}\n`);
  const d = record.decision;
  const summary = `${d.action}${d.action === "move" ? ` → ${d.route}` : ""} · candidate ${d.candidate} · ${record.toolCalls.length} tool calls · Nyx ${record.nyx.verdict}`;
  index.push({ file: `${name}.html`, title, summary });
  console.log(`${name.padEnd(16)} ${summary}`);
}

for (const make of SCENARIOS) {
  const s = make();
  const council = new Council({ ports: s.world.ports(), model: demoModel(), now: () => NOW });
  await write(s.name, s.title, s.world, await council.meet(s.request));
}

// Two vaults on one pool and snapshot: Lumen's analysis runs once and the second meeting reuses it.
{
  const { world, poolId } = buildWorld({ dayChange: 0.045 }, { tier: 3, center: 2870 });
  world.addVault({
    chain: "unichain-sepolia",
    poolId,
    address: SECOND_VAULT,
    tier: 3,
    center: 2800,
    widthTicks: WIDTH,
    valueUsd: 4000,
  });
  const model = demoModel();
  const council = new Council({ ports: world.ports(), model, now: () => NOW });
  const first = request(world, poolId);
  const [, second] = await Promise.all([council.meet(first), council.meet({ ...first, vault: SECOND_VAULT })]);
  const lumenCalls = model.calls.filter((c) => c.agent === "lumen").length;
  await write(
    "shared-analysis",
    `Shared analysis: second vault on the same snapshot (Lumen's model ran ${lumenCalls}×)`,
    world,
    second,
  );

  // Chat: a question goes to Kit alone; "move now" opens a meeting; tier changes do not.
  const context = { snapshot: first.snapshot, preset: first.preset, widthTicks: first.widthTicks };
  const lines: string[] = [];
  for (const text of ["Why did you move?", "단계 내려", "지금 옮겨"]) {
    const before = model.calls.length;
    const result = await council.handleMessage({ chain: "unichain-sepolia", vault: VAULT, text, context });
    const agents = model.calls.slice(before).map((c) => c.agent);
    const said =
      result.kind === "action"
        ? `meeting ${result.meeting.id.slice(0, 8)} (${result.meeting.decision.action})`
        : result.reply.text;
    lines.push(`"${text}" → ${result.kind}; models asked: ${agents.join(", ") || "none"}; ${said}`);
  }
  await writeFile(join(out, "chat.txt"), `${lines.join("\n")}\n`);
  index.push({ file: "chat.txt", title: "Chat routing", summary: lines.join(" | ") });
  for (const line of lines) console.log(`chat             ${line}`);
}

await writeFile(join(out, "index.html"), renderIndexHtml(index));
console.log(`\nwrote ${join(out, "index.html")}`);
