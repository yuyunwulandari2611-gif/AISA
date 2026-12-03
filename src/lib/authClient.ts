import type { SessionUser } from '../types/cbt.ts';

// In-memory auth token store (never persisted in localStorage or sessionStorage)
let inMemoryToken: string | null = null;

export function setAuthToken(token: string | null) {
  inMemoryToken = token;
}

export function getAuthToken(): string | null {
  return inMemoryToken;
}

export function authFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (inMemoryToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${inMemoryToken}`);
  }
  if (!headers.has('X-Requested-With')) {
    headers.set('X-Requested-With', 'TUNTAS-SPA');
  }
  return fetch(input, {
    ...init,
    credentials: init.credentials ?? 'same-origin',
    headers,
  });
}

export async function restoreServerSession(): Promise<{
  authenticated: boolean;
  user: SessionUser | null;
  token?: string;
}> {
  try {
    const res = await fetch('/api/auth/session', {
      credentials: 'same-origin',
      headers: {
        'X-Requested-With': 'TUNTAS-SPA',
      },
    });
    if (!res.ok) {
      inMemoryToken = null;
      return { authenticated: false, user: null };
    }
    const data = (await res.json()) as {
      authenticated?: boolean;
      user?: SessionUser | null;
      token?: string;
    };
    if (data.authenticated && data.user && data.token) {
      inMemoryToken = data.token;
      return { authenticated: true, user: data.user, token: data.token };
    }
    inMemoryToken = null;
    return { authenticated: false, user: null };
  } catch {
    return { authenticated: false, user: null };
  }
}

export async function logoutServerSession(): Promise<void> {
  try {
    await authFetch('/api/auth/logout', { method: 'POST' });
  } catch {
    // Clear local state regardless of transient network errors
  } finally {
    inMemoryToken = null;
  }
}

