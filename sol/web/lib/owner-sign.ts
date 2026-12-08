import bs58 from "bs58";
import { OWNER_HEADER, ownerMessage, SIGNATURE_HEADER, SIGNED_AT_HEADER } from "./owner-message.ts";

/**
 * POSTs one of the agent's writes through this site's proxy, signed by the owner in Phantom (the server checks it,
 * lib/owner-check.ts). `path` is the agent path ("/signatures/<id>"); the page calls `/api/agent<path>`.
 */
export async function ownerPost(
  path: string,
  body: unknown,
  owner: string,
  signMessage: (message: Uint8Array) => Promise<Uint8Array>,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const text = JSON.stringify(body);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const signedAt = new Date().toISOString();
  const signature = await signMessage(new TextEncoder().encode(ownerMessage(path, hex, signedAt)));
  return fetchImpl(`/api/agent${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [OWNER_HEADER]: owner,
      [SIGNED_AT_HEADER]: signedAt,
      [SIGNATURE_HEADER]: bs58.encode(signature),
    },
    body: text,
  });
}
