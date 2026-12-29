import { describe, expect, it } from 'vitest';
import { validateDatabaseTargets } from '../../src/config/env.js';

const development = 'postgresql://dev:fake-password@ep-dev.us-east-2.aws.neon.tech/pulse_dev?sslmode=require&channel_binding=require';
const test = 'postgres://tester:fake-password@ep-test.us-east-2.aws.neon.tech/pulse_test?sslmode=verify-full';
const valid = { DATABASE_URL: development, TEST_DATABASE_URL: test };

describe('database targets', () => {
  it('preserves valid direct URLs for separate Neon endpoints', () => {
    expect(validateDatabaseTargets(valid)).toMatchObject({
      development: { connectionString: development, database: 'pulse_dev' },
      test: { connectionString: test, database: 'pulse_test' },
    });
  });

  it.each([
    ['missing development', { DATABASE_URL: undefined }, /DATABASE_URL is required/],
    ['missing test', { TEST_DATABASE_URL: undefined }, /TEST_DATABASE_URL is required/],
    ['swapped', { DATABASE_URL: test, TEST_DATABASE_URL: development }, /pulse_dev/],
    ['same endpoint', { TEST_DATABASE_URL: test.replace('ep-test', 'ep-dev') }, /different Neon endpoints/],
    ['same endpoint alias', { TEST_DATABASE_URL: test.replace('ep-test.us-east-2.aws', 'EP-DEV') }, /different Neon endpoints/],
    ['pooled', { TEST_DATABASE_URL: test.replace('ep-test', 'ep-test-pooler') }, /direct Neon host/],
    ['outside Neon', { TEST_DATABASE_URL: test.replace('neon.tech', 'neon.tech.example') }, /direct Neon host/],
    ['missing credentials', { TEST_DATABASE_URL: test.replace(':fake-password', '') }, /credentials/],
    ['missing TLS', { TEST_DATABASE_URL: test.split('?')[0] }, /sslmode/],
    ['TLS disabled', { TEST_DATABASE_URL: test.replace('verify-full', 'disable') }, /sslmode/],
    ['disabled certificate checks', { NODE_TLS_REJECT_UNAUTHORIZED: '0' }, /certificate verification/],
    ['port override', { PGPORT: '5433' }, /PGPORT/],
    ['malformed escape', { TEST_DATABASE_URL: test + '&channel_binding=%xz' }, /PostgreSQL URL/],
    ['duplicate key', { TEST_DATABASE_URL: test + '&%73slmode=require' }, /duplicate query option/],
    ['host override', { TEST_DATABASE_URL: test + '&host=localhost' }, /unsupported/],
    ['database override', { TEST_DATABASE_URL: test + '&dbname=pulse_dev' }, /unsupported/],
  ])('rejects %s without opening a connection', (_name, overrides, error) => {
    expect(() => validateDatabaseTargets({ ...valid, ...overrides })).toThrow(error);
  });
});
