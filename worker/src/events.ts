// Share counts (phase 1, 1.3) in Workers Analytics Engine: badge loads, preview-image loads and outbound
// GitHub clicks, per page path and day. Only the event name, a validated site path and (for clicks) a
// public GitHub repo name are stored: no IP address, user agent, referrer, country or cookie.

export type EventName = 'badge' | 'og' | 'click' | 'page' | 'redirect' | 'notfound' | 'mcp'

/**
 * blob1 = event, blob2 = page path ("repo/owner/name"), blob3 = detail (badge theme, or the GitHub repo
 * clicked); double1 = 1; index1 = page path (Analytics Engine samples per index).
 */
export function dataPoint(event: EventName, path: string, detail = ''): AnalyticsEngineDataPoint {
  const p = path.slice(0, 200)
  return { indexes: [p.slice(0, 96)], blobs: [event, p, detail.slice(0, 120)], doubles: [1] }
}

/** Never lets counting break a response (missing binding locally, or a write error). */
export function record(ds: AnalyticsEngineDataset | undefined, event: EventName, path: string, detail = '') {
  try {
    ds?.writeDataPoint(dataPoint(event, path, detail))
  } catch {
    // counting is best effort
  }
}
