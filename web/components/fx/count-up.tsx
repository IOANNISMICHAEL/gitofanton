"use client";

import { useEffect, useRef, useState } from "react";
import { COUNT_UP_DURATION_MS, countUpValue } from "@/lib/count-up";
import { formatStars } from "@/lib/data";

/** Renders the final number (no JS, crawlers, reduced motion); counts up from 0 once when it scrolls into view. */
export function CountUp({ value, format = formatStars }: { value: number; format?: (n: number) => string }) {
  const [shown, setShown] = useState(value);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let raf = 0;
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      const start = performance.now();
      const tick = (t: number) => {
        const elapsed = t - start;
        setShown(countUpValue(value, elapsed));
        if (elapsed < COUNT_UP_DURATION_MS) raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    });
    io.observe(el);
    return () => {
      io.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [value]);
  return (
    <span ref={ref} className="tabular-nums">
      {format(shown)}
    </span>
  );
}
