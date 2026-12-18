export const COUNT_UP_DURATION_MS = 1200;

/** Current count at `elapsedMs` over 1200 ms with cubic ease-out and progress clamped to 0..1. */
export function countUpValue(value: number, elapsedMs: number): number {
  const p = Math.min(1, Math.max(0, elapsedMs / COUNT_UP_DURATION_MS));
  if (p <= 0) return 0;
  if (p >= 1) return value;
  return Math.round(value * (1 - Math.pow(1 - p, 3)));
}
