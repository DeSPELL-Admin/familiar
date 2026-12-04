import {
  type CreatedVault,
  SessionChangedError,
  type StepResult,
  type VaultClient,
  type VaultDraft,
  WalletRejectedError,
} from "./vault-client.ts";

export type SessionCheck = "ok" | "account" | "chain";

export type SignOutcome =
  | { kind: "created"; vault: CreatedVault }
  | { kind: "rejected"; done: number }
  | { kind: "changed"; what: "account" | "chain" }
  | { kind: "failed"; done: number; error: unknown };

/** Steps finished so far: receipts are kept by step index, so count the unbroken run from the start. */
export function stepsDone(results: readonly (StepResult | undefined)[], total: number): number {
  let n = 0;
  while (n < total && results[n]) n++;
  return n;
}

/**
 * Runs the sign steps from where `results` left off, then finishes the vault.
 * `results` is the caller's and keeps every receipt across tries: a step that has a receipt is never asked again,
 * so a retry after a failure goes straight to the next step (or to finish once the deposit is in).
 * The account and chain are checked before every signature request; once the deposit has a receipt nothing is
 * asked again, because the deposit was sent from the owner and the vault is theirs.
 */
export async function runSigning(input: {
  client: VaultClient;
  draft: VaultDraft;
  results: (StepResult | undefined)[];
  check(): Promise<SessionCheck>;
  onProgress(done: number, busy: string | null): void;
}): Promise<SignOutcome> {
  const { client, draft, results } = input;
  const steps = client.steps(draft);
  try {
    for (let done = stepsDone(results, steps.length); done < steps.length; done = stepsDone(results, steps.length)) {
      const step = steps[done];
      if (!step) break;
      const now = await input.check();
      if (now !== "ok") return { kind: "changed", what: now };
      input.onProgress(done, "Confirm in MetaMask…");
      results[done] = await client.runStep(draft, step);
      input.onProgress(done + 1, null);
    }
    input.onProgress(steps.length, "Opening vault…");
    const vault = await client.finish(draft, results.slice(0, steps.length) as StepResult[]);
    return { kind: "created", vault };
  } catch (e) {
    const done = stepsDone(results, steps.length);
    if (e instanceof WalletRejectedError) return { kind: "rejected", done };
    if (e instanceof SessionChangedError) return { kind: "changed", what: e.what };
    return { kind: "failed", done, error: e };
  } finally {
    input.onProgress(stepsDone(results, steps.length), null);
  }
}
