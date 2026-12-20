"use client";

import { useId, useRef, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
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
        <p className="mb-2 text-center text-sm text-foreground">
          The fastest-rising open-source tools, in your inbox every Saturday.
        </p>
      ) : (
        <>
          <h3 className="text-sm font-medium text-foreground mb-2">Weekly email</h3>
          <p className="text-sm text-muted-foreground mb-4">The week&apos;s fastest-rising projects. No spam, unsubscribe any time.</p>
        </>
      )}
      {state === "done" ? (
        <p role="status" className={variant === "strip" ? "text-center text-sm text-foreground" : "text-sm text-foreground"}>{message}</p>
      ) : (
        <form onSubmit={submit} className={variant === "strip" ? "mx-auto flex max-w-md gap-2" : "flex gap-2"}>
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
      )}
      <div ref={box} className="mt-2" />
      <p id={helpId} role={state === "error" ? "alert" : undefined} className={variant === "strip" ? "mt-2 text-center text-xs text-muted-foreground" : "mt-2 text-xs text-muted-foreground"}>
        {state === "error" ? message : <>We store your email and the page you signed up on. <Link href="/privacy/" className="underline hover:text-foreground">Privacy</Link></>}
      </p>
    </div>
  );
}
