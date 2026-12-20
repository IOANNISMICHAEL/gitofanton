"use client";

import { useId, useRef, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ArrowRight, Mail } from "lucide-react";
import signupConfig from "../../config/signup.json";

/**
 * Email signup (phase 3, 3.4): POST /api/subscribe (worker/src/subscribe.ts). Turnstile loads only once
 * someone starts typing, so pages without a signup never contact Cloudflare's challenge script.
 * Hidden until config/signup.json has a Turnstile site key.
 */
type Turnstile = {
  render: (el: HTMLElement, o: Record<string, unknown>) => string;
  reset: (id: string) => void;
};
declare global {
  interface Window {
    turnstile?: Turnstile;
  }
}

const SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
let scriptPromise: Promise<void> | null = null;
function loadTurnstile(): Promise<void> {
  if (window.turnstile) return Promise.resolve();
  scriptPromise ??= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = SCRIPT;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => {
      scriptPromise = null;
      reject(new Error("turnstile"));
    };
    document.head.appendChild(s);
  });
  return scriptPromise;
}

type State = "idle" | "sending" | "done" | "error";

/** `footer`: heading + blurb block. `strip`: one slim line for the homepage and item pages. */
export function SubscribeForm({ variant = "footer" }: { variant?: "footer" | "strip" }) {
  const siteKey = signupConfig.turnstileSiteKey;
  const uid = useId();
  const inputId = `subscribe-email-${uid}`;
  const helpId = `subscribe-help-${uid}`;
  const box = useRef<HTMLDivElement>(null);
  const widget = useRef<string | null>(null);
  const token = useRef<string>("");
  const [state, setState] = useState<State>("idle");
  const [message, setMessage] = useState("");

  if (!siteKey) return null;

  const start = async () => {
    if (widget.current || !box.current) return;
    try {
      await loadTurnstile();
      if (!window.turnstile || widget.current) return;
      widget.current = window.turnstile.render(box.current, {
        sitekey: siteKey,
        action: "subscribe",
        appearance: "interaction-only",
        callback: (t: string) => void (token.current = t),
        "expired-callback": () => void (token.current = ""),
      });
    } catch {
      setState("error");
      setMessage("The spam check could not load. Try again later.");
    }
  };

  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const email = new FormData(e.currentTarget).get("email");
    await start();
    if (!token.current) {
      setState("error");
      setMessage("Still checking you are not a bot. Try again in a moment.");
      return;
    }
    setState("sending");
    try {
      const res = await fetch("/api/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, source: location.pathname, token: token.current }),
      });
      if (res.ok) {
        setState("done");
        setMessage("Check your inbox to confirm your email.");
        return;
      }
      const err = ((await res.json().catch(() => ({}))) as { error?: string }).error;
      setState("error");
      setMessage(err === "invalid_email" ? "That email address doesn't look right." : "That didn't work. Try again in a moment.");
    } catch {
      setState("error");
      setMessage("That didn't work. Try again in a moment.");
    } finally {
      token.current = "";
      if (widget.current) window.turnstile?.reset(widget.current);
    }
  };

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
        <p role="status" className={variant === "strip" ? "text-center text-sm text-foreground" : "text-sm text-foreground"}>{message}</p>
      ) : (
        variant === "strip" ? (
          // Glowing pill, adapted from 21st.dev @minhxthanh/glowing-input to the site's monochrome glow tokens (no motion library).
          <form onSubmit={submit} className="relative mx-auto w-full max-w-xl">
            <div aria-hidden className="pointer-events-none absolute -left-24 top-1/2 h-12 w-40 -translate-y-1/2 bg-gradient-to-r from-transparent to-foreground/15 opacity-60 blur-2xl transition-opacity duration-500 motion-reduce:transition-none" />
            <div aria-hidden className="pointer-events-none absolute -right-24 top-1/2 h-12 w-40 -translate-y-1/2 bg-gradient-to-l from-transparent to-foreground/15 opacity-60 blur-2xl transition-opacity duration-500 motion-reduce:transition-none" />
            <div className="group relative flex items-center gap-3 rounded-full border border-border bg-card/80 py-2 pl-2 pr-2 shadow-[var(--glow)] backdrop-blur transition-shadow duration-300 focus-within:shadow-[var(--glow-strong)] hover:shadow-[var(--glow-strong)] motion-reduce:transition-none">
              <div aria-hidden className="pointer-events-none absolute inset-x-6 top-0 h-px bg-gradient-to-r from-transparent via-foreground/40 to-transparent" />
              <span aria-hidden className="grid h-10 w-10 shrink-0 place-items-center rounded-full border border-border bg-background/60">
                <Mail className="h-4 w-4 text-muted-foreground transition-colors group-focus-within:text-foreground" />
              </span>
              <label htmlFor={inputId} className="sr-only">Email address</label>
              <input
                id={inputId}
                name="email"
                type="email"
                required
                maxLength={254}
                autoComplete="email"
                placeholder="you@example.com"
                onFocus={start}
                aria-invalid={state === "error" || undefined}
                aria-describedby={helpId}
                className="min-w-0 flex-1 bg-transparent text-base text-foreground placeholder:text-muted-foreground focus:outline-none sm:text-lg"
              />
              <button
                type="submit"
                disabled={state === "sending"}
                aria-label={state === "sending" ? "Sending" : "Subscribe to the weekly email"}
                className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground shadow-[var(--glow)] transition-transform duration-200 hover:scale-105 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-60 motion-reduce:transition-none"
              >
                <ArrowRight className={state === "sending" ? "h-5 w-5 animate-pulse" : "h-5 w-5"} />
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={submit} className="flex gap-2">
          <label htmlFor={inputId} className="sr-only">Email address</label>
          <Input
            id={inputId}
            name="email"
            type="email"
            required
            maxLength={254}
            autoComplete="email"
            placeholder="you@example.com"
            onFocus={start}
            aria-invalid={state === "error" || undefined}
            aria-describedby={helpId}
          />
          <Button type="submit" disabled={state === "sending"}>{state === "sending" ? "Sending…" : "Sign up"}</Button>
        </form>
        )
      )}
      <div ref={box} className="mt-2" />
      <p id={helpId} role={state === "error" ? "alert" : undefined} className={variant === "strip" ? "mt-2 text-center text-xs text-muted-foreground" : "mt-2 text-xs text-muted-foreground"}>
        {state === "error" ? message : <>We store your email and the page you signed up on. <Link href="/privacy/" className="underline hover:text-foreground">Privacy</Link></>}
      </p>
    </div>
  );
}
