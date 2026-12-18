import { ApolloServer } from '@apollo/server';
import { expressMiddleware } from '@as-integrations/express5';
import { ApolloServerPluginDrainHttpServer } from '@apollo/server/plugin/drainHttpServer';
import express from 'express';
import http from 'http';
import cors from 'cors';
import { databaseIsUp } from './db/mongodb';
import { isAuth } from './middleware/isAuth';
import { securityHeaders } from './middleware/securityHeaders';
import { createAuthRateLimit } from './middleware/rateLimit';
import { queryLimits } from './middleware/queryLimits';
import { calendarFeed, calendarFeedRateLimit } from './routes/calendarFeed';
import { schema } from './schema';
import { formatError } from './utils/errors';

// CORS_ORIGINS is a comma-separated list of front-end origins; CLIENT_URL is always allowed too
const allowedOrigins = () =>
  [process.env.CORS_ORIGINS, process.env.CLIENT_URL ?? 'http://localhost:5173']
    .flatMap(value => (value ?? '').split(','))
    .map(origin => origin.trim().replace(/\/$/, ''))
    .filter(Boolean);

// Builds the express app and Apollo server without listening or connecting to the database
export const createApp = async () => {
  const app = express();
  // Don't tell every caller which framework answers
  app.disable('x-powered-by');
  app.use(securityHeaders);

  // Behind a proxy or load balancer the client IP comes from X-Forwarded-For, which rate limiting
  // relies on. TRUST_PROXY is the number of proxies in front of the API (or an Express trust proxy value)
  if (process.env.TRUST_PROXY) {
    const hops = Number(process.env.TRUST_PROXY);
    app.set('trust proxy', Number.isInteger(hops) ? hops : process.env.TRUST_PROXY);
  }

  // The browser app reaches the API through its own origin (a Netlify rewrite, or Vite's dev proxy),
  // so cross-origin requests are only for the origins listed here
  app.use(
    cors({
      origin: allowedOrigins(),
      credentials: true,
      methods: ['POST', 'GET', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization']
    })
  );

  // Calendar apps fetch the feed with nothing but its address, so it comes before sign-in checks
  app.get('/cal/:file', calendarFeedRateLimit, calendarFeed);

  // For the host's health check: no sign-in, no rate limit, and nothing in the body but the result
  app.get('/health', async (_req, res) => {
    const ok = await databaseIsUp();
    res
      .set('Cache-Control', 'no-store')
      .status(ok ? 200 : 503)
      .json({ ok });
  });

  app.use(isAuth);

  const httpServer = http.createServer(app);
  // Introspection follows Apollo's default: off when NODE_ENV is production
  const server = new ApolloServer({
    schema,
    formatError,
    validationRules: [queryLimits],
    // Off, so every operation arrives as its text: the rate limits read that text to count sign-ins
    // and resets, and an operation sent as a hash of one sent earlier would get round them. The app
    // doesn't send hashes
    persistedQueries: false,
    // No "Did you mean ...?" in production, which would name parts of the schema introspection hides
    validationOptions: { hideSuggestions: process.env.NODE_ENV === 'production' },
    plugins: [ApolloServerPluginDrainHttpServer({ httpServer })]
  });

  await server.start();

  app.use(
    '/graphql',
    express.json(),
    createAuthRateLimit(),
    expressMiddleware(server, {
      context: async ({ req }) => {
        return req;
      }
    })
  );

  return { app, httpServer, server };
};
