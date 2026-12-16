import type { NextFunction, Request, Response } from 'express';

// Nothing the API sends is a page, so a page loaded from it may load nothing, and nothing may
// frame it
const API_CSP = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/*
 * Headers that limit what a browser does with the API's responses. They are set before CORS and
 * everything else, so every response carries them, preflights and errors included. A few headers
 * written here instead of the helmet package, since the API sends only JSON and calendar files.
 *
 * The one page the API serves is Apollo's sandbox, in development, which needs scripts and frames
 * of its own, so it is left out of the policy there.
 */
export const securityHeaders = (req: Request, res: Response, next: NextFunction) => {
  const sandbox =
    process.env.NODE_ENV !== 'production' &&
    req.method === 'GET' &&
    /^\/graphql\/?$/i.test(req.path) &&
    !!req.headers.accept?.includes('text/html');

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (!sandbox) res.setHeader('Content-Security-Policy', API_CSP);
  next();
};
