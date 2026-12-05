import {
  CHAIN_KEYS,
  type ChainKey,
  type Hex,
  isTier,
  OWNER_SESSION_HEADER,
  type TickRange,
  type Tier,
} from "@familiar/shared";

/**
 * The executor's signature requests (DES-829) as the card reads them. The server is the source
 * (`server/src/executor/executor.ts`, `SignatureRequestRecord`); this keeps only the fields the card prints or sends.
 */
export type SignatureStatus = "pending" | "sent" | "confirmed" | "reverted" | "expired" | "superseded" | "rejected";

/** One move as the card prints it: prices quote per base, money in the quote token. */
export interface MoveView {
  base: string;
  quote: string;
  price: number;
  from: { min: number; max: number };
  to: { min: number; max: number };
  swap: number;
  vault: number;
  swapMax: number;
  shareBps: number;
  limitBps: number;
  shift: number;
  shiftMax: number;
  cooldown: number;
  cooldownLeft: number;
  violation: { error: string; reason: string } | null;
}

/** EIP-712 typed data as `eth_signTypedData_v4` takes it (JSON-safe: big numbers are strings). */
export interface TypedDataJson {
  domain: { name: string; version: string; chainId: number; verifyingContract: Hex };
  types: Record<string, { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
}

export interface FitPlan {
  to: TickRange;
  view: MoveView;
}

export interface SignatureRequest {
  id: string;
  kind: "move" | "raise-tier";
  meetingId: string | null;
  chain: ChainKey;
  chainId: number;
  vault: Hex;
  owner: Hex;
  createdAt: string;
  deadline: string;
  fromTier: Tier;
  /** Why the council asked the owner (Kit's reasons), first one first. */
  reasons: string[];
  revert: { error: string; reason: string } | null;
  move: {
    from: TickRange;
    to: TickRange;
    typedData: TypedDataJson;
    /** False: the move is within the tier and came to the owner for another reason (it can only be signed or rejected). */
    overLimit: boolean;
    /** The card's numbers; null when the server could not read the pool's tokens. */
    view: MoveView | null;
  } | null;
  via: "signature" | "alone" | null;
  fit: FitPlan | null;
  status: SignatureStatus;
  detail: string | null;
  txHash: Hex | null;
  explorerUrl: string | null;
}

const STATUSES: readonly SignatureStatus[] = [
  "pending",
  "sent",
  "confirmed",
  "reverted",
  "expired",
  "superseded",
  "rejected",
];

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null;
const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const isStr = (x: unknown): x is string => typeof x === "string";
const isHex = (x: unknown): x is Hex => typeof x === "string" && /^0x[0-9a-fA-F]*$/.test(x);
const isTime = (x: unknown): x is string => typeof x === "string" && !Number.isNaN(Date.parse(x));
const isRange = (x: unknown): x is TickRange =>
  isObject(x) && Number.isInteger(x.tickLower) && Number.isInteger(x.tickUpper);
const isPrices = (x: unknown) => isObject(x) && isNum(x.min) && isNum(x.max);
const isReason = (x: unknown): x is { error: string; reason: string } =>
  isObject(x) && isStr(x.error) && isStr(x.reason);

export function isMoveView(x: unknown): x is MoveView {
  return (
    isObject(x) &&
    isStr(x.base) &&
    isStr(x.quote) &&
    isNum(x.price) &&
    isPrices(x.from) &&
    isPrices(x.to) &&
    ["swap", "vault", "swapMax", "shareBps", "limitBps", "shift", "shiftMax", "cooldown", "cooldownLeft"].every((k) =>
      isNum(x[k]),
    ) &&
    (x.violation === null || isReason(x.violation))
  );
}

function isTypedData(x: unknown): x is TypedDataJson {
  return (
    isObject(x) &&
    isObject(x.domain) &&
    isNum(x.domain.chainId) &&
    isHex(x.domain.verifyingContract) &&
    isObject(x.types) &&
    isStr(x.primaryType) &&
    isObject(x.message)
  );
}

export function isFitPlan(x: unknown): x is FitPlan {
  return isObject(x) && isRange(x.to) && isMoveView(x.view);
}

/** Keeps a request only when every field the card reads is there, so an older or newer server cannot break a render. */
export function readSignatureRequest(x: unknown): SignatureRequest | null {
  if (!isObject(x)) return null;
  const move = x.move;
  const okMove =
    move === null ||
    (isObject(move) &&
      isRange(move.from) &&
      isRange(move.to) &&
      isTypedData(move.typedData) &&
      typeof move.overLimit === "boolean" &&
      (move.view === null || isMoveView(move.view)));
  const ok =
    isStr(x.id) &&
    (x.kind === "move" || x.kind === "raise-tier") &&
    (x.meetingId === null || isStr(x.meetingId)) &&
    (CHAIN_KEYS as readonly unknown[]).includes(x.chain) &&
    isNum(x.chainId) &&
    isHex(x.vault) &&
    isHex(x.owner) &&
    isTime(x.createdAt) &&
    isTime(x.deadline) &&
    isTier(x.fromTier) &&
    Array.isArray(x.reasons) &&
    x.reasons.every(isStr) &&
    (x.revert === null || isReason(x.revert)) &&
    okMove &&
    (x.via === null || x.via === "signature" || x.via === "alone") &&
    (x.fit === null || isFitPlan(x.fit)) &&
    STATUSES.includes(x.status as SignatureStatus) &&
    (x.detail === null || isStr(x.detail)) &&
    (x.txHash === null || isHex(x.txHash)) &&
    (x.explorerUrl === null || isStr(x.explorerUrl));
  return ok ? (x as unknown as SignatureRequest) : null;
}

// ------------------------------------------------------------------------------------------------------------ server

export type Answer<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

export async function call<T>(
  url: string,
  read: (body: unknown) => T | null,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Answer<T>> {
  let res: Response;
  try {
    res = await fetch(url, {
      cache: "no-store",
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      ...(body !== undefined ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
  } catch {
    return { ok: false, status: 0, error: "the page could not reach the server" };
  }
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  if (!res.ok) {
    const b = isObject(json) ? json : {};
    const error = isStr(b.reason) ? b.reason : isStr(b.error) ? b.error : `the server answered ${res.status}`;
    return { ok: false, status: res.status, error };
  }
  const value = read(json);
  return value === null
    ? { ok: false, status: res.status, error: "the server's answer is not in the shape this page reads" }
    : { ok: true, value };
}

const api = (id: string, action?: string) => `/api/signatures/${encodeURIComponent(id)}${action ? `/${action}` : ""}`;

/** A vault's requests, newest first; requests in a shape this page does not read are left out. */
export function listSignatureRequests(chain: ChainKey, vault: string): Promise<Answer<SignatureRequest[]>> {
  return call(`/api/signatures?${new URLSearchParams({ chain, vault })}`, (b) =>
    isObject(b) && Array.isArray(b.requests)
      ? b.requests.map(readSignatureRequest).filter((r): r is SignatureRequest => r !== null)
      : null,
  );
}

export const submitSignature = (id: string, signature: Hex) => call(api(id), readSignatureRequest, { signature });

/**
 * Rejecting and Shrink to fit answer for the owner without their signature, so they carry the owner's session for the
 * request's vault (`session`, the header value from `ownerSessionHeader`; DES-861). Without it the server answers 401.
 */
const asOwner = (session: string) => ({ [OWNER_SESSION_HEADER]: session });
export const rejectRequest = (id: string, session: string) =>
  call(api(id, "reject"), readSignatureRequest, {}, asOwner(session));
export const sendFit = (id: string, to: TickRange, session: string) =>
  call(api(id, "fit"), readSignatureRequest, { to }, asOwner(session));
export function previewFit(
  id: string,
  session: string,
): Promise<Answer<{ fit: FitPlan | null; reason: string | null }>> {
  return call(
    api(id, "fit"),
    (b) =>
      isObject(b) && (b.fit === null || isFitPlan(b.fit)) && (b.reason === null || isStr(b.reason))
        ? { fit: b.fit as FitPlan | null, reason: b.reason as string | null }
        : null,
    undefined,
    asOwner(session),
  );
}

/** The `setTier` transaction the owner sends to raise the tier (the scorer's, DES-828). */
export interface RaiseTransaction {
  chainId: number;
  from: Hex;
  to: Hex;
  data: Hex;
}

export function raiseTransaction(chain: ChainKey, vault: string, tier: Tier): Promise<Answer<RaiseTransaction>> {
  return call(`/api/scorer/raise?${new URLSearchParams({ chain, vault, tier: String(tier) })}`, (b) =>
    isObject(b) && isNum(b.chainId) && isHex(b.from) && isHex(b.to) && isHex(b.data)
      ? { chainId: b.chainId, from: b.from, to: b.to, data: b.data }
      : null,
  );
}

/** The owner's tier change as the scorer logged it: its HCS reference when the log took it. */
export interface OwnerTierChange {
  hcsRef: string | null;
  hcsError: string | null;
}

export function reportOwnerTier(chain: ChainKey, vault: string, txHash: Hex): Promise<Answer<OwnerTierChange | null>> {
  return call(
    "/api/scorer/owner-tier",
    (b) => {
      if (!isObject(b)) return null;
      if (b.change === null) return { change: null };
      const c = b.change;
      return isObject(c) && (c.hcsRef === null || isStr(c.hcsRef)) && (c.hcsError === null || isStr(c.hcsError))
        ? { change: { hcsRef: c.hcsRef as string | null, hcsError: c.hcsError as string | null } }
        : null;
    },
    { chain, vault, txHash },
  ).then((a) => (a.ok ? { ok: true, value: a.value.change } : a));
}

// ------------------------------------------------------------------------------------------------------- the card

/** Seconds left until `deadline` at `now` (ms), never below 0. */
export function secondsLeft(deadline: string, now: number): number {
  return Math.max(0, Math.floor((Date.parse(deadline) - now) / 1000));
}

/** "09:42"; an hour or more reads "1:02:03". */
export function countdownText(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const p = (n: number) => String(n).padStart(2, "0");
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}:${p(m)}:${p(s % 60)}` : `${p(m)}:${p(s % 60)}`;
}

/**
 * What the card shows for a request at `now`. A pending request past its deadline is expired here even before the
 * server's next read says so: the vault refuses the signature after it either way.
 */
export type CardState =
  | "waiting"
  | "sending-signed"
  | "sending-alone"
  | "signed"
  | "alone"
  | "reverted"
  | "rejected"
  | "expired"
  | "replaced";

export function cardState(r: Pick<SignatureRequest, "status" | "via" | "deadline">, now: number): CardState {
  switch (r.status) {
    case "pending":
      return secondsLeft(r.deadline, now) > 0 ? "waiting" : "expired";
    case "sent":
      return r.via === "alone" ? "sending-alone" : "sending-signed";
    case "confirmed":
      return r.via === "alone" ? "alone" : "signed";
    case "reverted":
      return "reverted";
    case "rejected":
      return "rejected";
    case "expired":
      return "expired";
    case "superseded":
      return "replaced";
  }
}

/** True while the card still changes on its own (an answer on its way, or a wait that can run out). */
export function isLive(r: Pick<SignatureRequest, "status">): boolean {
  return r.status === "pending" || r.status === "sent";
}

/** The server's first reason on a request the owner made by picking a range ("Adjust the range"). */
const OWNER_PICKED = "You picked this range";

/**
 * Kit's line over a request that stands on its own in the thread: past the tier, or within it for another reason. A
 * range the owner picked says so: it is theirs, not the council's.
 */
export function whySign(r: Pick<SignatureRequest, "fromTier" | "reasons" | "move" | "meetingId">): string {
  const first = r.reasons[0]?.trim() ?? "";
  const picked = r.meetingId === null && first.startsWith(OWNER_PICKED);
  const lead = picked ? "You picked this range. It is" : "This move is";
  if (!r.move || r.move.overLimit) {
    return `${lead} past what Tier ${r.fromTier} lets us do alone, so it needs your signature.`;
  }
  // The owner's request carries its reason after a colon ("…may not move there alone now: <why>").
  const reason = (picked ? first.split(": ").slice(1).join(": ") : first).replace(/\.$/, "");
  return `${lead} within Tier ${r.fromTier}, but we won't make it alone, so it needs your signature.${reason ? ` Why: ${reason}.` : ""}`;
}

/** A request that belongs to no logged meeting stands on its own in the thread; the rest sit in their meeting. */
export function unplaced(requests: readonly SignatureRequest[], meetingIds: ReadonlySet<string>): SignatureRequest[] {
  return requests.filter((r) => r.kind === "move" && r.move && !(r.meetingId && meetingIds.has(r.meetingId)));
}

/** The request for a meeting, newest first as the server lists them. */
export function requestForMeeting(
  requests: readonly SignatureRequest[],
  meetingId: string,
): SignatureRequest | undefined {
  return requests.find((r) => r.kind === "move" && r.move && r.meetingId === meetingId);
}
