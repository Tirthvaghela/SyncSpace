import { Router } from 'express';
import { getHealth, getMetrics, getReadiness } from '../controllers/healthController.js';

const router = Router();

router.get('/', getHealth);
router.get('/ready', getReadiness);
// Token-protected, and 404 without METRICS_TOKEN (src/controllers/healthController.js).
router.get('/metrics', getMetrics);

export default router;
