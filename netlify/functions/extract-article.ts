import type { Context } from '@netlify/functions';
import { Readability } from '@mozilla/readability';
import { JSDOM } from 'jsdom';
import createDOMPurify from 'dompurify';
import { errorMessage, jsonResponse } from '../../src/lib/httpResponse';
import { getIdentityUser, isHttpUrl, unauthorizedResponse } from '../../src/lib/auth';
import { createArticleSanitizer } from '../../src/lib/sanitizeHtml';

const sanitizeHtml = createArticleSanitizer(createDOMPurify(new JSDOM('').window));

export default async (req: Request, _context: Context) => {
  if (!(await getIdentityUser(req))) return unauthorizedResponse();

  const url = new URL(req.url);
  const articleUrl = url.searchParams.get('url');

  if (!articleUrl || !isHttpUrl(articleUrl)) {
    return jsonResponse({ error: 'Missing or invalid url parameter' }, 400);
  }

  try {
    const response = await fetch(articleUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'gzip, deflate, br',
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch: ${response.status}`);
    }

    const html = await response.text();
    const dom = new JSDOM(html, { url: articleUrl });
    const reader = new Readability(dom.window.document);
    const article = reader.parse();

    if (!article) {
      return jsonResponse({ error: 'Could not extract article content' }, 422);
    }

    const cleanContent = sanitizeHtml(article.content ?? '');

    return jsonResponse(
      {
        title: article.title,
        byline: article.byline,
        content: cleanContent,
        excerpt: article.excerpt,
        siteName: article.siteName,
        length: article.length,
        readingTime: Math.ceil((article.length ?? 0) / 200),
        originalUrl: articleUrl,
      },
      200,
      { 'Cache-Control': 'private, max-age=3600' },
    );
  } catch (error) {
    return jsonResponse({ error: 'Failed to extract article', message: errorMessage(error) }, 500);
  }
};
