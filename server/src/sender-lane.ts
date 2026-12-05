/**
 * One transaction at a time per sending address and chain, across the whole server.
 *
 * The replayer and the scorer may run on the same key (the team's testnet key, see README "Deploy to the VM"), and each
 * takes its nonce from the node when it prepares a transaction. Two sends at once from the same address would take the
 * same nonce: one is refused, or replaces the other. Every send from a server key holds this lane from preparing the
 * transaction until its receipt (or its failure), so the next one prepares with the nonce after it.
 *
 * Not re-entrant: a run must not ask for the lane of its own address and chain again.
 */
const lanes = new Map<string, Promise<void>>();

export function inSenderLane<T>(chainId: number, address: string, run: () => Promise<T>): Promise<T> {
  const key = `${chainId}:${address.toLowerCase()}`;
  const previous = lanes.get(key) ?? Promise.resolve();
  const next = previous.then(run);
  const done = next.then(
    () => undefined,
    () => undefined,
  );
  lanes.set(key, done);
  // The last one out removes the key, so the map does not keep a promise per address forever.
  void done.then(() => {
    if (lanes.get(key) === done) lanes.delete(key);
  });
  return next;
}
