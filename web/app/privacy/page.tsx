import type { Metadata } from "next";
import { SiteShell } from "@/components/site-shell";

export const metadata: Metadata = {
  title: "Privacy",
  description: "What Git of Anton stores about visitors and email signups.",
  alternates: { canonical: "/privacy/" },
};

export default function PrivacyPage() {
  return (
    <SiteShell>
      <div className="max-w-2xl mx-auto px-4 sm:px-6 pt-32 pb-16 space-y-6 text-muted-foreground leading-relaxed">
        <h1 className="font-display text-4xl text-foreground">Privacy</h1>
        <h2 className="text-lg font-medium text-foreground">Email signups</h2>
        <p>
          The weekly email uses double opt-in. When you sign up, we store your email address, the time you signed
          up, the page you signed up on, your subscription status, a hashed confirmation token, a confirmation send
          count, and (once confirmed) the confirmation time. We send a confirmation email with a link that expires
          after 48 hours; opening it shows a confirmation button so automated link scanners do not confirm on your
          behalf. No weekly email is sent until you confirm.
        </p>
        <p>
          Our lawful basis for processing your email address is your consent. Your address is stored in{" "}
          <a href="https://www.cloudflare.com/privacypolicy/" className="underline hover:text-foreground" rel="noopener noreferrer">
            Cloudflare D1
          </a>{" "}
          (EU/US) and{" "}
          <a href="https://resend.com/legal/privacy-policy" className="underline hover:text-foreground" rel="noopener noreferrer">
            Resend
          </a>{" "}
          (US), both acting as data processors. Transfers to the United States are safeguarded under the
          processors&apos; standard contractual clauses. We use your address only to send the Git of Anton email
          and never sell or share it with anyone else.
        </p>
        <p>
          Confirmed addresses are kept until you unsubscribe. Every weekly email includes a one-click unsubscribe
          link; unsubscribing marks your address as unsubscribed in Resend and in D1 so you receive no further
          emails. Unconfirmed addresses are deleted after 30 days.
        </p>
        <p>
          You have the right to request access to, correction of, or deletion of your email address at any time by
          emailing{" "}
          <a href="mailto:gitofanton@gmail.com" className="underline hover:text-foreground">
            gitofanton@gmail.com
          </a>
          . You also have the right to lodge a complaint with a supervisory authority.
        </p>
        <p>The signup form uses Cloudflare Turnstile to block bots. It loads only when you click into the form.</p>
        <h2 className="text-lg font-medium text-foreground">Visits</h2>
        <p>
          We count badge loads, preview-image loads, clicks out to GitHub and pages served. These counts store no
          IP address, cookie, browser details or location.
        </p>
      </div>
    </SiteShell>
  );
}
