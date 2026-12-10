/**
 * How a screen keeps reading the agent (DES-1009). A vault screen opened right after the vault is made sees the agent
 * before it knows the vault, or before the first meeting; without reading again it stays there until a reload.
 */

/** Until the agent knows the vault and has met once: the first meeting comes within a minute of the vault. */
export const SOON_MS = 5_000;
/** Once meetings are there: they come every hour or when the price nears an edge. */
export const LATER_MS = 30_000;

type Answer = { state: "loading" | "missing" | "offline" } | { state: "ok"; data: unknown };

/** How often the vault screen reads again: 5 s until the agent knows the vault and has met once, then 30 s. */
export function vaultRefreshMs(view: Answer, meetings: Answer): number {
  if (view.state !== "ok") return SOON_MS;
  return meetings.state === "ok" && Array.isArray(meetings.data) && meetings.data.length > 0 ? LATER_MS : SOON_MS;
}

/** A read again that fails to reach the agent keeps what is shown, so a blip doesn't blank the screen. */
export function keepShown<A extends Answer>(shown: A, next: A): A {
  return shown.state === "ok" && next.state === "offline" ? shown : next;
}

/** What the loop needs of the page: whether it is hidden, and word when that changes. */
export type Visibility = Pick<Document, "hidden" | "addEventListener" | "removeEventListener">;

/**
 * Reads now, then again `every` ms after each answer, one read at a time. While the page is hidden it stops; when the
 * page shows again it reads at once. Returns the stop function.
 */
export function pollAgent<T>({
  read,
  onAnswer,
  every,
  page,
}: {
  read(): Promise<T>;
  onAnswer(answer: T): void;
  every: number | null;
  page: Visibility | null;
}): () => void {
  let live = true;
  let busy = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const next = () => {
    clearTimeout(timer);
    if (live && every !== null && !page?.hidden) timer = setTimeout(once, every);
  };
  const once = () => {
    if (!live || busy) return;
    busy = true;
    read().then(
      (a) => {
        busy = false;
        if (!live) return;
        onAnswer(a);
        next();
      },
      () => {
        busy = false;
        next();
      },
    );
  };
  const onShow = () => {
    if (page?.hidden) clearTimeout(timer);
    else once();
  };
  once();
  if (every !== null) page?.addEventListener("visibilitychange", onShow);
  return () => {
    live = false;
    clearTimeout(timer);
    page?.removeEventListener("visibilitychange", onShow);
  };
}
