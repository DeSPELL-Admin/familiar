/**
 * What a signature card is doing (an answer on its way, the shrunk move on show, a note), kept by request id outside
 * the card. The card moves in the thread, from its own line into its meeting once the log has the meeting, and a
 * remount must not drop a preview or free the buttons while MetaMask is still open.
 */
export interface CardMemory<B, N, F> {
  get(id: string): { busy: B | null; note: N | null; fit: F | null };
  set(id: string, patch: Partial<{ busy: B | null; note: N | null; fit: F | null }>): void;
  subscribe(id: string, listener: () => void): () => void;
}

export function createCardMemory<B, N, F>(): CardMemory<B, N, F> {
  type Kept = { busy: B | null; note: N | null; fit: F | null };
  const empty: Kept = { busy: null, note: null, fit: null };
  const kept = new Map<string, Kept>();
  const listeners = new Map<string, Set<() => void>>();
  return {
    get: (id) => kept.get(id) ?? empty,
    set(id, patch) {
      kept.set(id, { ...(kept.get(id) ?? empty), ...patch });
      for (const listener of [...(listeners.get(id) ?? [])]) listener();
    },
    subscribe(id, listener) {
      const set = listeners.get(id) ?? new Set<() => void>();
      listeners.set(id, set);
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(id);
      };
    },
  };
}
