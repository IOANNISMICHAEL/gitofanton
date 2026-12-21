// Headless Google Chrome CDP browser test for the built SubscribeForm component (both variants).
// Usage: node web/test/browser/subscribe-form.mjs [path/to/web/out]
// Run `pnpm --dir web build` first. Serves web/out/ locally on 127.0.0.1 and blocks all
// non-localhost requests; intentionally excluded from `pnpm --dir web test`.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CHROME_BIN = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const OUT_DIR = path.resolve(process.argv[2] ?? path.join(HERE, '../../out'))
const VERIFY_NEEDED_MESSAGE = 'Checking your browser. If a box appears, tick it.'
const VERIFY_FAILED_MESSAGE = "We couldn't confirm you're human in this browser. Try another browser, or try again tomorrow."

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}

function startStaticServer() {
  let holdJs = false
  const heldResponses = []

  const releaseJs = () => {
    holdJs = false
    while (heldResponses.length > 0) heldResponses.shift()()
  }

  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1')
    let rel = decodeURIComponent(u.pathname)
    if (rel.endsWith('/')) rel += 'index.html'
    const filePath = path.resolve(OUT_DIR, '.' + rel)
    if (!filePath.startsWith(OUT_DIR)) {
      res.writeHead(403)
      res.end('forbidden')
      return
    }

    const sendFile = () => {
      try {
        const st = statSync(filePath)
        const target = st.isDirectory() ? path.join(filePath, 'index.html') : filePath
        const buf = readFileSync(target)
        const ext = path.extname(target)
        res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream', 'cache-control': 'no-store' })
        res.end(buf)
      } catch {
        res.writeHead(404)
        res.end('not found')
      }
    }

    if (holdJs && rel.endsWith('.js')) {
      heldResponses.push(sendFile)
    } else {
      sendFile()
    }
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        origin: `http://127.0.0.1:${addr.port}`,
        setHoldJs: (v) => {
          holdJs = v
        },
        releaseJs,
        close: () => new Promise((r) => server.close(() => r())),
      })
    })
  })
}

async function launchChrome() {
  const userDataDir = mkdtempSync(path.join(tmpdir(), 'vodyanoy-chrome-'))
  const proc = spawn(
    CHROME_BIN,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )

  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = ''
    const timer = setTimeout(() => reject(new Error(`Chrome startup timed out: ${stderr}`)), 15_000)
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (m) {
        clearTimeout(timer)
        resolve(m[1])
      }
    })
    proc.on('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`Chrome exited early (${code}): ${stderr}`))
    })
  })

  const close = async () => {
    proc.kill('SIGTERM')
    await new Promise((r) => setTimeout(r, 200))
    rmSync(userDataDir, { recursive: true, force: true })
  }

  return { wsUrl, close }
}

class CDP {
  constructor(ws) {
    this.ws = ws
    this.id = 0
    this.pending = new Map()
    this.listeners = new Map()
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`))
        else resolve(msg.result)
      } else if (msg.method) {
        const list = this.listeners.get(msg.method)
        if (list) for (const fn of list) fn(msg.params)
      }
    })
  }
  static async connect(url) {
    const ws = new WebSocket(url)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    return new CDP(ws)
  }
  send(method, params = {}) {
    const id = ++this.id
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  on(method, fn) {
    const list = this.listeners.get(method) ?? []
    list.push(fn)
    this.listeners.set(method, list)
  }
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })
    if (res.exceptionDetails) {
      throw new Error(`Page eval error: ${res.exceptionDetails.text} ${JSON.stringify(res.exceptionDetails.exception ?? '')}`)
    }
    return res.result?.value
  }
  close() {
    this.ws.close()
  }
}

async function openTab(browserWsUrl, origin) {
  const browser = await CDP.connect(browserWsUrl)
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' })
  const port = new URL(browserWsUrl).port
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const target = targets.find((t) => t.id === targetId)
  const page = await CDP.connect(target.webSocketDebuggerUrl)

  const blockedUrls = []
  const uncaughtErrors = []
  const consoleErrors = []

  await page.send('Page.enable')
  await page.send('Runtime.enable')
  await page.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] })

  page.on('Runtime.exceptionThrown', (ev) => {
    uncaughtErrors.push(ev.exceptionDetails?.exception?.description || ev.exceptionDetails?.text || 'unknown')
  })

  page.on('Runtime.consoleAPICalled', (ev) => {
    if (ev.type === 'error') {
      const text = (ev.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ')
      consoleErrors.push(text)
    }
  })

  page.on('Fetch.requestPaused', async (ev) => {
    const reqUrl = ev.request.url
    if (reqUrl.startsWith(origin + '/') || reqUrl === origin || reqUrl.startsWith('data:') || reqUrl.startsWith('blob:')) {
      await page.send('Fetch.continueRequest', { requestId: ev.requestId }).catch(() => {})
    } else {
      blockedUrls.push(reqUrl)
      await page.send('Fetch.failRequest', { requestId: ev.requestId, errorReason: 'BlockedByClient' }).catch(() => {})
    }
  })

  const cleanup = async () => {
    page.close()
    await browser.send('Target.closeTarget', { targetId }).catch(() => {})
    browser.close()
  }

  return { page, blockedUrls, uncaughtErrors, consoleErrors, cleanup }
}

async function waitFor(page, expr, timeoutMs = 8000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const val = await page.eval(expr)
    if (val) return val
    await new Promise((r) => setTimeout(r, 40))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms: ${expr}`)
}

