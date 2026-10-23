// Client-side fetch for our Netlify functions: attaches the logged-in user's
// Netlify Identity token so the function can verify who is calling.

const INIT_TIMEOUT_MS = 5000;

function storedUser(): any {
  try {
    const raw = localStorage.getItem('gotrue.user');
    return raw && raw !== 'null' ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

// The widget only exposes the user after its async 'init'. Early calls (e.g. the
// sync pull on page load) wait for that so they get a refreshed, non-expired token.
function waitForIdentityInit(identity: any): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, INIT_TIMEOUT_MS);
    identity.on('init', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function getAuthToken(): Promise<string | null> {
  const identity = (window as any).netlifyIdentity;
  if (identity) {
    if (!identity.currentUser() && storedUser()) await waitForIdentityInit(identity);
    const user = identity.currentUser();
    if (user) {
      try {
        return await user.jwt();
      } catch {
        // fall through to the stored token
      }
    }
  }
  return storedUser()?.token?.access_token ?? null;
}

export async function authFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const token = await getAuthToken();
  const headers = new Headers(init.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  return fetch(input, { ...init, headers });
}
