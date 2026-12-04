"use client";

import { useCallback, useEffect, useRef } from "react";

/** How close to the bottom (px) still counts as reading the newest line. */
export const NEAR_BOTTOM = 160;

/**
 * Whether the page should keep following new lines after a scroll: yes once the reader is near the bottom, no once they
 * scroll up away from it. Scrolling down without reaching the bottom (or the page's own smooth scroll) changes nothing.
 */
export function nextFollow(following: boolean, scroll: { y: number; lastY: number; gap: number }): boolean {
  if (scroll.gap <= NEAR_BOTTOM) return true;
  if (scroll.y < scroll.lastY) return false;
  return following;
}

/**
 * Follows a chat on the page: when `size` (the number of lines) grows and the reader was at the bottom, the page
 * scrolls to the new bottom. A reader who scrolled up to read stays where they are. While `ready` is false (the first
 * load of a log), growth is taken as the starting point rather than as new lines. `follow()` re-attaches, for the
 * owner's own message.
 */
export function useFollowBottom(size: number, ready = true): { follow(): void } {
  const following = useRef(true);
  const seen = useRef<number | null>(null);

  useEffect(() => {
    let lastY = window.scrollY;
    const onScroll = () => {
      const y = window.scrollY;
      const gap = document.documentElement.scrollHeight - (y + window.innerHeight);
      following.current = nextFollow(following.current, { y, lastY, gap });
      lastY = y;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    if (!ready) return;
    const before = seen.current;
    seen.current = size;
    if (before === null || size <= before || !following.current) return;
    const id = requestAnimationFrame(() =>
      window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "smooth" }),
    );
    return () => cancelAnimationFrame(id);
  }, [size, ready]);

  const follow = useCallback(() => {
    following.current = true;
  }, []);
  return { follow };
}
