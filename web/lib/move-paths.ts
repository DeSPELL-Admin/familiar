/**
 * Which server path a page call to `/api/moves/...` reaches ("Adjust the range"). Only these go through:
 *
 *   GET  /api/moves/plan?chain&vault[&tickLower&tickUpper]   what moving to the owner's range takes
 *   POST /api/moves                                          {"chain","vault","to"}: move it, or ask the owner to sign
 */
const TICK = /^-?\d{1,7}$/;

export function moveTarget(method: "GET" | "POST", path: readonly string[], search: URLSearchParams): string | null {
  if (path.length === 0) return method === "POST" ? "/moves" : null;
  if (path.length !== 1 || path[0] !== "plan" || method !== "GET") return null;
  const chain = search.get("chain");
  const vault = search.get("vault");
  if (!chain || !vault) return null;
  const lower = search.get("tickLower");
  const upper = search.get("tickUpper");
  // Both edges or neither (the range the vault has now); whole ticks only, as the server reads them.
  if ((lower === null) !== (upper === null)) return null;
  const params = new URLSearchParams({ chain, vault });
  if (lower !== null && upper !== null) {
    if (!(TICK.test(lower) && TICK.test(upper))) return null;
    params.set("tickLower", lower);
    params.set("tickUpper", upper);
  }
  return `/moves/plan?${params}`;
}
