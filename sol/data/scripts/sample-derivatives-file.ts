import { homedir } from "node:os";
import { join } from "node:path";

/** Where the sampler keeps its samples unless told otherwise: outside the repo, so checkouts can come and go. */
export const DEFAULT_SAMPLES_FILE = join(homedir(), ".familiar", "sol-data", "derivatives-samples.jsonl");
