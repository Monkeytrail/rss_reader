import { createHash } from 'crypto';
import Parser from 'rss-parser';
import { calculateReadingTime } from './utils';
import { CHROME_UA, fetchWithRetry, mapWithConcurrency } from './httpRetry';
import { expandHeyDesignerArticles, isHeyDesignerFeed } from './heydesigner';

const FEED_CONCURRENCY = 6;
const SHORTS_CONCURRENCY = 3;

const parser = new Parser({
  timeout: 10000,
  headers: {
    'User-Agent': 'AstroRSSReader/1.0',
  },
  customFields: {
    item: [
      ['media:group', 'mediaGroup'],
      ['media:thumbnail', 'mediaThumbnail'],
      ['yt:videoId', 'youtubeVideoId'],
    ],
  },
});

function isYouTubeFeed(feedUrl: string): boolean {
  return feedUrl.includes('youtube.com/feeds');
}

function isYouTubeShortSync(article: { link: string; title: string; summary?: string }): boolean {
  if (article.link.includes('/shorts/')) return true;
  const text = (article.title + ' ' + (article.summary ?? '')).toLowerCase();
  return /#shorts?\b/.test(text);
}

async function isYouTubeShortHttp(videoId: string): Promise<boolean> {
  try {
    const res = await fetchWithRetry(
      `https://www.youtube.com/shorts/${videoId}`,
      { redirect: 'follow', headers: { 'User-Agent': CHROME_UA } },
      5000,
      { retries: 1 },
    );
    return res.url.includes('/shorts/');
  } catch {
    return false;
  }
}

async function filterOutShorts(articles: Article[]): Promise<Article[]> {
  const ytArticles = articles.filter((a) => a.videoId);
  if (ytArticles.length === 0) return articles;

  const shortIds = new Set<string>();
  const needsHttpCheck: Article[] = [];

  for (const a of ytArticles) {
    if (isYouTubeShortSync(a)) {
      shortIds.add(a.id);
    } else {
      needsHttpCheck.push(a);
    }
  }

  if (needsHttpCheck.length > 0) {
    const results = await mapWithConcurrency(needsHttpCheck, SHORTS_CONCURRENCY, async (a) => ({
      id: a.id,
      isShort: await isYouTubeShortHttp(a.videoId!),
    }));
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value.isShort) {
        shortIds.add(r.value.id);
      }
    }
  }

  if (shortIds.size > 0) {
    console.log(`Filtered out ${shortIds.size} YouTube Shorts`);
  }

  return articles.filter((a) => !shortIds.has(a.id));
}

function extractYouTubeData(item: any): { thumbnail?: string; videoId?: string } {
  let thumbnail: string | undefined;
  let videoId: string | undefined;

  if (item.youtubeVideoId) {
    videoId = item.youtubeVideoId;
  } else if (item.link) {
    const match = item.link.match(/[?&]v=([^&]+)/);
    if (match) videoId = match[1];
  }

  if (item.mediaGroup?.['media:thumbnail']?.[0]?.['$']?.url) {
    thumbnail = item.mediaGroup['media:thumbnail'][0]['$'].url;
  } else if (videoId) {
    thumbnail = `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
  }

  return { thumbnail, videoId };
}

export interface Article {
  id: string;
  title: string;
  link: string;
  pubDate: Date;
  author?: string;
  content?: string;
  summary?: string;
  feedUrl: string;
  feedTitle: string;
  feedFavicon: string;
  category: string;
  categorySlug: string;
  readingTime: number;
  mediaType: 'article' | 'video';
  thumbnail?: string;
  videoId?: string;
}

export interface FeedSource {
  title: string;
  url: string;
  category: string;
  categorySlug: string;
  faviconUrl: string;
}

export interface FeedMeta {
  url: string;
  title: string;
  category: string;
  categorySlug: string;
  faviconUrl: string;
  lastArticleDate: Date | null;
  articleCount: number;
  isQuiet: boolean;
}

function getFaviconUrl(feedUrl: string): string {
  try {
    const domain = new URL(feedUrl).hostname;
    return `https://www.google.com/s2/favicons?domain=${domain}&sz=32`;
  } catch {
    return '/icons/default-feed.svg';
  }
}

