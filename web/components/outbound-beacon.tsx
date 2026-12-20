"use client";

import { useEffect } from "react";

/**
 * Counts clicks on links to GitHub (phase 1, 1.3): sends only this page's path and the GitHub URL to
 * /api/click (worker/src/index.ts), which stores no IP address or other personal data.
 */
export function OutboundBeacon() {
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.button > 1) return;
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || a.hostname !== "github.com" || a.protocol !== "https:") return;
      try {
        navigator.sendBeacon?.("/api/click", JSON.stringify({ p: location.pathname, u: a.href }));
      } catch {
        // counting is best effort
      }
    };
    // auxclick: middle-click opens in a new tab without a click event.
    document.addEventListener("click", onClick, { capture: true });
    document.addEventListener("auxclick", onClick, { capture: true });
    return () => {
      document.removeEventListener("click", onClick, { capture: true });
      document.removeEventListener("auxclick", onClick, { capture: true });
    };
  }, []);
  return null;
}
