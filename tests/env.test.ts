import { afterEach, describe, expect, it, vi } from 'vitest';
import { configureTestEnv } from './env.js';

afterEach(() => vi.unstubAllEnvs());
describe('test database isolation', () => {
  it('overrides a normal application database with the selected disposable database', () => {
    vi.stubEnv('DATABASE_URL', 'postgres://unused:unused@localhost/application');
    vi.stubEnv('TEST_DATABASE_URL', 'postgres://unused:unused@localhost/isolated_test');
    configureTestEnv();
    expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
  });
  it.each(['production', 'contest', 'testing'])('refuses an unsafe reset target %s', (name) => {
    vi.stubEnv('TEST_DATABASE_URL', `postgres://unused:unused@localhost/${name}`);
    expect(() => configureTestEnv()).toThrow('disposable database');
  });
});
