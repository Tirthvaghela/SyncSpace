import { z } from 'zod';

export const email = z.string().trim().regex(/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/, 'Use a full address, like name@company.com');
export const PASSWORD_RULES = [
  ['10+ characters', (v) => v.length >= 10],
  ['Add a number or symbol', (v) => /[^A-Za-z\s]/.test(v)],
];
// Four bars: two required rules, then mixed case and extra length.
export const strength = (v) => [...PASSWORD_RULES.map(([, test]) => test(v)), /[a-z]/.test(v) && /[A-Z]/.test(v), v.length >= 14].filter(Boolean).length;
const password = z.string().refine((v) => PASSWORD_RULES.every(([, test]) => test(v)), 'Use 10+ characters with a number or symbol');

// The server's rules (server/src/validators/auth.js readName): up to 80 characters, and a first
// word of up to 40, which the account keeps as its first name. Sign-up and Settings share them.
export const MAX_FIRST_NAME = 40;
export const personName = z.string().trim().min(1, 'Enter your name').max(80, 'Use up to 80 characters')
  .refine((v) => v.split(/\s+/)[0].length <= MAX_FIRST_NAME, `Use up to ${MAX_FIRST_NAME} characters for the first word of your name`);

export const loginSchema = z.object({ email, password: z.string().min(1, 'Enter your password') });
export const signupSchema = z.object({ name: personName, email, password });
export const forgotSchema = z.object({ email });
export const resetSchema = z.object({ password, confirm: z.string() }).refine((v) => v.password === v.confirm, { path: ['confirm'], message: "Passwords don't match" });

// Settings (features/settings/).
export const profileSchema = z.object({ name: personName });
export const passwordChangeSchema = z.object({ current: z.string().min(1, 'Enter your current password'), password, confirm: z.string() })
  .refine((v) => v.password === v.confirm, { path: ['confirm'], message: "Passwords don't match" })
  .refine((v) => v.password !== v.current, { path: ['password'], message: 'Choose a password different from your current one' });
export const workspaceNameSchema = z.object({
  name: z.string().trim().min(1, 'Name your workspace').max(60, 'Use up to 60 characters')
    .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), 'Use letters, numbers and punctuation'),
});
