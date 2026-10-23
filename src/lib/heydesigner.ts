import { createHash } from 'crypto';
import { JSDOM } from 'jsdom';
import type { Article } from './feeds';
import { calculateReadingTime } from './utils';
import { fetchWithRetry, mapWithConcurrency } from './httpRetry';

// HeyDesigner's RSS publishes one item per day pointing at a daily roundup page
// (e.g. https://heydesigner.com/2026-10-22/). We fetch each roundup page and
// split it into one article per curated link so they show up individually.

const DAY_PAGE_CONCURRENCY = 3;
const DAY_PAGE_PATTERN = /^https:\/\/heydesigner\.com\/(\d{4}-\d{2}-\d{2})\/?$/;

export function isHeyDesignerFeed(feedUrl: string): boolean {
  return feedUrl.startsWith('https://heydesigner.com/');
}

function stripUtm(link: string): string {
  try {
    const url = new URL(link);
    url.searchParams.delete('utm_source');
    return url.toString();
  } catch {
    return link;
  }
}

async function expandDayPage(day: Article): Promise<Article[]> {
  const res = await fetchWithRetry(day.link, { headers: { 'User-Agent': 'AstroRSSReader/1.0' } }, 10000);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  // The page also lists earlier days below; only take the section for this day.
  const date = day.link.match(DAY_PAGE_PATTERN)![1];
  const { document } = new JSDOM(await res.text()).window;
  const section = document.querySelector(`section[data-view]:has(time[datetime^="${date}"])`);
  if (!section) throw new Error(`no section for ${date}`);

  const links = [...section.querySelectorAll<HTMLAnchorElement>('a.link-title')].filter(
    (a) => a.rel !== 'sponsored',
  );

  return links.map((a, i) => {
    const li = a.closest('li');
    const link = stripUtm(a.href);
    const summary = li?.querySelector('.summary')?.textContent?.trim() || undefined;
    const author = li?.querySelector('cite')?.textContent?.replace(/^\s*by\s+/i, '').trim() || undefined;

    return {
      ...day,
      id: createHash('sha256').update(link).digest('base64url').slice(0, 12),
      title: a.textContent?.trim() || 'Untitled',
      link,
      // Keep the roundup's order within the day: newest-first sort puts index 0 on top.
      pubDate: new Date(day.pubDate.getTime() - i * 1000),
      author,
      content: undefined,
      summary,
      readingTime: calculateReadingTime(summary),
    };
  });
}

// Replaces each daily-roundup article with the individual links on that page.
// Non-roundup items (e.g. newsletter issues) and pages that fail to load are kept as-is.
export async function expandHeyDesignerArticles(articles: Article[]): Promise<Article[]> {
  const results = await mapWithConcurrency(articles, DAY_PAGE_CONCURRENCY, async (article) =>
    DAY_PAGE_PATTERN.test(article.link) ? expandDayPage(article) : [article],
  );

  return results.flatMap((r, i) => {
    if (r.status === 'fulfilled' && r.value.length > 0) return r.value;
    if (r.status === 'rejected') {
      const msg = r.reason instanceof Error ? r.reason.message : String(r.reason);
      console.warn(`HeyDesigner: failed to expand ${articles[i].link}: ${msg}`);
    }
    return [articles[i]];
  });
}
