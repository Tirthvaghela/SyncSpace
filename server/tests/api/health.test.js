import request from 'supertest';
import app from '../../src/app.js';

describe('GET /api/health', () => {
  let response;

  beforeEach(async () => {
    response = await request(app).get('/api/health');
  });

  test('responds with HTTP 200', () => {
    expect(response.status).toBe(200);
  });

  test('responds with JSON content', () => {
    expect(response.headers['content-type']).toMatch(/^application\/json\b/);
  });

  test('returns exactly the expected response structure', () => {
    expect(response.body).toEqual({
      success: expect.any(Boolean),
      message: expect.any(String),
      data: {
        status: expect.any(String),
        timestamp: expect.any(String),
      },
    });
  });

  test('reports success', () => {
    expect(response.body.success).toBe(true);
  });

  test('returns the API running message', () => {
    expect(response.body.message).toBe('SyncSpace API is running');
  });

  test('reports the health status as ok', () => {
    expect(response.body.data.status).toBe('ok');
  });

  test('includes a timestamp in ISO 8601 UTC format', () => {
    const { timestamp } = response.body.data;

    expect(timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    // Round-tripping rejects well-formed but impossible dates such as 2026-02-31.
    expect(new Date(timestamp).toISOString()).toBe(timestamp);
  });
});
