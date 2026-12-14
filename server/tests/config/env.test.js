import { MAX_TRUST_PROXY, NODE_ENVS, readEnv } from '../../src/config/env.js';

// src/config/env.js: the settings checked before the server listens. readEnv takes the
// variables as an object, so nothing here touches process.env or server/.env.
const DEV = { NODE_ENV: 'development', CLIENT_URL: 'http://localhost:5173' };
const PROD = { NODE_ENV: 'production', CLIENT_URL: 'https://app.syncspace.example', TRUST_PROXY: '1' };

describe('NODE_ENV', () => {
  test('is one of development, production or test', () => {
    expect(NODE_ENVS).toEqual(['development', 'production', 'test']);
  });

  test('explicit development: the local defaults, and no proxy believed', () => {
    expect(readEnv(DEV)).toEqual({ nodeEnv: 'development', port: 5000, clientUrl: 'http://localhost:5173', trustProxy: 0 });
    expect(readEnv({ ...DEV, NODE_ENV: 'test' }).nodeEnv).toBe('test');
  });

  test.each([['missing', undefined], ['empty', '']])('%s: refused, never taken to mean development', (_, value) => {
    expect(() => readEnv({ ...DEV, NODE_ENV: value })).toThrow('NODE_ENV is not set. Set it to "development" on your machine or "production" when deployed.');
    // Checked first: the other settings do not matter yet.
    expect(() => readEnv({ NODE_ENV: value })).toThrow('NODE_ENV is not set');
  });

  test.each(['prod', 'Production', 'PRODUCTION', ' production', 'production ', 'staging', 'dev', 'Development', 'true'])('"%s": refused', (value) => {
    expect(() => readEnv({ ...DEV, NODE_ENV: value })).toThrow('NODE_ENV must be exactly "development", "production" or "test".');
  });
});

describe('production', () => {
  test('valid settings are accepted, the client origin normalized', () => {
    expect(readEnv({ ...PROD, CLIENT_URL: 'https://app.syncspace.example/', PORT: '10000' }))
      .toEqual({ nodeEnv: 'production', port: 10000, clientUrl: 'https://app.syncspace.example', trustProxy: 1 });
    expect(readEnv({ ...PROD, TRUST_PROXY: '0' }).trustProxy).toBe(0);
    expect(readEnv({ ...PROD, TRUST_PROXY: '2' }).trustProxy).toBe(2);
  });

  test('TRUST_PROXY must be set: only the deployment knows its proxies', () => {
    for (const value of [undefined, '']) {
      expect(() => readEnv({ ...PROD, TRUST_PROXY: value })).toThrow('TRUST_PROXY is not set. In production, set it to the number of proxies in front of the API');
    }
  });

  test.each(['true', 'false', 'yes', '-1', '1.5', ' 1', '1 ', '11', '100', 'loopback', '10.0.0.0/8', '0x1'])('TRUST_PROXY "%s": refused', (value) => {
    expect(() => readEnv({ ...PROD, TRUST_PROXY: value })).toThrow(`TRUST_PROXY must be a whole number of proxies from 0 to ${MAX_TRUST_PROXY}.`);
  });

  test('CLIENT_URL must be https: emailed links carry tokens', () => {
    expect(() => readEnv({ ...PROD, CLIENT_URL: 'http://app.syncspace.example' })).toThrow('CLIENT_URL must be an https URL in production');
    expect(() => readEnv({ ...PROD, CLIENT_URL: undefined })).toThrow('CLIENT_URL is not set.');
    expect(() => readEnv({ ...PROD, CLIENT_URL: 'ftp://app.syncspace.example' })).toThrow('CLIENT_URL must be an http(s) URL.');
  });
});

describe('outside production', () => {
  test('TRUST_PROXY is optional, and checked the same way when given', () => {
    expect(readEnv({ ...DEV, TRUST_PROXY: '' }).trustProxy).toBe(0);
    expect(readEnv({ ...DEV, TRUST_PROXY: '1' }).trustProxy).toBe(1);
    expect(() => readEnv({ ...DEV, TRUST_PROXY: 'true' })).toThrow('TRUST_PROXY must be a whole number');
  });

  test('http CLIENT_URL is fine locally; PORT is checked as before', () => {
    expect(readEnv({ ...DEV, CLIENT_URL: 'http://127.0.0.1:5174/path' }).clientUrl).toBe('http://127.0.0.1:5174');
    expect(() => readEnv({ ...DEV, PORT: '70000' })).toThrow('PORT must be a whole number between 1 and 65535.');
  });
});

test('no message ever repeats the value it refused', () => {
  const secret = 'mongodb+srv://admin:Sup3r-Secret-Value@cluster.example';
  const attempts = [
    { ...DEV, NODE_ENV: secret },
    { ...PROD, TRUST_PROXY: secret },
    { ...PROD, CLIENT_URL: secret },
    { ...PROD, CLIENT_URL: 'http://Sup3r-Secret-Value.example' },
    { ...DEV, PORT: 'Sup3r-Secret-Value' },
  ];
  for (const source of attempts) {
    let message;
    try { readEnv(source); } catch (error) { message = error.message; }
    expect(message).toBeDefined();
    expect(message).not.toContain('Sup3r-Secret-Value');
  }
});
