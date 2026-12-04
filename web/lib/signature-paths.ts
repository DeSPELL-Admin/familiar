/**
 * Which server path a page call to `/api/signatures/...` reaches (DES-829). Only these go through, so the page cannot
 * reach any other server route from here:
 *
 *   GET  /api/signatures?chain&vault   one vault's requests (both are required)
 *   GET  /api/signatures/:id           one request
 *   POST /api/signatures/:id           {"signature"}: the owner's EIP-712 signature
 *   POST /api/signatures/:id/reject    the owner rejects it
 *   GET  /api/signatures/:id/fit       "Shrink to fit" preview
 *   POST /api/signatures/:id/fit       {"to"}: the owner takes the shrunk move
 */
const ID = /^sig_[0-9a-f-]{36}$/;
/** A Map, not an object: an action named like a prototype key ("constructor") must miss, not throw. */
const ACTIONS = new Map<string, readonly ("GET" | "POST")[]>([
  ["reject", ["POST"]],
  ["fit", ["GET", "POST"]],
]);

export function signatureTarget(
  method: "GET" | "POST",
  path: readonly string[],
  search: URLSearchParams,
): string | null {
  const [id, action, ...rest] = path;
  if (rest.length > 0) return null;
  if (id === undefined) {
    // One vault's requests only: the page never needs every vault's.
    const chain = search.get("chain");
    const vault = search.get("vault");
    if (method !== "GET" || !chain || !vault) return null;
    return `/signatures?${new URLSearchParams({ chain, vault })}`;
  }
  if (!ID.test(id)) return null;
  if (action === undefined) return `/signatures/${id}`;
  return ACTIONS.get(action)?.includes(method) ? `/signatures/${id}/${action}` : null;
}
