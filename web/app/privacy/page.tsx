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
          If you sign up for the weekly email, we store your email address, the time you signed up and the page
          you signed up on. Nothing else. We use it only to send the Git of Anton email, never sell or share it,
          and every email will have an unsubscribe link. To have your address removed before then, open an issue
          titled &quot;Remove my email&quot; on{" "}
          <a href="https://github.com/IOANNISMICHAEL/gitofanton/issues" className="underline hover:text-foreground">the project&apos;s GitHub</a>{" "}
          (do not include your address) and we will reply with a private way to confirm it.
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
