/**
 * One read loop: never two reads at once, never two timers. A poke while a read is out marks it stale; its answer is
 * dropped and the read goes again, so an older answer cannot overwrite what the page learned in between (a record an
 * answer returned).
 */
export interface Poller {
  /** Read now (or right after the read that is out). */
  poke(): void;
  stop(): void;
}

export interface PollerOptions<T> {
  /** Answers a failure as a value; it never throws. */
  read(): Promise<T>;
  /** Takes an answer and says how long to wait before the next read, ms. */
  apply(value: T): number;
  setTimer?(run: () => void, ms: number): unknown;
  clearTimer?(timer: unknown): void;
}

export function createPoller<T>(options: PollerOptions<T>): Poller {
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = options.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  let timer: unknown = null;
  let out = false;
  let stale = false;
  let stopped = false;

  const run = async (): Promise<void> => {
    if (stopped) return;
    if (out) {
      stale = true;
      return;
    }
    if (timer !== null) clearTimer(timer);
    timer = null;
    out = true;
    stale = false;
    let value: T;
    try {
      value = await options.read();
    } finally {
      out = false;
    }
    if (stopped) return;
    if (stale) return run();
    const wait = options.apply(value);
    timer = setTimer(() => void run(), wait);
  };

  return {
    poke: () => void run(),
    stop: () => {
      stopped = true;
      if (timer !== null) clearTimer(timer);
      timer = null;
    },
  };
}
