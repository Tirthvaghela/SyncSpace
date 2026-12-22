import { resolveBuildConfig } from '../../client/buildConfig.js';

const urls = { VITE_API_URL: 'https://api.example.com/api', VITE_SOCKET_URL: 'https://api.example.com' };
const resolve = (options) => resolveBuildConfig({ env: {}, ...options }).useMocks;

describe('B: mock mode', () => {
  it('uses mocks by default in development', () => {
    expect(resolve({ command: 'serve', mode: 'development' })).to.equal(true);
  });

  it('can use the real API in development', () => {
    expect(resolve({ command: 'serve', mode: 'development', env: { ...urls, VITE_USE_MOCKS: 'false' } })).to.equal(false);
  });

  it('always uses the real API in a production build, whatever is left in an env file', () => {
    [undefined, '', 'true', 'false'].forEach((value) => {
      expect(resolve({ command: 'build', mode: 'production', env: { ...urls, VITE_USE_MOCKS: value } })).to.equal(false);
    });
    expect(resolve({ command: 'build', mode: 'staging', env: { ...urls, VITE_USE_MOCKS: 'true' } })).to.equal(false);
  });

  it('builds with mocks only in the explicit mock mode', () => {
    expect(resolve({ command: 'build', mode: 'mock' })).to.equal(true);
  });

  it('rejects anything but true and false', () => {
    ['TRUE', '1', 'yes', 'False'].forEach((value) => {
      expect(() => resolve({ command: 'serve', mode: 'development', env: { VITE_USE_MOCKS: value } })).to.throw('must be "true" or "false"');
    });
  });

  it('fails a real build with missing or invalid URLs instead of producing a blank page', () => {
    expect(() => resolve({ command: 'build', mode: 'production' })).to.throw('VITE_API_URL and VITE_SOCKET_URL');
    expect(() => resolve({ command: 'build', mode: 'production', env: { ...urls, VITE_SOCKET_URL: 'api.example.com' } })).to.throw('VITE_SOCKET_URL');
    expect(() => resolve({ command: 'build', mode: 'production', env: { ...urls, VITE_API_URL: 'javascript:alert(1)' } })).to.throw('VITE_API_URL');
  });

  it('lets preview serve a finished build without any settings', () => {
    expect(() => resolve({ command: 'serve', mode: 'production', isPreview: true, env: { VITE_USE_MOCKS: 'false' } })).not.to.throw();
  });
});
