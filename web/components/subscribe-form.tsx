"use client";

import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ArrowRight, Mail } from "lucide-react";
import signupConfig from "../../config/signup.json";

/**
 * Email signup (phase 3.4 + phase 7 Revision 2): posts to POST /api/subscribe (worker/src/subscribe.ts).
 * Turnstile runs as a helper, never a hard gate:
 * - Loads lazily on focus with appearance "interaction-only" (nothing shown in the normal case).
 * - On submit, waits at most 3 s for a token, then submits with or without one.
 * - Only when the server replies 403 verify_needed does the form show the widget, wait up to 60 s,
 *   and resubmit once automatically.
 * - Blocked script, render exception, or Turnstile error codes never stop a submit.
 */
type Turnstile = {
  render: (el: HTMLElement, o: Record<string, unknown>) => string;
  reset: (id: string) => void;
  remove?: (id: string) => void;
};
declare global {
  interface Window {
    turnstile?: Turnstile;
  }
}

const TURNSTILE_SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
const TOKEN_WAIT_MS = 3_000;
const VERIFY_WAIT_MS = 60_000;
const SUBMIT_TIMEOUT_MS = 15_000;
const HONEYPOT_FIELD = "topic_note";
const SUCCESS_MESSAGE = "Check your inbox and click the link to confirm. Not there? Look in spam.";
const VERIFY_NEEDED_MESSAGE = "Checking your browser. If a box appears, tick it.";
const VERIFY_FAILED_MESSAGE = "We couldn't confirm you're human in this browser. Try another browser, or try again tomorrow.";

const subscribeNoop = () => () => {};
// Per Cloudflare Turnstile docs, 200500, 300*, and 600* are retryable; 100*/110*/other 200*/400* are not.
function isRetryableTurnstileError(code: unknown): boolean {
  const s = String(code ?? "").trim();
  return s === "200500" || s.startsWith("300") || s.startsWith("600");
}

// Override browser autofill's pale blue background while preserving light/dark theme tokens.
const AUTOFILL_CLASSES =
  "[&:-webkit-autofill]:[-webkit-text-fill-color:var(--foreground)] [&:-webkit-autofill]:[caret-color:var(--foreground)] [&:-webkit-autofill]:shadow-[inset_0_0_0_1000px_var(--card)] [&:-webkit-autofill:hover]:shadow-[inset_0_0_0_1000px_var(--card)] [&:-webkit-autofill:focus]:shadow-[inset_0_0_0_1000px_var(--card)] [&:-webkit-autofill]:[transition:background-color_999999s_ease-in-out_0s] [&:autofill]:shadow-[inset_0_0_0_1000px_var(--card)]";

type State = "idle" | "sending" | "verifying" | "done" | "error";
type Appearance = "interaction-only" | "always";

let scriptPromise: Promise<void> | null = null;
function loadTurnstile(): Promise<void> {
  if (typeof window === "undefined") return Promise.reject(new Error("ssr"));
  if (window.turnstile) return Promise.resolve();
  scriptPromise ??= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = TURNSTILE_SCRIPT;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => {
      scriptPromise = null;
      s.remove();
      reject(new Error("turnstile"));
    };
    document.head.appendChild(s);
  });
  return scriptPromise;
}

function errorMessage(code?: string): string {
  if (code === "invalid_email") return "That email address doesn't look right.";
  if (code === "too_many") return "Too many signups right now. Please try again tomorrow.";
  return "That didn't work. Please try again.";
}

