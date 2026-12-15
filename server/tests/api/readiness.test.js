import request from 'supertest';
import app from '../../src/app.js';
import { connectDatabase, disconnectDatabase } from '../../src/config/database.js';
import { createTestDatabaseServer } from '../setup/database.js';

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

describe('GET /api/health/ready without a database', () => {
  test('answers 503 in the standard error shape', async () => {
    const response = await request(app).get('/api/health/ready');
    expect(response.status).toBe(503);
    expect(response.headers['content-type']).toMatch(/^application\/json\b/);
    expect(response.body).toEqual({
      success: false,
      message: 'SyncSpace API is not ready: the database is not connected',
      data: { status: 'not-ready', database: 'disconnected', redis: 'not-configured', timestamp: expect.stringMatching(ISO_UTC) },
    });
  });

  test('does not affect liveness, which stays 200', async () => {
    expect((await request(app).get('/api/health')).status).toBe(200);
  });

  test('is not rate limited, like /api/health', async () => {
    const response = await request(app).get('/api/health/ready');
    expect(response.headers).not.toHaveProperty('ratelimit');
    expect(response.headers).not.toHaveProperty('ratelimit-policy');
  });
});

describe('GET /api/health/ready with a database', () => {
  let database;

  beforeAll(async () => {
    database = await createTestDatabaseServer();
    await connectDatabase(database.getUri('syncspace-test'));
  }, 180_000);

  afterAll(async () => {
    await disconnectDatabase();
    await database?.stop();
  });

  test('answers 200 while connected', async () => {
    const response = await request(app).get('/api/health/ready');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      success: true,
      message: 'SyncSpace API is ready',
      data: { status: 'ready', database: 'connected', redis: 'not-configured', timestamp: expect.stringMatching(ISO_UTC) },
    });
  });

  test('answers 503 as soon as the connection is gone', async () => {
    await disconnectDatabase();
    expect((await request(app).get('/api/health/ready')).status).toBe(503);
    expect((await request(app).get('/api/health')).status).toBe(200);
  });
});