export async function getAllFeedSources(): Promise<FeedSource[]> {
  const { getDb, initSchema } = await import('./discovery/db');
  await initSchema();
  const db = getDb();

  const result = await db.execute(
    `SELECT title, url, category_name, category_slug
     FROM feeds
     WHERE hidden = 0
     ORDER BY category_slug, sort_order`,
  );

  return result.rows.map((row) => ({
    title: row.title as string,
    url: row.url as string,
    category: row.category_name as string,
    categorySlug: row.category_slug as string,
    faviconUrl: getFaviconUrl(row.url as string),
  }));
}

// Cache fetched articles across pages during a single build
let cachedArticles: Article[] | null = null;

// Cache raw parsed feed data for getFeedMetadata
let cachedParsedFeeds: Map<string, any> | null = null;

// Cache feed errors during build
let cachedFeedErrors: Map<string, string> = new Map();

export interface FeedError {
  url: string;
  title: string;
  category: string;
  error: string;
}

export async function fetchAllFeeds(): Promise<Article[]> {
  if (cachedArticles) return cachedArticles;

  const sources = await getAllFeedSources();
  const lastGoodBodies = await loadLastGoodBodies();
  const freshBodies = new Map<string, string>();
  const articles: Article[] = [];
  cachedParsedFeeds = new Map();

  const results = await mapWithConcurrency(sources, FEED_CONCURRENCY, async (feed) => {
      try {
        const isYouTube = isYouTubeFeed(feed.url);
        let feedText: string;
        try {
          const feedResponse = await fetchWithRetry(
            feed.url,
            { headers: { 'User-Agent': isYouTube ? CHROME_UA : 'AstroRSSReader/1.0' } },
            10000,
            {
              retries: isYouTube ? 4 : 2,
              baseDelayMs: isYouTube ? 1000 : 500,
              // YouTube's feed endpoint intermittently 404s on valid channels and
              // recovers on retry, so don't give up on 404 the way we would elsewhere.
              retryOn404: isYouTube,
              onRetry: (attempt, error) => {
                const msg = error instanceof Error ? error.message : String(error);
                console.warn(`Retrying ${feed.title} (attempt ${attempt + 1}) after ${msg}`);
              },
            },
          );
          if (!feedResponse.ok) throw new Error(`HTTP ${feedResponse.status}`);
          feedText = await feedResponse.text();
          if (isYouTube) freshBodies.set(feed.url, feedText);
        } catch (error) {
          // YouTube's feed endpoint goes down for whole windows (every feed 404s for
          // longer than our retries span), so fall back to the last good copy.
          const lastGood = lastGoodBodies.get(feed.url);
          if (!lastGood) throw error;
          const msg = error instanceof Error ? error.message : String(error);
          console.warn(`Using last good copy of ${feed.title} after ${msg}`);
          cachedFeedErrors.set(feed.url, `${msg} (showing last good copy)`);
          feedText = lastGood;
        }
        const parsed = await parser.parseString(feedText);
        cachedParsedFeeds!.set(feed.url, parsed);
        const feedArticles: Article[] = [];

        const now = Date.now();
        for (const item of parsed.items.slice(0, 10)) {
          const pubDate = new Date(item.pubDate || item.isoDate || 0);
          if (pubDate.getTime() > now || pubDate.getTime() === 0) continue;

          const itemAny = item as any;
          const contentText =
            itemAny['content:encoded'] || item.content || item.contentSnippet || item.summary;

          let thumbnail: string | undefined;
          let videoId: string | undefined;
          let mediaType: 'article' | 'video' = 'article';

          if (isYouTube) {
            const ytData = extractYouTubeData(itemAny);
            thumbnail = ytData.thumbnail;
            videoId = ytData.videoId;
            mediaType = 'video';
          }

          feedArticles.push({
            id: createHash('sha256')
              .update(item.link || item.guid || item.title || '')
              .digest('base64url')
              .slice(0, 12),
            title: item.title || 'Untitled',
            link: item.link || '',
            pubDate,
            author: item.creator || itemAny.author,
            content: itemAny['content:encoded'] || item.content,
            summary: item.contentSnippet || item.summary,
            feedUrl: feed.url,
            feedTitle: feed.title,
            feedFavicon: feed.faviconUrl,
            category: feed.category,
            categorySlug: feed.categorySlug,
            readingTime: calculateReadingTime(contentText),
            mediaType,
            thumbnail,
            videoId,
          });
        }

        if (isHeyDesignerFeed(feed.url)) {
          return expandHeyDesignerArticles(feedArticles);
        }

        return feedArticles;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error(`Failed to fetch ${feed.title}: ${msg}`);
        cachedFeedErrors.set(feed.url, msg);
        return [];
      }
    });

  for (const result of results) {
    if (result.status === 'fulfilled') {
      articles.push(...result.value);
    }
  }

  const filtered = await filterOutShorts(articles);
  cachedArticles = filtered.sort((a, b) => b.pubDate.getTime() - a.pubDate.getTime());

  // Record feed health snapshot to Turso (build-time only)
  if (typeof window === 'undefined') {
    await recordFeedHealthSnapshot(sources);
    await saveLastGoodBodies(freshBodies);
  }

  return cachedArticles;
}

