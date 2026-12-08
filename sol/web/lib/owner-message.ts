/**
 * The message the owner signs in Phantom before the agent's writes (open a meeting, answer a signature request), shared
 * by the page (lib/owner-sign.ts) and the Next server's check (lib/owner-check.ts). The path and the body's hash bind
 * the signature to that one write.
 */

export const OWNER_HEADER = "x-familiar-owner";
export const SIGNED_AT_HEADER = "x-familiar-signed-at";
export const SIGNATURE_HEADER = "x-familiar-signature";

export function ownerMessage(path: string, bodyHashHex: string, signedAt: string): string {
  return `Familiar: I own this vault and send this request.\n\nRequest: POST ${path}\nBody SHA-256: ${bodyHashHex}\nSigned at: ${signedAt}`;
}