function assertNoHydrationWarnings(consoleErrors) {
  const hydration = consoleErrors.filter((m) => /hydrat|mismatch|didn't match/i.test(m))
  assert.equal(hydration.length, 0, `unexpected hydration warning(s): ${JSON.stringify(hydration)}`)
}

// Helper injected before page scripts run: sets up variant DOM selectors, fetch stub, and optional turnstile stub.
function initHarnessScript(config) {
  return `(() => {
    window.__TEST = {
      fetchCalls: [],
      renderCalls: [],
      resetCalls: [],
      removeCalls: [],
      timeouts: [],
      activeCallbacks: {},
      nextWidgetId: 1,
    };

    const cfg = ${JSON.stringify(config)};

    if (cfg.accelerateVerifyTimeout) {
      const origSetTimeout = window.setTimeout.bind(window);
      window.setTimeout = (fn, delay, ...args) => {
        window.__TEST.timeouts.push(delay);
        const effective = delay === 60000 ? 200 : delay;
        return origSetTimeout(fn, effective, ...args);
      };
    }

    const origFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === '/api/subscribe' || url.endsWith('/api/subscribe')) {
        const body = init && init.body ? JSON.parse(String(init.body)) : {};
        const idx = window.__TEST.fetchCalls.length;
        window.__TEST.fetchCalls.push({ url, body, time: performance.now() });
        const plan = cfg.fetchResponses[Math.min(idx, cfg.fetchResponses.length - 1)];
        return new Response(JSON.stringify(plan.body), {
          status: plan.status,
          headers: { 'content-type': 'application/json' },
        });
      }
      return origFetch(input, init);
    };

    if (cfg.turnstileMode !== 'blocked') {
      window.turnstile = {
        render(el, opts) {
          window.__TEST.renderCalls.push({
            sitekey: opts.sitekey,
            action: opts.action,
            appearance: opts.appearance,
            hasEl: !!el,
          });
          if (cfg.turnstileMode === 'throw') {
            throw new Error('turnstile render boom');
          }
          const id = 'w_' + (window.__TEST.nextWidgetId++);
          window.__TEST.activeCallbacks[id] = { el, opts };

          if (opts.appearance === 'always') {
            const box = document.createElement('div');
            box.className = 'stub-turnstile-box';
            box.style.height = '65px';
            box.style.width = '300px';
            box.textContent = 'Stub Turnstile Box';
            el.replaceChildren(box);
          }

          if (cfg.turnstileMode === 'fast') {
            setTimeout(() => opts.callback && opts.callback('tok_fast_' + id), 20);
          } else if (cfg.turnstileMode === 'error_callback') {
            setTimeout(() => opts['error-callback'] && opts['error-callback']('600010'), 20);
          } else if (cfg.turnstileMode === 'non_retryable_on_always' && opts.appearance === 'always') {
            setTimeout(() => opts['error-callback'] && opts['error-callback']('110200'), 40);
          } else if (cfg.turnstileMode === 'self_interactive') {
            setTimeout(() => {
              const box = document.createElement('div');
              box.className = 'stub-turnstile-self-box';
              box.style.height = '65px';
              box.style.width = '300px';
              box.textContent = 'Interactive Challenge';
              el.replaceChildren(box);
              opts['before-interactive-callback'] && opts['before-interactive-callback']();
            }, 20);
          }
          return id;
        },
        reset(id) {
          window.__TEST.resetCalls.push(id);
        },
        remove(id) {
          window.__TEST.removeCalls.push(id);
          const rec = window.__TEST.activeCallbacks[id];
          if (rec && rec.el) rec.el.replaceChildren();
          delete window.__TEST.activeCallbacks[id];
        },
      };
    }

    window.__getVariantContainer = (variant) => {
      if (variant === 'footer') return document.getElementById('subscribe');
      // Strip variant is the SubscribeForm that is NOT #subscribe
      const forms = Array.from(document.querySelectorAll('form')).filter((f) => f.querySelector('input[name="email"]'));
      for (const f of forms) {
        if (!f.closest('#subscribe')) return f.parentElement;
      }
      return null;
    };

    window.__triggerToken = (tok) => {
      const ids = Object.keys(window.__TEST.activeCallbacks);
      const last = window.__TEST.activeCallbacks[ids[ids.length - 1]];
      if (!last) return false;
      last.opts.callback && last.opts.callback(tok);
      return true;
    };
  })();`
}

async function navigateFresh(browserWsUrl, origin, config) {
  const ctx = await openTab(browserWsUrl, origin)
  await ctx.page.send('Page.addScriptToEvaluateOnNewDocument', { source: initHarnessScript(config) })
  await ctx.page.send('Page.navigate', { url: `${origin}/` })
  await waitFor(
    ctx.page,
    `(() => {
      const f = document.getElementById('subscribe');
      const s = window.__getVariantContainer && window.__getVariantContainer('strip');
      return !!(f && f.querySelector('input[name="email"]') && s && s.querySelector('input[name="email"]'));
    })()`,
  )
  // Wait for Next.js hydration and mounted submit button enablement.
  await waitFor(
    ctx.page,
    `(() => {
      const inp = document.querySelector('#subscribe input[name="email"]');
      const btn = document.querySelector('#subscribe button[type="submit"]');
      return inp && Object.keys(inp).some((k) => k.startsWith('__reactProps')) && btn && !btn.disabled;
    })()`,
  )
  return ctx
}

const results = []
async function runCase(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, status: 'PASS', detail })
    console.log(`PASS: ${name} — ${detail}`)
  } catch (err) {
    results.push({ name, status: 'FAIL', detail: String(err?.stack || err) })
    console.error(`FAIL: ${name}\n`, err)
  }
}

