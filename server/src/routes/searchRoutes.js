import { Router } from 'express';
import { getSearch } from '../controllers/searchController.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { createRateLimiter } from '../middleware/rateLimiter.js';

// 60 searches a minute per signed-in person (the palette debounces typing). Shared through Redis
// when it is connected, per server process otherwise (src/middleware/rateLimiter.js).
export const searchLimiter = createRateLimiter({ name: 'search', limit: 60, windowMs: 60 * 1000, keyGenerator: (req) => `user:${req.user._id}` });

const router = Router();

// A read, so a session is enough, as for GET /api/boards (the account need not be verified).
router.get('/', requireAuth, searchLimiter, getSearch);

export default router;
