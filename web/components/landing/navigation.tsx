"use client";

import { useState, useEffect } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ChevronDown, Menu, X } from "lucide-react";
import { SearchDialog } from "@/components/search/search-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { APPS_ENABLED } from "@/lib/apps";

const discoverLinks = [
  {
    name: "Trending",
    href: "/trending/",
    description: "Fastest-growing repos, adjusted for size",
  },
  {
    name: "Rising",
    href: "/rising/",
    description: "New repos created in the last 90 days",
  },
  {
    name: "Gems",
    href: "/gems/",
    description: "Smaller repos (50–2,000 stars), fast growth",
  },
];

const primaryLinks = [
  ...(APPS_ENABLED ? [{ name: "Apps", href: "/apps/" }] : []),
  { name: "Toolbox", href: "/toolbox/" },
  { name: "Radar", href: "/radar/" },
  { name: "News", href: "/news/" },
];

const secondaryLinks = [
  { name: "Kits", href: "/kits/" },
  { name: "Categories", href: "/categories/" },
  { name: "About", href: "/about/" },
];

function isRouteActive(pathname: string, href: string) {
  const base = href.replace(/\/$/, "");
  return pathname === href || pathname === base || pathname.startsWith(`${base}/`);
}

export function Navigation() {
  const pathname = usePathname() ?? "/";
  const [isScrolled, setIsScrolled] = useState(false);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);

  const isDiscoverActive = discoverLinks.some((link) => isRouteActive(pathname, link.href));

  useEffect(() => {
    const handleScroll = () => {
      setIsScrolled(window.scrollY > 20);
    };
    handleScroll();
    window.addEventListener("scroll", handleScroll, { passive: true });
    return () => window.removeEventListener("scroll", handleScroll);
  }, []);

  useEffect(() => {
    if (!isMobileMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setIsMobileMenuOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isMobileMenuOpen]);

  return (
    <header
      className={`fixed z-50 transition-all duration-500 ${
        isScrolled
          ? "top-4 left-4 right-4"
          : "top-0 left-0 right-0"
      }`}
    >
      <nav
        className={`relative z-50 mx-auto transition-all duration-500 ${
          isScrolled && !isMobileMenuOpen
            ? "bg-background/80 backdrop-blur-xl border border-foreground/10 rounded-2xl shadow-lg max-w-[1200px]"
            : "bg-transparent max-w-[1400px]"
        }`}
      >
        <div
          className={`flex items-center justify-between transition-all duration-500 px-6 lg:px-8 ${
            isScrolled ? "h-14" : "h-20"
          }`}
        >
          <Link href="/" className="flex items-center gap-2 group shrink-0">
            <span className={`cursor-blink font-display tracking-tight text-foreground text-glow transition-all duration-500 ${isScrolled ? "text-xl" : "text-2xl"}`}>Git of Anton</span>
          </Link>

          <div className="hidden lg:flex items-center gap-7">
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger
                className={`inline-flex items-center gap-1 text-sm transition-colors duration-300 relative group outline-none cursor-pointer ${
                  isDiscoverActive ? "text-foreground" : "text-foreground/70 hover:text-foreground"
                }`}
              >
                Discover
                <ChevronDown
                  className="size-3.5 transition-transform duration-200 group-data-[state=open]:rotate-180"
                  aria-hidden
                />
                <span
                  className={`absolute -bottom-1 left-0 h-px bg-foreground transition-all duration-300 ${
                    isDiscoverActive ? "w-full" : "w-0 group-hover:w-full group-data-[state=open]:w-full"
                  }`}
                />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                sideOffset={12}
                className="w-72 rounded-xl border border-foreground/10 bg-background/95 p-1.5 backdrop-blur-xl shadow-xl"
              >
                {discoverLinks.map((link) => {
                  const active = isRouteActive(pathname, link.href);
                  return (
                    <DropdownMenuItem
                      key={link.name}
                      asChild
                      className="rounded-lg p-0 cursor-pointer focus:bg-foreground/10 focus:text-foreground"
                    >
                      <Link
                        href={link.href}
                        aria-current={active ? "page" : undefined}
                        className="flex w-full flex-col items-start gap-0.5 px-3 py-2.5"
                      >
                        <span className={`text-sm font-medium ${active ? "text-foreground" : "text-foreground/90"}`}>
                          {link.name}
                        </span>
                        <span className="text-xs text-muted-foreground leading-snug">
                          {link.description}
                        </span>
                      </Link>
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>

            {primaryLinks.map((link) => {
              const active = isRouteActive(pathname, link.href);
              return (
                <Link
                  key={link.name}
                  href={link.href}
                  aria-current={active ? "page" : undefined}
                  className={`text-sm transition-colors duration-300 relative group ${
                    active ? "text-foreground" : "text-foreground/70 hover:text-foreground"
                  }`}
                >
                  {link.name}
                  <span
                    className={`absolute -bottom-1 left-0 h-px bg-foreground transition-all duration-300 ${
                      active ? "w-full" : "w-0 group-hover:w-full"
                    }`}
                  />
                </Link>
              );
            })}
            <SearchDialog />
          </div>

          <div className="flex items-center gap-1 lg:hidden">
            <SearchDialog compact />
            <button
              type="button"
              onClick={() => setIsMobileMenuOpen((open) => !open)}
              className="p-2 text-foreground"
              aria-label="Toggle menu"
              aria-expanded={isMobileMenuOpen}
            >
              {isMobileMenuOpen ? <X className="w-6 h-6" /> : <Menu className="w-6 h-6" />}
            </button>
          </div>
        </div>
      </nav>

      <div
        data-lenis-prevent
        aria-hidden={!isMobileMenuOpen}
        className={`lg:hidden fixed inset-0 bg-background z-40 overflow-y-auto overscroll-contain transition-all duration-300 ${
          isMobileMenuOpen
            ? "opacity-100 visible pointer-events-auto"
            : "opacity-0 invisible pointer-events-none"
        }`}
        style={{ top: 0 }}
      >
        <div className="flex min-h-full flex-col px-6 sm:px-8 pt-24 sm:pt-28 pb-10">
          <div className="flex flex-col gap-3">
            <p className="font-mono text-xs uppercase tracking-[0.18em] text-muted-foreground mb-1">
              Discover
            </p>
            {discoverLinks.map((link, i) => {
              const active = isRouteActive(pathname, link.href);
              return (
                <Link
                  key={link.name}
                  href={link.href}
                  aria-current={active ? "page" : undefined}
                  onClick={() => setIsMobileMenuOpen(false)}
                  className={`text-3xl sm:text-4xl font-display transition-all duration-300 ${
                    active ? "text-foreground" : "text-foreground/80 hover:text-foreground"
                  } ${
                    isMobileMenuOpen
                      ? "opacity-100 translate-y-0"
                      : "opacity-0 translate-y-3"
                  }`}
                  style={{ transitionDelay: isMobileMenuOpen ? `${i * 40}ms` : "0ms" }}
                >
                  {link.name}
                </Link>
              );
            })}
          </div>

          <div className="my-6 border-t border-foreground/10" />

          <div className="flex flex-col gap-3">
            {primaryLinks.map((link, i) => {
              const active = isRouteActive(pathname, link.href);
              return (
                <Link
                  key={link.name}
                  href={link.href}
                  aria-current={active ? "page" : undefined}
                  onClick={() => setIsMobileMenuOpen(false)}
                  className={`text-3xl sm:text-4xl font-display transition-all duration-300 ${
                    active ? "text-foreground" : "text-foreground/80 hover:text-foreground"
                  } ${
                    isMobileMenuOpen
                      ? "opacity-100 translate-y-0"
                      : "opacity-0 translate-y-3"
                  }`}
                  style={{ transitionDelay: isMobileMenuOpen ? `${(discoverLinks.length + i) * 40}ms` : "0ms" }}
                >
                  {link.name}
                </Link>
              );
            })}
          </div>

          <div className="mt-auto pt-8 border-t border-foreground/10 flex flex-wrap gap-x-6 gap-y-3">
            {secondaryLinks.map((link) => {
              const active = isRouteActive(pathname, link.href);
              return (
                <Link
                  key={link.name}
                  href={link.href}
                  aria-current={active ? "page" : undefined}
                  onClick={() => setIsMobileMenuOpen(false)}
                  className={`text-sm transition-colors ${
                    active ? "text-foreground" : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {link.name}
                </Link>
              );
            })}
          </div>
        </div>
      </div>
    </header>
  );
}