async function loadLastGoodBodies(): Promise<Map<string, string>> {
  try {
    const { getDb } = await import('./discovery/db');
    const result = await getDb().execute(
      `SELECT url, last_good_body FROM feeds WHERE hidden = 0 AND last_good_body IS NOT NULL`,
    );
    return new Map(result.rows.map((row) => [row.url as string, row.last_good_body as string]));
  } catch (error) {
    console.error('Failed to load last good feed copies:', error);
    return new Map();
  }
}

async function saveLastGoodBodies(bodies: Map<string, string>): Promise<void> {
  if (bodies.size === 0) return;
  try {
    const { getDb } = await import('./discovery/db');
    await getDb().batch(
      [...bodies].map(([url, body]) => ({
        sql: `UPDATE feeds SET last_good_body = ? WHERE url = ?`,
        args: [body, url],
      })),
    );
  } catch (error) {
    console.error('Failed to save last good feed copies:', error);
  }
}

function getLatestArticleDate(items: any[] | undefined): Date | null {
  if (!items || items.length === 0) return null;
  const dates = items
    .map((item) => new Date(item.pubDate || item.isoDate || 0))
    .filter((date) => !isNaN(date.getTime()) && date.getTime() > 0)
    .sort((a, b) => b.getTime() - a.getTime());
  return dates[0] || null;
}

async function recordFeedHealthSnapshot(sources: FeedSource[]): Promise<void> {
  try {
    const { getDb, initSchema } = await import('./discovery/db');
    await initSchema();
    const db = getDb();

    const buildTime = new Date().toISOString();
    const statements = [];

    for (const source of sources) {
      const parsed = cachedParsedFeeds?.get(source.url);
      const errorMsg = cachedFeedErrors.get(source.url);

      let status: 'success' | 'error' | 'quiet' = 'success';
      let articleCount = 0;
      let lastArticleDate: string | null = null;

      if (errorMsg) {
        status = 'error';
      } else if (parsed) {
        articleCount = parsed.items?.length || 0;
        const latestDate = getLatestArticleDate(parsed.items);
        if (latestDate) {
          lastArticleDate = latestDate.toISOString();
          if (Math.floor((Date.now() - latestDate.getTime()) / 86400000) > QUIET_THRESHOLD_DAYS) {
            status = 'quiet';
          }
        }
      }

      statements.push({
        sql: `INSERT INTO feed_health_snapshots (feed_url, build_time, status, error_message, article_count, last_article_date) VALUES (?, ?, ?, ?, ?, ?)`,
        args: [source.url, buildTime, status, errorMsg || null, articleCount, lastArticleDate],
      });
    }

    if (statements.length > 0) {
      await db.batch(statements);
    }
  } catch (error) {
    console.error('Failed to record feed health:', error);
  }
}

