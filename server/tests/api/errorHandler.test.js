import { jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { errorHandler } from '../../src/middleware/errorHandler.js';
import { HttpError } from '../../src/utils/httpError.js';

const appThrowing = (error) => express().get('/', () => { throw error; }).use(errorHandler);

test('hides the details of unexpected errors and logs them', async () => {
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const response = await request(appThrowing(new Error('E11000 duplicate key users.email'))).get('/');
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ success: false, message: 'Internal server error' });
    expect(log).toHaveBeenCalledTimes(1);
  } finally {
    log.mockRestore();
  }
});

test('hides an unexpected error even when it claims a 5xx status', async () => {
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const response = await request(appThrowing(Object.assign(new Error('connection string mongodb://x'), { status: 503 }))).get('/');
    expect(response.body).toEqual({ success: false, message: 'Internal server error' });
  } finally {
    log.mockRestore();
  }
});

test('keeps the message of a deliberate 503, without data', async () => {
  const response = await request(appThrowing(new HttpError(503, 'Try again in a few minutes.', { secret: 1 }))).get('/');
  expect(response.status).toBe(503);
  expect(response.body).toEqual({ success: false, message: 'Try again in a few minutes.' });
});

test('in the full app, an unexpected error answers with the request ID, never a stack (Phase 21)', async () => {
  const { requestContext } = await import('../../src/middleware/requestContext.js');
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const app = express().use(requestContext).get('/', () => { throw new Error('secret detail at Object.<anonymous> (/srv/app.js:1:1)'); }).use(errorHandler);
    const response = await request(app).get('/').set('X-Request-Id', 'support-ticket-0042');
    expect(response.status).toBe(500);
    expect(response.headers['x-request-id']).toBe('support-ticket-0042');
    expect(response.body).toEqual({ success: false, message: 'Internal server error', requestId: 'support-ticket-0042' });
    expect(JSON.stringify(response.body)).not.toMatch(/secret detail|app\.js|at /);
    expect(log).toHaveBeenCalledTimes(1);
  } finally {
    log.mockRestore();
  }
});
