import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { env } from './config/env.js';
import { errorHandler } from './middleware/errorHandler.js';
import { forwardedClient } from './middleware/forwardedClient.js';
import { notFoundHandler } from './middleware/notFoundHandler.js';
import { requestContext } from './middleware/requestContext.js';
import { apiRateLimiter } from './middleware/rateLimiter.js';
import accessRequestRoutes from './routes/accessRequestRoutes.js';
import activityRoutes from './routes/activityRoutes.js';
import attachmentRoutes from './routes/attachmentRoutes.js';
import authRoutes from './routes/authRoutes.js';
import boardRoutes from './routes/boardRoutes.js';
import cardRoutes from './routes/cardRoutes.js';
import commentRoutes from './routes/commentRoutes.js';
import healthRoutes from './routes/healthRoutes.js';
import inviteRoutes from './routes/inviteRoutes.js';
import listRoutes from './routes/listRoutes.js';
import noteRoutes from './routes/noteRoutes.js';
import notificationRoutes from './routes/notificationRoutes.js';
import searchRoutes from './routes/searchRoutes.js';
import workspaceRoutes, { workspacesRouter } from './routes/workspaceRoutes.js';

const app = express();

// The client's address (rate limits are per address) comes from X-Forwarded-For only as far back
// as TRUST_PROXY proxies the deployment declared (src/config/env.js); with 0, from the
// connection itself, and a forwarded header sent by a client is never believed.
app.set('trust proxy', env.trustProxy);

// Before anything reads req.ip: behind the Cloudflare Pages /api forwarder, the client's address
// is the one the forwarder sends with the shared FORWARDER_SECRET; without a matching secret its
// headers are ignored (and always removed), so the rule above applies unchanged
// (src/middleware/forwardedClient.js).
app.use(forwardedClient({ secret: env.forwarderSecret }));

// Then: a request ID for every request (X-Request-Id) and one structured log record when it ends
// (src/middleware/requestContext.js, Phase 21; replaces morgan). It logs the route template
// ("/api/invites/:token"), never the query string (search queries), body, headers or referrer.
app.use(requestContext);
app.use(helmet());
app.use(cors({ origin: env.clientUrl, credentials: true }));

// Registered before the rate limiter so uptime checks are never blocked.
app.use('/api/health', healthRoutes);

app.use('/api', apiRateLimiter);
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());

app.use('/api/auth', authRoutes);
app.use('/api/workspace', workspaceRoutes);
app.use('/api/workspaces', workspacesRouter);
app.use('/api/invites', inviteRoutes);
app.use('/api/boards', boardRoutes);
app.use('/api/lists', listRoutes);
app.use('/api/cards', cardRoutes);
app.use('/api/comments', commentRoutes);
app.use('/api/activity', activityRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/access-requests', accessRequestRoutes);
app.use('/api/search', searchRoutes);
app.use('/api/notes', noteRoutes);
app.use('/api/attachments', attachmentRoutes);

// Only when NODE_ENV is explicitly "development" (an unset or unknown value stops the server in
// src/config/env.js): it exposes email links, tokens included. Never in production or tests.
if (env.nodeEnv === 'development') {
  app.use('/api/dev', (await import('./routes/devRoutes.js')).default);
}

// Register feature routes here.

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
