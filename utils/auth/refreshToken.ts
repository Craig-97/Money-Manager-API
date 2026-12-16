import crypto from 'crypto';
import type { Request, Response } from 'express';
import { DAY_MS } from '../dates/recurrence';
import { hashToken } from './hashToken';

const REFRESH_COOKIE = 'mm_refresh';
const REFRESH_TOKEN_DAYS = 30;
// A person signed in on more devices than this loses the one that was signed in longest ago
// (each device can also hold one used token for a moment, so this is twice the device count)
export const MAX_REFRESH_TOKENS = 20;
// How long a used refresh token can be presented again without it counting as theft: long enough for
// two tabs refreshing together or a reply that was lost and retried
export const REFRESH_GRACE_MS = 10 * 1000;

// A new sign-in gets a random token. A refresh passes the hash of the token it replaces, and gets a
// token worked out from it, so the same used token always leads to the same replacement and a
// repeat within the grace period can be given the cookie the first use set, not a second session.
export const createRefreshToken = (replacing?: string) => {
  const token = replacing
    ? crypto
        .createHmac('sha256', process.env.JWT_KEY as string)
        .update(`refresh:${replacing}`)
        .digest('hex')
    : crypto.randomBytes(48).toString('hex');
  return {
    token,
    hash: hashToken(token),
    expires: new Date(Date.now() + REFRESH_TOKEN_DAYS * DAY_MS)
  };
};

// The cookie is only sent to /graphql, never read by scripts, and goes with same-site requests
// only. The Netlify rewrite makes /graphql first-party, which is what lets SameSite=Lax work.
const cookieOptions = () => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  path: '/graphql'
});

export const setRefreshCookie = (res: Response, token: string) =>
  res.cookie(REFRESH_COOKIE, token, { ...cookieOptions(), maxAge: REFRESH_TOKEN_DAYS * DAY_MS });

export const clearRefreshCookie = (res: Response) =>
  res.clearCookie(REFRESH_COOKIE, cookieOptions());

// Reads one cookie from the Cookie header, so the API doesn't need a cookie-parsing dependency
export const readRefreshCookie = (req: Request) => {
  const header = req.get('Cookie');
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index !== -1 && part.slice(0, index).trim() === REFRESH_COOKIE) {
      try {
        return decodeURIComponent(part.slice(index + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
};
