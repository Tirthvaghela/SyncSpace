import { Router } from 'express';
import { outbox } from '../services/email/emailService.js';

// Development only (see app.js): the emails the app would have sent, links included, so
// verification and password resets can be tried without an email provider.
const router = Router();

router.get('/emails', (req, res) => {
  res.json({ success: true, message: 'OK', data: outbox });
});

export default router;
