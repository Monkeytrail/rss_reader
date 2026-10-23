import type { Context } from "@netlify/functions";
import { jsonResponse } from '../../src/lib/httpResponse';
import { getIdentityUser, unauthorizedResponse } from '../../src/lib/auth';

export default async (req: Request, context: Context) => {
  if (!(await getIdentityUser(req))) return unauthorizedResponse();

  const url = new URL(req.url);
  const youtubeUrl = url.searchParams.get("url");

  if (!youtubeUrl || !isYouTubeUrl(youtubeUrl)) {
    return jsonResponse({ error: "Missing or non-YouTube url parameter" }, 400);
  }

  try {
    const response = await fetch(youtubeUrl, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; RSSReader/1.0)" },
    });

    const html = await response.text();
    const channelIdMatch = html.match(/"channelId":"([^"]+)"/);
    const channelNameMatch = html.match(/"author":"([^"]+)"/);

    if (!channelIdMatch) {
      return jsonResponse({ error: "Could not find channel ID" }, 404);
    }

    const channelId = channelIdMatch[1];
    const channelName = channelNameMatch ? channelNameMatch[1] : "Unknown";
    const feedUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`;

    return jsonResponse({ channelId, channelName, feedUrl });
  } catch {
    return jsonResponse({ error: "Failed to fetch YouTube page" }, 500);
  }
};

function isYouTubeUrl(value: string): boolean {
  try {
    const { protocol, hostname } = new URL(value);
    return (protocol === "https:" || protocol === "http:") && (hostname === "youtube.com" || hostname.endsWith(".youtube.com"));
  } catch {
    return false;
  }
}
