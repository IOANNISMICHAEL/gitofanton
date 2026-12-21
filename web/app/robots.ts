import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/data";

export const dynamic = "force-static";

const DISALLOW = ["/api/", "/data/pages/", "/data/cards/"];

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      { userAgent: "*", allow: "/", disallow: DISALLOW },
      // Heavy crawlers: slowed so Worker requests stay inside the plan's included 10M a month.
      // A named group replaces "*", so each repeats the disallow list.
      { userAgent: "ShapBot", allow: "/", disallow: DISALLOW, crawlDelay: 5 },
      { userAgent: "AhrefsBot", allow: "/", disallow: DISALLOW, crawlDelay: 10 },
    ],
    sitemap: `${SITE_URL}/sitemap.xml`,
    host: SITE_URL,
  };
}