/** `footer`: heading + blurb block. `strip`: one slim line for the homepage and item pages. */
export function SubscribeForm({ variant = "footer" }: { variant?: "footer" | "strip" }) {
  const siteKey = signupConfig.turnstileSiteKey;
  const uid = useId();
  const inputId = `subscribe-email-${uid}`;
  const helpId = `subscribe-help-${uid}`;
  const inputRef = useRef<HTMLInputElement>(null);
  const successRef = useRef<HTMLParagraphElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const widgetRef = useRef<string | null>(null);
  const widgetAppearanceRef = useRef<Appearance | null>(null);
  const renderPromiseRef = useRef<Promise<boolean> | null>(null);
  const tokenRef = useRef<string>("");
  const tokenResolverRef = useRef<((tok: string) => void) | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const busyRef = useRef(false);
  const unmountedRef = useRef(false);

  const [state, setState] = useState<State>("idle");
  const [message, setMessage] = useState("");
  const [interactiveBox, setInteractiveBox] = useState(false);
  const mounted = useSyncExternalStore(subscribeNoop, () => true, () => false);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      abortRef.current?.abort();
      tokenResolverRef.current?.("");
      const id = widgetRef.current;
      widgetRef.current = null;
      widgetAppearanceRef.current = null;
      if (id) {
        try {
          window.turnstile?.remove?.(id);
        } catch {
          // ignore cleanup errors
        }
      }
    };
  }, []);

  useEffect(() => {
    if (state === "done") successRef.current?.focus();
  }, [state]);

  const resetWidget = () => {
    tokenRef.current = "";
    const id = widgetRef.current;
    if (!id) return;
    try {
      window.turnstile?.reset(id);
    } catch {
      // ignore widget reset errors
    }
  };

  const removeWidget = () => {
    tokenRef.current = "";
    const id = widgetRef.current;
    widgetRef.current = null;
    widgetAppearanceRef.current = null;
    setInteractiveBox(false);
    if (!id) return;
    try {
      window.turnstile?.remove?.(id);
    } catch {
      // ignore widget remove errors
    }
  };

  const ensureWidget = (appearance: Appearance): Promise<boolean> => {
    if (!siteKey) return Promise.resolve(false);
    if (widgetRef.current) return Promise.resolve(true);
    if (renderPromiseRef.current) return renderPromiseRef.current;

    const run = async (): Promise<boolean> => {
      try {
        await loadTurnstile();
        if (unmountedRef.current) return false;
        if (widgetRef.current) return true;
        if (!window.turnstile || !boxRef.current) return false;
        const id = window.turnstile.render(boxRef.current, {
          sitekey: siteKey,
          action: "subscribe",
          appearance,
          callback: (t: string) => {
            tokenRef.current = typeof t === "string" ? t : "";
            setInteractiveBox(false);
            if (tokenRef.current && tokenResolverRef.current) {
              tokenResolverRef.current(tokenRef.current);
            }
          },
          "expired-callback": () => {
            tokenRef.current = "";
          },
          "error-callback": (code?: unknown) => {
            tokenRef.current = "";
            if (!isRetryableTurnstileError(code)) {
              tokenResolverRef.current?.("");
            }
            return false;
          },
          "before-interactive-callback": () => {
            if (!unmountedRef.current) setInteractiveBox(true);
          },
          "after-interactive-callback": () => {
            if (!unmountedRef.current) setInteractiveBox(false);
          },
        });
        widgetRef.current = id;
        widgetAppearanceRef.current = appearance;
        return true;
      } catch {
        return false;
      }
    };

    const p = run().finally(() => {
      if (renderPromiseRef.current === p) renderPromiseRef.current = null;
    });
    renderPromiseRef.current = p;
    return p;
  };

  const waitForToken = (timeoutMs: number, readyPromise: Promise<boolean>): Promise<string> => {
    if (tokenRef.current) return Promise.resolve(tokenRef.current);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: string) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        if (tokenResolverRef.current === finish) tokenResolverRef.current = null;
        resolve(value);
      };
      tokenResolverRef.current = finish;
      const timer = window.setTimeout(() => finish(tokenRef.current), timeoutMs);
      void readyPromise.then((ok) => {
        if (!ok) finish(tokenRef.current);
      });
    });
  };

  const postSubscribe = async (
    submittedEmail: string,
    honeypot: string,
    tok: string,
  ): Promise<{ ok: boolean; error?: string }> => {
    const controller = new AbortController();
    abortRef.current = controller;
    const timer = window.setTimeout(() => controller.abort(), SUBMIT_TIMEOUT_MS);

    try {
      const res = await fetch("/api/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          email: submittedEmail,
          source: location.pathname,
          ...(tok ? { token: tok } : {}),
          ...(honeypot ? { [HONEYPOT_FIELD]: honeypot } : {}),
        }),
      });
      if (res.ok) return { ok: true };
      const err = ((await res.json().catch(() => ({}))) as { error?: string }).error;
      return { ok: false, error: err };
    } catch {
      return { ok: false };
    } finally {
      window.clearTimeout(timer);
      if (abortRef.current === controller) abortRef.current = null;
      // Tokens are single-use: always reset the widget after a token was sent.
      if (tok) resetWidget();
    }
  };

  const resetForm = () => {
    if (inputRef.current) inputRef.current.value = "";
    removeWidget();
    setMessage("");
    setState("idle");
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busyRef.current) return;

    const formData = new FormData(e.currentTarget);
    const submittedEmail = String(formData.get("email") ?? "");
    const honeypot = String(formData.get(HONEYPOT_FIELD) ?? "");

    busyRef.current = true;
    setState("sending");
    setMessage("Signing you up…");

    try {
      // Wait at most 3 s for a Turnstile token, then submit with or without one.
      let initialToken = tokenRef.current;
      if (!initialToken && siteKey) {
        const ready = ensureWidget("interaction-only");
        initialToken = await waitForToken(TOKEN_WAIT_MS, ready);
        if (unmountedRef.current) return;
      }
      if (initialToken) tokenRef.current = "";

      const first = await postSubscribe(submittedEmail, honeypot, initialToken);
      if (unmountedRef.current) return;

      if (first.ok) {
        removeWidget();
        setState("done");
        setMessage(SUCCESS_MESSAGE);
        return;
      }

      if (first.error === "verify_needed") {
        setState("verifying");
        setMessage(VERIFY_NEEDED_MESSAGE);

        let verifyToken = tokenRef.current;
        if (!verifyToken) {
          let ready: Promise<boolean>;
          if (widgetRef.current) {
            if (widgetAppearanceRef.current !== "always" && typeof window.turnstile?.remove === "function") {
              removeWidget();
              ready = ensureWidget("always");
            } else {
              resetWidget();
              ready = Promise.resolve(true);
            }
          } else {
            ready = ensureWidget("always");
          }
          verifyToken = await waitForToken(VERIFY_WAIT_MS, ready);
          if (unmountedRef.current) return;
        }

        if (!verifyToken) {
          resetWidget();
          setState("error");
          setMessage(VERIFY_FAILED_MESSAGE);
          return;
        }

        tokenRef.current = "";
        setState("sending");
        setMessage("Signing you up…");

        const retry = await postSubscribe(submittedEmail, honeypot, verifyToken);
        if (unmountedRef.current) return;

        if (retry.ok) {
          removeWidget();
          setState("done");
          setMessage(SUCCESS_MESSAGE);
          return;
        }

        setState("error");
        setMessage(retry.error === "verify_needed" ? VERIFY_FAILED_MESSAGE : errorMessage(retry.error));
        return;
      }

      setState("error");
      setMessage(errorMessage(first.error));
    } finally {
      busyRef.current = false;
    }
  };

  const isBusy = state === "sending" || state === "verifying";
  const showWidgetSpacing = state === "verifying" || interactiveBox;

  const honeypotInput = (
    <div aria-hidden="true" className="pointer-events-none absolute -left-[9999px] h-0 w-0 overflow-hidden opacity-0">
      <input
        name={HONEYPOT_FIELD}
        type="text"
        tabIndex={-1}
        autoComplete="off"
        aria-hidden="true"
        defaultValue=""
      />
    </div>
  );

  return (
    <div id={variant === "footer" ? "subscribe" : undefined} className={variant === "strip" ? "mx-auto w-full max-w-2xl" : "max-w-sm"}>
      {variant === "strip" ? (
        <div className="mb-4 text-center">
          <h2 className="font-display text-2xl text-foreground text-glow sm:text-3xl">Get the weekly email</h2>
          <p className="mt-1 text-sm text-muted-foreground">The fastest-rising open-source tools, with numbers. Every Saturday. Free, one click to leave.</p>
        </div>
      ) : (
        <>
          <h3 className="text-sm font-medium text-foreground mb-2">Weekly email</h3>
          <p className="text-sm text-muted-foreground mb-4">The week&apos;s fastest-rising projects. No spam, unsubscribe any time.</p>
        </>
      )}
      {state === "done" ? (
        <div className={variant === "strip" ? "space-y-2 text-center text-sm text-foreground" : "space-y-2 text-sm text-foreground"}>
          <p
            ref={successRef}
            tabIndex={-1}
            className="rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            {SUCCESS_MESSAGE}
          </p>
          <button
            type="button"
            onClick={resetForm}
            className="rounded-sm text-xs text-muted-foreground underline underline-offset-4 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            Use a different email
          </button>
        </div>
      ) : (
        <>
          {variant === "strip" ? (
            // Glowing pill, adapted from 21st.dev @minhxthanh/glowing-input to the site's monochrome glow tokens (no motion library).
            <form onSubmit={submit} className="relative mx-auto w-full max-w-xl">
              {honeypotInput}
              <div aria-hidden className="pointer-events-none absolute -left-24 top-1/2 h-12 w-40 -translate-y-1/2 bg-gradient-to-r from-transparent to-foreground/15 opacity-60 blur-2xl transition-opacity duration-500 motion-reduce:transition-none" />
              <div aria-hidden className="pointer-events-none absolute -right-24 top-1/2 h-12 w-40 -translate-y-1/2 bg-gradient-to-l from-transparent to-foreground/15 opacity-60 blur-2xl transition-opacity duration-500 motion-reduce:transition-none" />
              <div className="group relative flex items-center gap-3 rounded-full border border-border bg-card/80 py-2 pl-2 pr-2 shadow-[var(--glow)] backdrop-blur transition-shadow duration-300 focus-within:shadow-[var(--glow-strong)] hover:shadow-[var(--glow-strong)] motion-reduce:transition-none">
                <div aria-hidden className="pointer-events-none absolute inset-x-6 top-0 h-px bg-gradient-to-r from-transparent via-foreground/40 to-transparent" />
                <span aria-hidden className="grid h-10 w-10 shrink-0 place-items-center rounded-full border border-border bg-background/60">
                  <Mail className="h-4 w-4 text-muted-foreground transition-colors group-focus-within:text-foreground" />
                </span>
                <label htmlFor={inputId} className="sr-only">Email address</label>
                <input
                  ref={inputRef}
                  id={inputId}
                  name="email"
                  type="email"
                  required
                  maxLength={254}
                  autoComplete="email"
                  placeholder="you@example.com"
                  defaultValue=""
                  readOnly={isBusy}
                  onFocus={() => void ensureWidget("interaction-only")}
                  aria-invalid={state === "error" || undefined}
                  aria-describedby={helpId}
                  className={`min-w-0 flex-1 bg-transparent text-base text-foreground placeholder:text-muted-foreground focus:outline-none sm:text-lg ${AUTOFILL_CLASSES}`}
                />
                <button
                  type="submit"
                  disabled={!mounted}
                  aria-disabled={isBusy}
                  aria-label={isBusy ? "Sending" : "Subscribe to the weekly email"}
                  className={`grid h-11 w-11 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground shadow-[var(--glow)] transition-transform duration-200 hover:scale-105 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background motion-reduce:transition-none ${isBusy ? "opacity-60" : ""}`}
                >
                  <ArrowRight className={isBusy ? "h-5 w-5 animate-pulse" : "h-5 w-5"} />
                </button>
              </div>
              <div
                ref={boxRef}
                data-turnstile-box=""
                className={showWidgetSpacing ? "mt-3 flex justify-center" : "flex justify-center"}
              />
            </form>
          ) : (
            <form onSubmit={submit} className="relative">
              {honeypotInput}
              <div className="flex gap-2">
                <label htmlFor={inputId} className="sr-only">Email address</label>
                <Input
                  ref={inputRef}
                  id={inputId}
                  name="email"
                  type="email"
                  required
                  maxLength={254}
                  autoComplete="email"
                  placeholder="you@example.com"
                  defaultValue=""
                  readOnly={isBusy}
                  onFocus={() => void ensureWidget("interaction-only")}
                  aria-invalid={state === "error" || undefined}
                  aria-describedby={helpId}
                  className={AUTOFILL_CLASSES}
                />
                <Button type="submit" disabled={!mounted} aria-disabled={isBusy} className={isBusy ? "opacity-60" : undefined}>
                  {isBusy ? "Sending…" : "Sign up"}
                </Button>
              </div>
              <div
                ref={boxRef}
                data-turnstile-box=""
                className={showWidgetSpacing ? "mt-3" : ""}
              />
            </form>
          )}
        </>
      )}
      <p id={helpId} className={variant === "strip" ? "mt-2 text-center text-xs text-muted-foreground" : "mt-2 text-xs text-muted-foreground"}>
        {state === "error" || state === "sending" || state === "verifying" ? null : <>We store your email and the page you signed up on. <Link href="/privacy/" className="underline hover:text-foreground">Privacy</Link></>}
        <span role="status" aria-live="polite" aria-atomic="true" className={state === "done" ? "sr-only" : undefined}>
          {state === "sending" || state === "verifying" || state === "error" || state === "done" ? message : ""}
        </span>
      </p>
    </div>
  );
}
