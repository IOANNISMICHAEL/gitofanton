import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppsPage, appsMetadata } from "@/components/apps/apps-page";
import { APP_PLATFORMS, isAppPlatform } from "@/lib/apps";

export function generateStaticParams() {
  return APP_PLATFORMS.map((p) => ({ platform: p.id }));
}

export async function generateMetadata({ params }: { params: Promise<{ platform: string }> }): Promise<Metadata> {
  const { platform } = await params;
  if (!isAppPlatform(platform)) return { title: "Not found", robots: { index: false } };
  return appsMetadata(platform);
}

export default async function PlatformAppsPage({ params }: { params: Promise<{ platform: string }> }) {
  const { platform } = await params;
  if (!isAppPlatform(platform)) notFound();
  return <AppsPage platform={platform} />;
}