// Display order matching feeds.json; unlisted categories appear at the end
const CATEGORY_ORDER: string[] = [
  'pc-gaming',
  'tech-longreads',
  'tech-bloggers',
  'ux-ui',
  'webdevelopment',
  'smart-home',
  'ai',
  'linux-pi',
  'comics',
  'football',
  'bikepacking',
  'music',
  'entertainment',
  'culinair',
  'board-games',
  'sverige',
  'discovered',
  'youtube',
];

export async function getCategories() {
  const sources = await getAllFeedSources();
  const categories = new Map<string, { name: string; slug: string }>();

  for (const source of sources) {
    if (!categories.has(source.categorySlug)) {
      categories.set(source.categorySlug, {
        name: source.category,
        slug: source.categorySlug,
      });
    }
  }

  return Array.from(categories.values()).sort((a, b) => {
    const ai = CATEGORY_ORDER.indexOf(a.slug);
    const bi = CATEGORY_ORDER.indexOf(b.slug);
    return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
  });
}

// Categories that have at least one article in this build; used for nav and category pages.
export async function getNonEmptyCategories() {
  const [categories, articles] = await Promise.all([getCategories(), fetchAllFeeds()]);
  const slugsWithArticles = new Set(articles.map((a) => a.categorySlug));
  return categories.filter((cat) => slugsWithArticles.has(cat.slug));
}

const QUIET_THRESHOLD_DAYS = 28;

export async function getFeedMetadata(): Promise<FeedMeta[]> {
  // Ensure feeds have been fetched first so we can use the cache
  await fetchAllFeeds();

  const sources = await getAllFeedSources();
  const now = new Date();
  const metadata: FeedMeta[] = [];

  for (const source of sources) {
    let lastArticleDate: Date | null = null;
    let articleCount = 0;

    const parsed = cachedParsedFeeds?.get(source.url);
    if (parsed) {
      articleCount = parsed.items?.length || 0;
      lastArticleDate = getLatestArticleDate(parsed.items);
    }

    const daysSinceLastArticle = lastArticleDate
      ? Math.floor((now.getTime() - lastArticleDate.getTime()) / 86400000)
      : Infinity;

    metadata.push({
      url: source.url,
      title: source.title,
      category: source.category,
      categorySlug: source.categorySlug,
      faviconUrl: source.faviconUrl,
      lastArticleDate,
      articleCount,
      isQuiet: daysSinceLastArticle > QUIET_THRESHOLD_DAYS,
    });
  }

  return metadata;
}

export async function getHiddenFeeds(): Promise<{ title: string; url: string; category: string }[]> {
  try {
    const { getDb, initSchema } = await import('./discovery/db');
    await initSchema();
    const db = getDb();

    const result = await db.execute(
      'SELECT title, url, category_name FROM feeds WHERE hidden = 1 ORDER BY category_name, title',
    );

    return result.rows.map((row) => ({
      title: row.title as string,
      url: row.url as string,
      category: row.category_name as string,
    }));
  } catch {
    return [];
  }
}

export async function getFeedErrors(): Promise<FeedError[]> {
  await fetchAllFeeds();

  const sources = await getAllFeedSources();
  const errors: FeedError[] = [];

  for (const [url, errorMsg] of cachedFeedErrors.entries()) {
    const source = sources.find((s) => s.url === url);
    errors.push({
      url,
      title: source?.title || url,
      category: source?.category || 'Unknown',
      error: errorMsg,
    });
  }

  return errors;
}
