import { jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import devRoutes from '../../src/routes/devRoutes.js';
import {
  checkEmailTransport, EmailDeliveryError, emailTransport, outbox, readResendConfig, sendEmail, sendInBackground,
} from '../../src/services/email/emailService.js';

const message = { to: 'mimansa@team3.dev', subject: 'Reset your SyncSpace password', text: 'link /reset/secret-token-value' };
const production = { NODE_ENV: 'production', RESEND_API_KEY: 're_test_key_not_real', EMAIL_FROM: 'SyncSpace <no-reply@syncspace.example>' };
const reply = (status) => jest.fn(async () => ({ ok: status < 300, status, json: async () => ({}) }));
const tick = () => new Promise((resolve) => { setImmediate(resolve); });

let errors;
beforeEach(() => {
  outbox.length = 0;
  errors = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => errors.mockRestore());

describe('development and test', () => {
  test('development without Resend settings keeps emails in memory and never calls a provider', async () => {
    const fetch = reply(200);
    await sendEmail(message, { env: { NODE_ENV: 'development' }, fetch });
    await sendEmail(message, { env: { NODE_ENV: 'development', RESEND_API_KEY: ' ', EMAIL_FROM: '' }, fetch });
    expect(fetch).not.toHaveBeenCalled();
    expect(outbox).toHaveLength(2);
    expect(outbox[0]).toEqual({ ...message, sentAt: expect.any(String) });
  });

  test.each([
    [{ EMAIL_FROM: '' }],
    [{ RESEND_API_KEY: '' }],
    [{ EMAIL_FROM: undefined }],
  ])('development with only one Resend setting keeps emails in memory: %p', async (change) => {
    const fetch = reply(200);
    await sendEmail(message, { env: { ...production, NODE_ENV: 'development', ...change }, fetch });
    expect(fetch).not.toHaveBeenCalled();
    expect(outbox).toHaveLength(1);
  });

  test('test mode keeps emails in memory even with Resend settings, so tests never send real email', async () => {
    const fetch = reply(200);
    await sendEmail(message, { env: { ...production, NODE_ENV: 'test' }, fetch });
    expect(fetch).not.toHaveBeenCalled();
    expect(outbox).toHaveLength(1);
  });

  test('keep only the latest 50', async () => {
    for (let i = 0; i < 55; i += 1) await sendEmail({ ...message, subject: `n${i}` }, { env: { NODE_ENV: 'test' } });
    expect(outbox).toHaveLength(50);
    expect(outbox[0].subject).toBe('n54');
  });

  test('the tests themselves run without Resend settings', () => {
    expect(process.env.NODE_ENV).toBe('test');
    expect(process.env.RESEND_API_KEY).toBe('');
  });

  test('the development route lists the outbox (app.js mounts it in development only)', async () => {
    await sendEmail(message, { env: { NODE_ENV: 'development' } });
    const response = await request(express().use('/api/dev', devRoutes)).get('/api/dev/emails');
    expect(response.status).toBe(200);
    expect(response.body.data[0].text).toContain('/reset/secret-token-value');
  });
});

describe('development with RESEND_API_KEY and EMAIL_FROM, through Resend', () => {
  const development = { ...production, NODE_ENV: 'development' };

  test('sends exactly once to the Resend API, and keeps no copy in the outbox', async () => {
    const fetch = reply(200);
    await sendEmail(message, { env: development, fetch });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, options] = fetch.mock.calls[0];
    expect(url).toBe('https://api.resend.com/emails');
    expect(options.headers).toEqual({ Authorization: 'Bearer re_test_key_not_real', 'Content-Type': 'application/json' });
    expect(JSON.parse(options.body)).toEqual({ from: production.EMAIL_FROM, to: ['mimansa@team3.dev'], subject: message.subject, text: message.text });
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(outbox).toHaveLength(0);
    expect(errors).not.toHaveBeenCalled();
  });

  test('trims the settings it sends', async () => {
    const fetch = reply(200);
    await sendEmail(message, { env: { ...development, RESEND_API_KEY: ' re_test_key_not_real ', EMAIL_FROM: ` ${production.EMAIL_FROM} ` }, fetch });
    expect(fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer re_test_key_not_real');
    expect(JSON.parse(fetch.mock.calls[0][1].body).from).toBe(production.EMAIL_FROM);
  });

  test.each([[403], [422], [500]])('fails when Resend answers %i, with no fallback to the outbox, and logs no token, key or full address', async (status) => {
    const fetch = reply(status);
    await expect(sendEmail(message, { env: development, fetch })).rejects.toThrow(EmailDeliveryError);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(outbox).toHaveLength(0);
    const line = errors.mock.calls.flat().join(' ');
    expect(line).toBe(`Email "Reset your SyncSpace password" to m***@team3.dev failed: Resend refused the email (HTTP ${status}).`);
    expect(line).not.toContain('secret-token-value');
    expect(line).not.toContain('re_test_key_not_real');
  });

  test('fails when Resend cannot be reached, or does not answer in time', async () => {
    const unreachable = jest.fn(async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND api.resend.com'), { name: 'TypeError' }); });
    await expect(sendEmail(message, { env: development, fetch: unreachable })).rejects.toThrow('Resend could not be reached (TypeError).');
    const slow = jest.fn(async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); });
    await expect(sendEmail(message, { env: development, fetch: slow })).rejects.toThrow('Resend could not be reached (TimeoutError).');
    expect(outbox).toHaveLength(0);
  });

  test('fails without calling Resend when EMAIL_FROM is not an address', async () => {
    const fetch = reply(200);
    await expect(sendEmail(message, { env: { ...development, EMAIL_FROM: 'SyncSpace' }, fetch })).rejects.toThrow('EMAIL_FROM must be an address');
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('emailTransport and the startup check', () => {
  const logger = () => ({ log: jest.fn() });
  const logged = (log) => log.log.mock.calls.flat().join('\n');

  test.each([
    [{ ...production }, 'resend'],
    [{ ...production, RESEND_API_KEY: '' }, 'resend'], // production never falls back; it refuses to start
    [{ ...production, NODE_ENV: 'development' }, 'resend'],
    [{ ...production, NODE_ENV: 'development', EMAIL_FROM: '' }, 'outbox'],
    [{ NODE_ENV: 'development' }, 'outbox'],
    [{ ...production, NODE_ENV: 'test' }, 'outbox'],
  ])('%p → %s', (env, transport) => {
    expect(emailTransport(env)).toBe(transport);
  });

  test('production or development with both settings: says Resend, and never prints the key', () => {
    for (const NODE_ENV of ['production', 'development']) {
      const log = logger();
      checkEmailTransport({ ...production, NODE_ENV }, log);
      expect(logged(log)).toBe('Emails: sent through Resend.');
    }
  });

  test('refuses unusable Resend settings when emails go through Resend, naming the setting only', () => {
    expect(() => checkEmailTransport({ ...production, RESEND_API_KEY: '' }, logger())).toThrow('Email is not configured: set RESEND_API_KEY.');
    expect(() => checkEmailTransport({ ...production, NODE_ENV: 'development', EMAIL_FROM: 'SyncSpace' }, logger())).toThrow('EMAIL_FROM must be an address');
  });

  test('development without both settings: says the emails stay in memory, and which setting is missing', () => {
    const none = logger();
    checkEmailTransport({ NODE_ENV: 'development' }, none);
    expect(logged(none)).toBe('Emails: kept in memory at GET /api/dev/emails, not sent (RESEND_API_KEY and EMAIL_FROM are not set). Set both to send through Resend.');
    const half = logger();
    checkEmailTransport({ ...production, NODE_ENV: 'development', EMAIL_FROM: ' ' }, half);
    expect(logged(half)).toBe('Emails: kept in memory at GET /api/dev/emails, not sent (RESEND_API_KEY is set but EMAIL_FROM is not). Set both to send through Resend.');
    expect(logged(half)).not.toContain('re_test_key_not_real');
  });

  test('test mode logs nothing and never throws', () => {
    const log = logger();
    checkEmailTransport({ NODE_ENV: 'test' }, log);
    expect(log.log).not.toHaveBeenCalled();
  });
});

describe('production, through Resend', () => {
  test('sends the email to the Resend API', async () => {
    const fetch = reply(200);
    await sendEmail(message, { env: production, fetch });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, options] = fetch.mock.calls[0];
    expect(url).toBe('https://api.resend.com/emails');
    expect(options.method).toBe('POST');
    expect(options.headers).toEqual({ Authorization: 'Bearer re_test_key_not_real', 'Content-Type': 'application/json' });
    expect(JSON.parse(options.body)).toEqual({ from: production.EMAIL_FROM, to: ['mimansa@team3.dev'], subject: message.subject, text: message.text });
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(outbox).toHaveLength(0);
    expect(errors).not.toHaveBeenCalled();
  });

  test.each([[422], [429], [500]])('fails when Resend answers %i, and logs no token, key or full address', async (status) => {
    await expect(sendEmail(message, { env: production, fetch: reply(status) })).rejects.toThrow(EmailDeliveryError);
    const line = errors.mock.calls.flat().join(' ');
    expect(line).toBe(`Email "Reset your SyncSpace password" to m***@team3.dev failed: Resend refused the email (HTTP ${status}).`);
  });

  test('fails when Resend cannot be reached', async () => {
    const fetch = jest.fn(async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND api.resend.com'), { name: 'TypeError' }); });
    await expect(sendEmail(message, { env: production, fetch })).rejects.toThrow('Resend could not be reached (TypeError).');
  });

  test.each([
    [{ RESEND_API_KEY: '' }, 'set RESEND_API_KEY.'],
    [{ EMAIL_FROM: '  ' }, 'set EMAIL_FROM.'],
    [{ RESEND_API_KEY: undefined, EMAIL_FROM: undefined }, 'set RESEND_API_KEY and EMAIL_FROM.'],
    [{ EMAIL_FROM: 'SyncSpace' }, 'EMAIL_FROM must be an address'],
  ])('fails without calling Resend when configuration is missing: %p', async (change, text) => {
    const fetch = reply(200);
    await expect(sendEmail(message, { env: { ...production, ...change }, fetch })).rejects.toThrow(text);
    expect(fetch).not.toHaveBeenCalled();
    expect(errors.mock.calls.flat().join(' ')).not.toContain('re_test_key_not_real');
  });

  test('readResendConfig reports problems by name, never by value', () => {
    expect(() => readResendConfig({})).toThrow('Email is not configured: set RESEND_API_KEY and EMAIL_FROM.');
    expect(readResendConfig(production)).toEqual({ apiKey: 're_test_key_not_real', from: production.EMAIL_FROM });
  });

  test('sending in the background never throws, and still logs the failure', async () => {
    expect(() => sendInBackground(message, { env: production, fetch: reply(500) })).not.toThrow();
    await tick();
    await tick();
    expect(errors).toHaveBeenCalledTimes(1);
  });
});
