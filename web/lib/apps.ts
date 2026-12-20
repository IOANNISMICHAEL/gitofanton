// Shared definitions for /apps/ and /apps/[platform]/ (phase 5).
import appsConfig from "../../config/apps.json";

export const APPS_ENABLED = Boolean(appsConfig.enabled);

export const APP_PLATFORMS = [
  { id: "android", label: "Android", os: "Android", blurb: "Open-source Android apps shipping APK releases on GitHub." },
  { id: "ios", label: "iOS", os: "iOS", blurb: "Open-source iOS apps shipping IPA releases on GitHub." },
  { id: "macos", label: "macOS", os: "macOS", blurb: "Open-source macOS apps with DMG, PKG, or Darwin releases on GitHub." },
  { id: "windows", label: "Windows", os: "Windows", blurb: "Open-source Windows apps with EXE, MSI, or Windows releases on GitHub." },
  { id: "linux", label: "Linux", os: "Linux", blurb: "Open-source Linux apps with AppImage, DEB, RPM, Flatpak, or Linux releases on GitHub." },
] as const;

export type AppPlatformId = (typeof APP_PLATFORMS)[number]["id"];

export type AppEntry = {
  n: string;
  d: string | null;
  s: number;
  g: number;
  platforms: AppPlatformId[];
  tag: string;
  released: string;
  url: string;
  icon: string | null;
  iconPath?: string;
  a: string | null;
};

export type AppsData = {
  generatedAt: string;
  apps: AppEntry[];
};

export const isAppPlatform = (id: string): id is AppPlatformId =>
  APP_PLATFORMS.some((p) => p.id === id);

export const appPlatformOf = (id: AppPlatformId) =>
  APP_PLATFORMS.find((p) => p.id === id)!;

export const appPlatformLabel = (id: AppPlatformId) => appPlatformOf(id).label;

export const appsHref = (platform?: AppPlatformId) =>
  platform ? `/apps/${platform}/` : "/apps/";
