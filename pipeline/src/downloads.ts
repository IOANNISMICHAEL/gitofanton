// Weekly package downloads (npm, PyPI), refreshed a seventh of the packages each day.
import { log, mapLimit, sleep, chunk, readJson } from './util.ts'

type Pkg = { id: number; package: string; package_registry: string }

const MAX_FAILURES = 10 // in a row: the service is down, keep what we have

/**
 * A client for one service. null = no data (unknown package, or the request kept failing): a network
 * error costs that package one week's number, never the run. After MAX_FAILURES in a row it stops asking.
 */
function jsonClient(service: string) {
  let failures = 0
  let failed = 0
  let answered = 0
  const getJson = async function getJson<T>(url: string, attempt = 0): Promise<T | null> {
    if (failures >= MAX_FAILURES) return null
    try {
      const res = await fetch(url, { headers: { 'user-agent': 'git-of-anton-pipeline (+https://gitofanton.com)' }, signal: AbortSignal.timeout(30_000) })
      if (res.status === 429 && attempt < 3) {
        await sleep(Number(res.headers.get('retry-after') ?? 5) * 1000 + 1000)
        return getJson<T>(url, attempt + 1)
      }
      if (res.status !== 404 && !res.ok) throw new Error(`${service} ${res.status}`)
      const data = res.ok ? await readJson<T>(res, service) : null
      failures = 0
      answered++
      return data
    } catch (e) {
      if (attempt < 1) {
        await sleep(2000)
        return getJson<T>(url, attempt + 1)
      }
      failed++
      if (++failures === MAX_FAILURES) log(`downloads: ${service} keeps failing, skipping the rest`, { error: String(e).slice(0, 200) })
      return null
    }
  }
  // Down: it stopped asking, or it never answered at all.
  return Object.assign(getJson, { down: () => failures >= MAX_FAILURES || (failed > 0 && answered === 0) })
}

/** npm: unscoped names in bulk (≤ 128 per request); scoped names one by one (bulk doesn't support them). */
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

async function npmWeekly(names: string[]) {
  const getJson = jsonClient('npm')
  const out = new Map<string, number>()
  const unscoped = names.filter((n) => !n.startsWith('@'))
  const scoped = names.filter((n) => n.startsWith('@'))
  for (const part of chunk(unscoped, 128)) {
    const d = await getJson<Record<string, { downloads: number } | null>>(`https://api.npmjs.org/downloads/point/last-week/${part.map(encodeURIComponent).join(',')}`)
    // One name answers with its own object, several with an object per name. Other shapes are skipped.
    if (part.length === 1) {
      const n = (d as { downloads?: unknown } | null)?.downloads
      if (isCount(n)) out.set(part[0], n)
    } else for (const [k, v] of Object.entries(d ?? {})) if (isCount(v?.downloads)) out.set(k, v.downloads)
  }
  await mapLimit(scoped, 4, async (n) => {
    const d = await getJson<{ downloads: number }>(`https://api.npmjs.org/downloads/point/last-week/${n.replace('/', '%2F')}`)
    if (isCount(d?.downloads)) out.set(n, d.downloads)
  })
  return { out, complete: !getJson.down() }
}

/** PyPI via pypistats.org: 60 requests/minute, so one per ~1.1 s. */
async function pypiWeekly(names: string[]) {
  const getJson = jsonClient('PyPI')
  const out = new Map<string, number>()
  for (const n of names) {
    const d = await getJson<{ data: { last_week: number } }>(`https://pypistats.org/api/packages/${encodeURIComponent(n.toLowerCase())}/recent`)
    if (isCount(d?.data?.last_week)) out.set(n, d.data.last_week)
    await sleep(1100)
  }
  return { out, complete: !getJson.down() }
}

/** rows: [toolId, downloads]. complete: false when a service was down (its packages are missing). */
export async function fetchWeeklyDownloads(pkgs: Pkg[]): Promise<{ rows: [number, number][]; complete: boolean }> {
  const npm = pkgs.filter((p) => p.package_registry === 'npm')
  const pypi = pkgs.filter((p) => p.package_registry === 'pypi')
  const n = await npmWeekly(npm.map((x) => x.package))
  const p = await pypiWeekly(pypi.map((x) => x.package))
  const rows: [number, number][] = []
  for (const x of npm) if (n.out.has(x.package)) rows.push([x.id, n.out.get(x.package)!])
  for (const x of pypi) if (p.out.has(x.package)) rows.push([x.id, p.out.get(x.package)!])
  log('downloads', { npm: npm.length, npmFound: n.out.size, pypi: pypi.length, pypiFound: p.out.size, complete: n.complete && p.complete })
  return { rows, complete: n.complete && p.complete }
}

/** Monday of the current UTC week, YYYY-MM-DD. */
export function weekOf(d: Date) {
  const day = (d.getUTCDay() + 6) % 7
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day)).toISOString().slice(0, 10)
}
