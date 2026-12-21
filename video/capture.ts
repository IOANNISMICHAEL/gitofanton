// Long screenshot of a repo's real GitHub page (dark mode, phone width) for the scrolling frame.
// Talks to the headless Chrome that Remotion already downloads, over a pipe, so no extra dependency.
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'

export const PAGE_CSS = { width: 620, scale: 2, maxHeight: 4000, minHeight: 1200 }

/**
 * Page scripts stay off (some READMEs render blank with them, and nothing on the page should run),
 * so parts GitHub fills in later would stay as empty grey bars: remove those, videos (a black box), README alert boxes
 * (owner rule: no warnings in the videos) and all but the first rows of the file list.
 */
export const CLEAN_PAGE_JS = `(() => {
  document.querySelectorAll('.markdown-alert, [class*="keleton"], .flash, .js-notice, dialog').forEach((e) => e.remove())
  document.querySelectorAll('article video').forEach((v) => (v.closest('details') ?? v).remove())
  const table = document.querySelector('table[aria-labelledby="folders-and-files"]')
  if (table) [...table.querySelectorAll('tbody tr')].filter((r) => r.id.startsWith('folder-row')).slice(4).forEach((r) => r.remove())
  document.querySelectorAll('img').forEach((i) => { i.loading = 'eager' })
})()`

type Reply = { id?: number; result?: unknown; error?: { message: string } }

export async function captureRepoPage(opts: { chrome: string; repo: string; out: string; chromeArgs?: string[] }) {
  const profile = mkdtempSync(join(tmpdir(), 'goa-chrome-'))
  const proc = spawn(
    opts.chrome,
    ['--remote-debugging-pipe', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', `--user-data-dir=${profile}`, ...(opts.chromeArgs ?? [])],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
  )
  const input = proc.stdio[3] as Writable
  const output = proc.stdio[4] as Readable
  const waiting = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()
  let nextId = 0
  let buf = ''
  output.setEncoding('utf8')
  output.on('data', (d: string) => {
    buf += d
    for (let i = buf.indexOf('\0'); i >= 0; i = buf.indexOf('\0')) {
      const msg = JSON.parse(buf.slice(0, i)) as Reply
      buf = buf.slice(i + 1)
      const w = msg.id === undefined ? undefined : waiting.get(msg.id)
      if (!w) continue
      waiting.delete(msg.id!)
      if (msg.error) w.fail(new Error(msg.error.message))
      else w.ok(msg.result)
    }
  })
  proc.on('exit', () => {
    for (const w of waiting.values()) w.fail(new Error('Chrome exited during the page capture'))
    waiting.clear()
  })
  const send = (method: string, params: object = {}, sessionId?: string) =>
    new Promise<any>((ok, fail) => {
      const id = ++nextId
      waiting.set(id, { ok, fail })
      input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`)
    })
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

  try {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
    const page = (method: string, params: object = {}) => send(method, params, sessionId)
    const evaluate = async (expression: string) =>
      (await page('Runtime.evaluate', { expression, returnByValue: true })).result.value

    await page('Page.enable')
    await page('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] })
    await page('Emulation.setDeviceMetricsOverride', { width: PAGE_CSS.width, height: 1000, deviceScaleFactor: PAGE_CSS.scale, mobile: false })
    await page('Emulation.setScriptExecutionDisabled', { value: true })

    let ready = false
    for (let attempt = 0; attempt < 3 && !ready; attempt++) {
      await page('Page.navigate', { url: `https://github.com/${opts.repo}` })
      for (let i = 0; i < 15 && !ready; i++) {
        await sleep(1000)
        ready = await evaluate('!!document.querySelector("article.markdown-body")').catch(() => false)
      }
    }
    if (!ready) throw new Error(`GitHub page of ${opts.repo} did not show a README`)
    await evaluate(CLEAN_PAGE_JS)
    await sleep(9000) // README images
    const full = Number(await evaluate('document.documentElement.scrollHeight'))
    const height = Math.min(PAGE_CSS.maxHeight, full)
    if (height < PAGE_CSS.minHeight) throw new Error(`GitHub page of ${opts.repo} is too short to scroll (${height}px)`)
    const shot = await page('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: PAGE_CSS.width, height, scale: 1 },
    })
    writeFileSync(opts.out, Buffer.from(shot.data, 'base64'))
    return { width: PAGE_CSS.width * PAGE_CSS.scale, height: height * PAGE_CSS.scale }
  } finally {
    const waitExit = (ms: number) =>
      proc.exitCode !== null || proc.signalCode !== null
        ? Promise.resolve(true)
        : new Promise<boolean>((resolve) => {
            const onExit = () => {
              clearTimeout(timer)
              resolve(true)
            }
            const timer = setTimeout(() => {
              proc.off('exit', onExit)
              resolve(false)
            }, ms)
            proc.once('exit', onExit)
          })
    proc.kill()
    if (!(await waitExit(5000))) {
      proc.kill('SIGKILL')
      await waitExit(2000)
    }
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
    } catch (err) {
      console.warn(`Warning: failed to remove Chrome profile ${profile}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}
