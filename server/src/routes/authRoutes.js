import { Router } from 'express';
import * as auth from '../controllers/authController.js';
import { authLimits } from '../middleware/authRateLimits.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { requireTrustedOrigin } from '../middleware/requireTrustedOrigin.js';
import { requireVerified } from '../middleware/requireVerified.js';

const router = Router();

router.post('/signup', authLimits.signup, auth.signup);
router.post('/login', authLimits.login, auth.login);
router.post('/refresh', authLimits.session, requireTrustedOrigin, auth.refresh);
router.post('/logout', authLimits.session, requireTrustedOrigin, auth.logout);
router.get('/me', requireAuth, auth.me);
// Reported by the browser at most about once a minute while the person is active (idle timeout).
router.post('/activity', requireAuth, auth.postActivity);

// Settings (Phase 4): the signed-in person's own profile, password and sign-ins. A password change
// checks the current password, so it shares the login limit per IP (and the per-email lock).
router.patch('/me', requireAuth, requireVerified, auth.patchMe);
router.post('/password', authLimits.login, requireAuth, requireVerified, auth.postPassword);
router.get('/sessions', requireAuth, auth.getSessions);
router.delete('/sessions', authLimits.session, requireAuth, requireVerified, auth.deleteOtherSessions);
router.delete('/sessions/:id', authLimits.session, requireAuth, requireVerified, auth.deleteSession);

router.post('/verify/resend', authLimits.email, auth.resendVerification);

// QR sign-in (services/auth/qrLogin.js). Asking and collecting: the browser that is not signed in
// (collecting sets the refresh cookie, so only from the trusted origin). Scanning, approving and
// denying: a signed-in, verified person on another device.
router.post('/qr', authLimits.qrCreate, requireTrustedOrigin, auth.postQrLogin);
router.post('/qr/claim', authLimits.qrClaim, requireTrustedOrigin, auth.postQrClaim);
router.post('/qr/cancel', authLimits.qrClaim, requireTrustedOrigin, auth.postQrCancel);
router.post('/qr/scan', authLimits.qrApprove, requireAuth, requireVerified, auth.postQrScan);
router.post('/qr/approve', authLimits.qrApprove, requireAuth, requireVerified, auth.postQrApprove);
router.post('/qr/deny', authLimits.qrApprove, requireAuth, requireVerified, auth.postQrDeny);

// The first path is canonical (the frontend calls it). The second is an alias kept for
// backward compatibility; it runs the same limits, validation and handler.
router.post(['/verify', '/verify-email'], authLimits.token, auth.verifyEmail);
router.post(['/forgot', '/forgot-password'], authLimits.email, auth.forgotPassword);
router.post(['/reset', '/reset-password'], authLimits.token, auth.resetPassword);

export default router;