async function main() {
  const server = await startStaticServer()
  const chrome = await launchChrome()
  const variants = ['strip', 'footer']

  try {
    // Case 1: Token arrives fast (both variants)
    for (const variant of variants) {
      await runCase(`1. token arrives fast (${variant})`, async () => {
        const ctx = await navigateFresh(chrome.wsUrl, server.origin, {
          turnstileMode: 'fast',
          fetchResponses: [{ status: 200, body: { ok: true } }],
        })
        try {
          const out = await ctx.page.eval(`(async () => {
            const root = window.__getVariantContainer(${JSON.stringify(variant)});
            const input = root.querySelector('input[name="email"]');
            const btn = root.querySelector('button[type="submit"]');
            input.focus();
            input.value = 'fast@example.com';
            await new Promise((r) => setTimeout(r, 60));
            const t0 = performance.now();
            btn.click();
            while (window.__TEST.fetchCalls.length === 0) await new Promise((r) => setTimeout(r, 20));
            const elapsed = window.__TEST.fetchCalls[0].time - t0;
            await new Promise((r) => setTimeout(r, 80));
            return {
              elapsed,
              fetchCalls: window.__TEST.fetchCalls,
              renderCalls: window.__TEST.renderCalls,
              resetCalls: window.__TEST.resetCalls,
              statusText: root.querySelector('[role="status"]')?.textContent || '',
              liveRegions: root.querySelectorAll('[role="status"]').length,
              text: root.textContent || '',
            };
          })()`)
          assert.equal(ctx.uncaughtErrors.length, 0)
          assertNoHydrationWarnings(ctx.consoleErrors)
          assert.equal(ctx.blockedUrls.length, 0)
          assert.equal(out.renderCalls.length, 1)
          assert.equal(out.renderCalls[0].action, 'subscribe')
          assert.equal(out.renderCalls[0].appearance, 'interaction-only')
          assert.equal(out.renderCalls[0].sitekey, '0x4AAAAAAG5Ss3ougFIzIGeH')
          assert.equal(out.fetchCalls.length, 1)
          assert.equal(out.fetchCalls[0].body.email, 'fast@example.com')
          assert.match(out.fetchCalls[0].body.token, /^tok_fast_/)
          assert.ok(out.elapsed < 1000, `expected fast submit, got ${out.elapsed}ms`)
          assert.equal(out.resetCalls.length, 1, 'widget must be reset after token use')
          assert.equal(out.liveRegions, 1)
          assert.ok(out.text.includes('Check your inbox and click the link to confirm.'))
          return `submitted in ${Math.round(out.elapsed)}ms with token, reset=1, liveRegions=1`
        } finally {
          await ctx.cleanup()
        }
      })
    }

    // Case 2: Token never arrives (must submit at about 3 s, both variants)
    for (const variant of variants) {
      await runCase(`2. token never arrives -> submits at ~3s (${variant})`, async () => {
        const ctx = await navigateFresh(chrome.wsUrl, server.origin, {
          turnstileMode: 'silent',
          fetchResponses: [{ status: 200, body: { ok: true } }],
        })
        try {
          const out = await ctx.page.eval(`(async () => {
            const root = window.__getVariantContainer(${JSON.stringify(variant)});
            const input = root.querySelector('input[name="email"]');
            const btn = root.querySelector('button[type="submit"]');
            input.focus();
            input.value = 'silent@example.com';
            const t0 = performance.now();
            btn.click();
            await new Promise((r) => setTimeout(r, 40));
            const readOnlyWhileSending = input.readOnly;
            while (window.__TEST.fetchCalls.length === 0) await new Promise((r) => setTimeout(r, 30));
            const elapsed = window.__TEST.fetchCalls[0].time - t0;
            await new Promise((r) => setTimeout(r, 80));
            return {
              elapsed,
              readOnlyWhileSending,
              fetchCalls: window.__TEST.fetchCalls,
              text: root.textContent || '',
            };
          })()`)
          assert.equal(ctx.uncaughtErrors.length, 0)
          assertNoHydrationWarnings(ctx.consoleErrors)
          assert.equal(out.readOnlyWhileSending, true, 'email input must be readOnly while submitting')
          assert.equal(out.fetchCalls.length, 1)
          assert.equal(out.fetchCalls[0].body.email, 'silent@example.com')
          assert.equal(out.fetchCalls[0].body.token, undefined, 'must submit without token')
          assert.ok(out.elapsed >= 2700 && out.elapsed <= 4500, `expected ~3000ms wait, got ${out.elapsed}ms`)
          assert.ok(out.text.includes('Check your inbox and click the link to confirm.'))
          return `readOnly=true while sending, submitted without token at ${Math.round(out.elapsed)}ms`
        } finally {
          await ctx.cleanup()
        }
      })
    }

    // Case 3: Script blocked (both variants)
    for (const variant of variants) {
      await runCase(`3. script blocked -> submits without waiting (${variant})`, async () => {
        const ctx = await navigateFresh(chrome.wsUrl, server.origin, {
          turnstileMode: 'blocked',
          fetchResponses: [{ status: 200, body: { ok: true } }],
        })
        try {
          const out = await ctx.page.eval(`(async () => {
            const root = window.__getVariantContainer(${JSON.stringify(variant)});
            const input = root.querySelector('input[name="email"]');
            const btn = root.querySelector('button[type="submit"]');
            input.focus();
            await new Promise((r) => setTimeout(r, 100));
            input.value = 'blocked@example.com';
            const t0 = performance.now();
            btn.click();
            while (window.__TEST.fetchCalls.length === 0) await new Promise((r) => setTimeout(r, 20));
            const elapsed = window.__TEST.fetchCalls[0].time - t0;
            await new Promise((r) => setTimeout(r, 80));
            return {
              elapsed,
              fetchCalls: window.__TEST.fetchCalls,
              text: root.textContent || '',
            };
          })()`)
          assert.equal(ctx.uncaughtErrors.length, 0)
          assertNoHydrationWarnings(ctx.consoleErrors)
          assert.ok(ctx.blockedUrls.some((u) => u.startsWith('https://challenges.cloudflare.com/turnstile/v0/api.js')))
          assert.equal(out.fetchCalls.length, 1)
          assert.equal(out.fetchCalls[0].body.email, 'blocked@example.com')
          assert.equal(out.fetchCalls[0].body.token, undefined)
          assert.ok(out.elapsed < 1500, `blocked script should submit promptly, got ${out.elapsed}ms`)
          assert.ok(out.text.includes('Check your inbox and click the link to confirm.'))
          return `blocked script intercepted, submitted in ${Math.round(out.elapsed)}ms`
        } finally {
          await ctx.cleanup()
        }
      })
    }

    // Case 4: render throws + retryable error-callback never stops submit (both variants)
    for (const variant of variants) {
      await runCase(`4a. render throws -> submits cleanly (${variant})`, async () => {
        const ctx = await navigateFresh(chrome.wsUrl, server.origin, {
          turnstileMode: 'throw',
          fetchResponses: [{ status: 200, body: { ok: true } }],
        })
        try {
          const out = await ctx.page.eval(`(async () => {
            const root = window.__getVariantContainer(${JSON.stringify(variant)});
            const input = root.querySelector('input[name="email"]');
            const btn = root.querySelector('button[type="submit"]');
            input.focus();
            input.value = 'throws@example.com';
            const t0 = performance.now();
            btn.click();
            while (window.__TEST.fetchCalls.length === 0) await new Promise((r) => setTimeout(r, 20));
            const elapsed = window.__TEST.fetchCalls[0].time - t0;
            await new Promise((r) => setTimeout(r, 80));
            return { elapsed, fetchCalls: window.__TEST.fetchCalls, renderCalls: window.__TEST.renderCalls, text: root.textContent || '' };
          })()`)
          assert.equal(ctx.uncaughtErrors.length, 0)
          assertNoHydrationWarnings(ctx.consoleErrors)
          assert.ok(out.renderCalls.length >= 1)
          assert.equal(out.fetchCalls.length, 1)
          assert.equal(out.fetchCalls[0].body.token, undefined)
          assert.ok(out.elapsed < 1500)
          assert.ok(out.text.includes('Check your inbox and click the link to confirm.'))
          return `render threw, caught safely, submitted in ${Math.round(out.elapsed)}ms`
        } finally {
          await ctx.cleanup()
        }
      })

      await runCase(`4b. retryable error-callback fires + self-shown interactive box visible (${variant})`, async () => {
        const ctx1 = await navigateFresh(chrome.wsUrl, server.origin, {
          turnstileMode: 'error_callback',
          fetchResponses: [{ status: 200, body: { ok: true } }],
        })
        try {
          const out1 = await ctx1.page.eval(`(async () => {
            const root = window.__getVariantContainer(${JSON.stringify(variant)});
            const input = root.querySelector('input[name="email"]');
            const btn = root.querySelector('button[type="submit"]');
            input.focus();
            input.value = 'errcb@example.com';
            const t0 = performance.now();
            btn.click();
            while (window.__TEST.fetchCalls.length === 0) await new Promise((r) => setTimeout(r, 30));
            const elapsed = window.__TEST.fetchCalls[0].time - t0;
            await new Promise((r) => setTimeout(r, 80));
            return { elapsed, fetchCalls: window.__TEST.fetchCalls, text: root.textContent || '' };
          })()`)
          assert.equal(ctx1.uncaughtErrors.length, 0)
          assertNoHydrationWarnings(ctx1.consoleErrors)
          assert.equal(out1.fetchCalls.length, 1)
          assert.ok(out1.text.includes('Check your inbox and click the link to confirm.'))
        } finally {
          await ctx1.cleanup()
        }

        const ctx2 = await navigateFresh(chrome.wsUrl, server.origin, {
          turnstileMode: 'self_interactive',
          fetchResponses: [{ status: 200, body: { ok: true } }],
        })
        try {
          const vis = await ctx2.page.eval(`(async () => {
            const root = window.__getVariantContainer(${JSON.stringify(variant)});
            root.querySelector('input[name="email"]').focus();
            await new Promise((r) => setTimeout(r, 80));
            const box = root.querySelector('[data-turnstile-box]');
            const cs = getComputedStyle(box);
            const rect = box.getBoundingClientRect();
            return { display: cs.display, visibility: cs.visibility, opacity: cs.opacity, width: rect.width, height: rect.height };
          })()`)
          assert.notEqual(vis.display, 'none')
          assert.notEqual(vis.visibility, 'hidden')
          assert.ok(vis.height >= 60 && vis.width >= 200, `self-shown box must be visible: ${JSON.stringify(vis)}`)
          return `retryable error-callback submitted cleanly; self-shown box visible (${Math.round(vis.width)}x${Math.round(vis.height)})`
        } finally {
          await ctx2.cleanup()
        }
      })
    }

    // Case 5: verify_needed -> readOnly input, new prompt, auto-resubmits once (both variants)
    for (const variant of variants) {
      await runCase(`5. verify_needed then token -> readOnly, prompt, auto-resubmits once (${variant})`, async () => {
        const ctx = await navigateFresh(chrome.wsUrl, server.origin, {
          turnstileMode: 'silent',
          fetchResponses: [
            { status: 403, body: { error: 'verify_needed' } },
            { status: 200, body: { ok: true } },
          ],
        })
        try {
          const out = await ctx.page.eval(`(async () => {
            const root = window.__getVariantContainer(${JSON.stringify(variant)});
            const input = root.querySelector('input[name="email"]');
            const btn = root.querySelector('button[type="submit"]');
            input.focus();
            input.value = 'verify-ok@example.com';
            btn.click();

            while (window.__TEST.fetchCalls.length < 1) await new Promise((r) => setTimeout(r, 30));
            await new Promise((r) => setTimeout(r, 80));

            const verifyMsg = root.querySelector('[role="status"]')?.textContent || '';
            const readOnlyWhileVerifying = input.readOnly;
            const box = root.querySelector('[data-turnstile-box]');
            const boxRect = box.getBoundingClientRect();
            const boxCs = getComputedStyle(box);
            const alwaysRendered = window.__TEST.renderCalls.some((c) => c.appearance === 'always');

            window.__triggerToken('tok_human_999');

            while (window.__TEST.fetchCalls.length < 2) await new Promise((r) => setTimeout(r, 20));
            await new Promise((r) => setTimeout(r, 80));

            return {
              verifyMsg,
              readOnlyWhileVerifying,
              alwaysRendered,
              boxVisible: boxCs.display !== 'none' && boxCs.visibility !== 'hidden' && boxRect.height >= 60,
              fetchCalls: window.__TEST.fetchCalls,
              resetCalls: window.__TEST.resetCalls,
              doneText: root.textContent || '',
            };
          })()`)
          assert.equal(ctx.uncaughtErrors.length, 0)
          assertNoHydrationWarnings(ctx.consoleErrors)
          assert.equal(out.verifyMsg, VERIFY_NEEDED_MESSAGE)
          assert.equal(out.readOnlyWhileVerifying, true, 'email input must be readOnly while verifying')
          assert.equal(out.alwaysRendered, true)
          assert.equal(out.boxVisible, true)
          assert.equal(out.fetchCalls.length, 2)
          assert.equal(out.fetchCalls[0].body.token, undefined)
          assert.equal(out.fetchCalls[1].body.email, 'verify-ok@example.com')
          assert.equal(out.fetchCalls[1].body.token, 'tok_human_999')
          assert.ok(out.resetCalls.length >= 1, 'widget must be reset after retry token use')
          assert.ok(out.doneText.includes('Check your inbox and click the link to confirm.'))
          return `readOnly=true, prompted, rendered always-visible box, auto-resubmitted once with token, reset=${out.resetCalls.length}`
        } finally {
          await ctx.cleanup()
        }
      })
    }

    // Case 6: verify_needed and no token -> waits 60s, shows fallback error, preserves typed email (both variants)
    for (const variant of variants) {
      await runCase(`6. verify_needed and no token -> 60s timeout fallback (${variant})`, async () => {
        const ctx = await navigateFresh(chrome.wsUrl, server.origin, {
          turnstileMode: 'silent',
          accelerateVerifyTimeout: true,
          fetchResponses: [{ status: 403, body: { error: 'verify_needed' } }],
        })
        try {
          const out = await ctx.page.eval(`(async () => {
            const root = window.__getVariantContainer(${JSON.stringify(variant)});
            const input = root.querySelector('input[name="email"]');
            const btn = root.querySelector('button[type="submit"]');
            input.focus();
            input.value = 'stuck@example.com';
            btn.click();

            while (window.__TEST.fetchCalls.length < 1) await new Promise((r) => setTimeout(r, 30));
            const startWait = performance.now();
            while (performance.now() - startWait < 3000) {
              const msg = root.querySelector('[role="status"]')?.textContent || '';
              if (msg.includes("couldn't confirm")) break;
              await new Promise((r) => setTimeout(r, 30));
            }
            return {
              timeouts: window.__TEST.timeouts,
              fetchCount: window.__TEST.fetchCalls.length,
              statusText: root.querySelector('[role="status"]')?.textContent || '',
              inputValue: input.value,
              readOnlyAfterError: input.readOnly,
              resetCalls: window.__TEST.resetCalls,
            };
          })()`)
          assert.equal(ctx.uncaughtErrors.length, 0)
          assertNoHydrationWarnings(ctx.consoleErrors)
          assert.ok(out.timeouts.includes(60000), `expected 60000ms timer, saw ${JSON.stringify(out.timeouts)}`)
          assert.equal(out.fetchCount, 1, 'must not resubmit when no token arrives')
          assert.equal(out.statusText, VERIFY_FAILED_MESSAGE)
          assert.equal(out.inputValue, 'stuck@example.com', 'typed address must stay in field')
          assert.equal(out.readOnlyAfterError, false, 'email input must be editable again after error')
          assert.ok(out.resetCalls.length >= 1)
          return `requested 60000ms timer, showed exact fallback error, preserved email, editable again`
        } finally {
          await ctx.cleanup()
        }
      })
    }

    // Case 6b: verify_needed + non-retryable Turnstile error -> stops waiting early (both variants)
    for (const variant of variants) {
      await runCase(`6b. verify_needed + non-retryable Turnstile error stops early (${variant})`, async () => {
        const ctx = await navigateFresh(chrome.wsUrl, server.origin, {
          turnstileMode: 'non_retryable_on_always',
          fetchResponses: [{ status: 403, body: { error: 'verify_needed' } }],
        })
        try {
          const out = await ctx.page.eval(`(async () => {
            const root = window.__getVariantContainer(${JSON.stringify(variant)});
            const input = root.querySelector('input[name="email"]');
            const btn = root.querySelector('button[type="submit"]');
            input.focus();
            input.value = 'nonretry@example.com';
            btn.click();

            while (window.__TEST.fetchCalls.length < 1) await new Promise((r) => setTimeout(r, 30));
            const tVerifyStart = performance.now();
            while (performance.now() - tVerifyStart < 2500) {
              const msg = root.querySelector('[role="status"]')?.textContent || '';
              if (msg.includes("couldn't confirm")) break;
              await new Promise((r) => setTimeout(r, 20));
            }
            return {
              waitedMs: performance.now() - tVerifyStart,
              fetchCount: window.__TEST.fetchCalls.length,
              statusText: root.querySelector('[role="status"]')?.textContent || '',
              inputValue: input.value,
              readOnlyAfterError: input.readOnly,
            };
          })()`)
          assert.equal(ctx.uncaughtErrors.length, 0)
          assertNoHydrationWarnings(ctx.consoleErrors)
          assert.equal(out.fetchCount, 1)
          assert.equal(out.statusText, VERIFY_FAILED_MESSAGE)
          assert.ok(out.waitedMs < 1500, `expected early abort on 110200 error, waited ${out.waitedMs}ms`)
          assert.equal(out.inputValue, 'nonretry@example.com')
          assert.equal(out.readOnlyAfterError, false)
          return `stopped waiting in ${Math.round(out.waitedMs)}ms on error 110200`
        } finally {
          await ctx.cleanup()
        }
      })
    }

    // Case 7: Before hydration submit button is disabled (no layout shift, no URL leak) and typed address is preserved (both variants)
    for (const variant of variants) {
      await runCase(`7. pre-hydration disabled submit + no layout shift + email preserved (${variant})`, async () => {
        server.setHoldJs(true)
        const ctx = await openTab(chrome.wsUrl, server.origin)
        try {
          await ctx.page.send('Page.addScriptToEvaluateOnNewDocument', {
            source: initHarnessScript({
              turnstileMode: 'fast',
              fetchResponses: [{ status: 503, body: { error: 'unavailable' } }],
            }),
          })
          void ctx.page.send('Page.navigate', { url: `${server.origin}/` })
          await waitFor(
            ctx.page,
            `(() => {
              const root = window.__getVariantContainer && window.__getVariantContainer(${JSON.stringify(variant)});
              return !!(root && root.querySelector('input[name="email"]'));
            })()`,
          )

          const pre = await ctx.page.eval(`(() => {
            const root = window.__getVariantContainer(${JSON.stringify(variant)});
            const input = root.querySelector('input[name="email"]');
            const btn = root.querySelector('button[type="submit"]');
            const r = btn.getBoundingClientRect();
            const hydratedBefore = Object.keys(input).some((k) => k.startsWith('__reactProps'));
            const disabledBefore = btn.disabled;
            input.value = 'prehydration@example.com';
            btn.click();
            return {
              hydratedBefore,
              disabledBefore,
              value: input.value,
              href: location.href,
              rect: { w: Math.round(r.width), h: Math.round(r.height) },
            };
          })()`)
          assert.equal(pre.hydratedBefore, false, 'input must not be hydrated yet')
          assert.equal(pre.disabledBefore, true, 'submit button must be disabled before hydration')
          assert.ok(!pre.href.includes('prehydration'), 'pre-hydration click must not navigate with email in URL')
          assert.equal(pre.value, 'prehydration@example.com')

          server.releaseJs()
          await waitFor(
            ctx.page,
            `(() => {
              const root = window.__getVariantContainer(${JSON.stringify(variant)});
              const input = root.querySelector('input[name="email"]');
              const btn = root.querySelector('button[type="submit"]');
              return input && Object.keys(input).some((k) => k.startsWith('__reactProps')) && btn && !btn.disabled;
            })()`,
          )

          const post = await ctx.page.eval(`(async () => {
            const root = window.__getVariantContainer(${JSON.stringify(variant)});
            const input = root.querySelector('input[name="email"]');
            const btn = root.querySelector('button[type="submit"]');
            const r = btn.getBoundingClientRect();
            const afterHydration = input.value;
            btn.click();
            while (window.__TEST.fetchCalls.length === 0) await new Promise((r) => setTimeout(r, 20));
            await new Promise((r) => setTimeout(r, 80));
            return {
              rect: { w: Math.round(r.width), h: Math.round(r.height) },
              afterHydration,
              afterError: input.value,
              sentEmail: window.__TEST.fetchCalls[0].body.email,
              statusText: root.querySelector('[role="status"]')?.textContent || '',
            };
          })()`)
          assert.equal(ctx.uncaughtErrors.length, 0)
          assertNoHydrationWarnings(ctx.consoleErrors)
          assert.deepEqual(post.rect, pre.rect, 'submit button size must not shift on mount')
          assert.equal(post.afterHydration, 'prehydration@example.com')
          assert.equal(post.sentEmail, 'prehydration@example.com')
          assert.equal(post.afterError, 'prehydration@example.com')
          assert.equal(post.statusText, "That didn't work. Please try again.")
          return `disabled pre-hydration, rect ${pre.rect.w}x${pre.rect.h} unchanged, email preserved, 0 hydration warnings`
        } finally {
          server.releaseJs()
          await ctx.cleanup()
        }
      })
    }

    // Case 8: Focus after error and after success + single live region + reset focus (both variants)
    for (const variant of variants) {
      await runCase(`8. focus after error & after success + single live region (${variant})`, async () => {
        const ctx = await navigateFresh(chrome.wsUrl, server.origin, {
          turnstileMode: 'fast',
          fetchResponses: [
            { status: 429, body: { error: 'too_many' } },
            { status: 200, body: { ok: true } },
          ],
        })
        try {
          const out = await ctx.page.eval(`(async () => {
            const root = window.__getVariantContainer(${JSON.stringify(variant)});
            const input = root.querySelector('input[name="email"]');
            const btn = root.querySelector('button[type="submit"]');

            const liveIdle = root.querySelectorAll('[role="status"]').length;
            input.focus();
            input.value = 'focus@example.com';
            await new Promise((r) => setTimeout(r, 60));

            btn.focus();
            btn.click();
            while (window.__TEST.fetchCalls.length < 1) await new Promise((r) => setTimeout(r, 20));
            await new Promise((r) => setTimeout(r, 80));
            const activeAfterErrorIsBtn = document.activeElement === btn;
            const errorMsg = root.querySelector('[role="status"]')?.textContent || '';
            const liveError = root.querySelectorAll('[role="status"]').length;
            const valueAfterError = input.value;

            btn.click();
            while (window.__TEST.fetchCalls.length < 2) await new Promise((r) => setTimeout(r, 20));
            await new Promise((r) => setTimeout(r, 120));
            const activeAfterSuccessTag = document.activeElement?.tagName;
            const activeAfterSuccessText = document.activeElement?.textContent || '';
            const liveDone = root.querySelectorAll('[role="status"]').length;

            const resetBtn = Array.from(root.querySelectorAll('button')).find((b) => b.textContent?.includes('Use a different email'));
            resetBtn.click();
            await new Promise((r) => setTimeout(r, 100));
            const newInput = root.querySelector('input[name="email"]');
            const activeAfterResetIsInput = document.activeElement === newInput;
            const clearedValue = newInput?.value;

            return {
              liveIdle,
              liveError,
              liveDone,
              activeAfterErrorIsBtn,
              errorMsg,
              valueAfterError,
              activeAfterSuccessTag,
              activeAfterSuccessText,
              activeAfterResetIsInput,
              clearedValue,
            };
          })()`)
          assert.equal(ctx.uncaughtErrors.length, 0)
          assertNoHydrationWarnings(ctx.consoleErrors)
          assert.equal(out.liveIdle, 1)
          assert.equal(out.liveError, 1)
          assert.equal(out.liveDone, 1)
          assert.equal(out.activeAfterErrorIsBtn, true, 'focus must remain on submit button after error')
          assert.equal(out.errorMsg, 'Too many signups right now. Please try again tomorrow.')
          assert.equal(out.valueAfterError, 'focus@example.com')
          assert.equal(out.activeAfterSuccessTag, 'P')
          assert.ok(out.activeAfterSuccessText.includes('Check your inbox and click the link to confirm.'))
          assert.equal(out.activeAfterResetIsInput, true, 'focus must return to email input after reset')
          assert.equal(out.clearedValue, '')
          return `error kept button focus, success focused <p tabIndex=-1>, reset focused input, 1 live region`
        } finally {
          await ctx.cleanup()
        }
      })
    }
  } finally {
    await chrome.close()
    await server.close()
  }

  const passed = results.filter((r) => r.status === 'PASS').length
  const failed = results.filter((r) => r.status === 'FAIL').length
  console.log(`\nSUMMARY: ${passed}/${results.length} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
