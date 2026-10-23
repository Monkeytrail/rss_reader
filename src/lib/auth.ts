import { jsonResponse } from './httpResponse';

export interface IdentityUser {
  id: string;
  email?: string;
}

// Verifies the Netlify Identity access token sent as `Authorization: Bearer <jwt>`
// by asking the site's Identity (GoTrue) endpoint who it belongs to. v2 functions
// don't get `context.clientContext.user`, so this is the supported way to check it.
export async function getIdentityUser(req: Request): Promise<IdentityUser | null> {
  const auth = req.headers.get('authorization');
  if (!auth?.startsWith('Bearer ')) return null;

  const siteUrl = process.env.URL ?? new URL(req.url).origin;
  try {
    const res = await fetch(`${siteUrl}/.netlify/identity/user`, {
      headers: { Authorization: auth },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const user = await res.json();
    return typeof user?.id === 'string' ? { id: user.id, email: user.email } : null;
  } catch {
    return null;
  }
}

export function unauthorizedResponse(): Response {
  return jsonResponse({ error: 'Unauthorized' }, 401);
}

// Only let the URL-fetching functions reach ordinary web pages.
export function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}
