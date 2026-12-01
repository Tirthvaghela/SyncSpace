import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import morgan from 'morgan';
import { env } from './config/env.js';
import { errorHandler } from './middleware/errorHandler.js';
import { notFoundHandler } from './middleware/notFoundHandler.js';
import { apiRateLimiter } from './middleware/rateLimiter.js';
import healthRoutes from './routes/healthRoutes.js';

const app = express();
const isProduction = env.nodeEnv === 'production';

// Production runs behind one proxy, which supplies the real client IP.
if (isProduction) {
  app.set('trust proxy', 1);
}

app.use(morgan(isProduction ? 'combined' : 'dev'));
app.use(helmet());
app.use(cors({ origin: env.clientUrl, credentials: true }));

// Registered before the rate limiter so uptime checks are never blocked.
app.use('/api/health', healthRoutes);

app.use('/api', apiRateLimiter);
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());

// Register feature routes here.

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
