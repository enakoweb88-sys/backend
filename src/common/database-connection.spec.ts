import fs = require('node:fs');
import { productionDatabaseConnection, secureDatabaseUrl } from './database-connection';

const project = 'abcdefghijklmnopqrst';
const host = 'fixture.pooler.supabase.com';
const target = (username = `enako_runtime.${project}`, port = 6543, hostname = host) => {
  const url = new URL(`postgresql://${hostname}:${port}/postgres`);
  url.username = username;
  url.password = 'fixture-only';
  return url.href;
};
const runtime = {
  NODE_ENV: 'production', DATABASE_URL: target(), SUPABASE_DB_PROJECT_REF: project,
  DATABASE_RUNTIME_ENDPOINT: `${host}:6543`,
};
const migration = {
  DIRECT_URL: target(`fixture_owner.${project}`, 5432), SUPABASE_DB_PROJECT_REF: project,
  DATABASE_MIGRATION_ENDPOINT: `${host}:5432`, DATABASE_MIGRATION_ROLE: 'fixture_owner',
};

describe('database transport configuration', () => {
  it('requires a production connection URL', () => {
    expect(() => productionDatabaseConnection({ ...runtime, DATABASE_URL: undefined }, 'runtime'))
      .toThrow('Production requires DATABASE_URL');
  });

  it('rejects malformed URLs without exposing their contents', () => {
    expect(() => productionDatabaseConnection({ ...runtime, DATABASE_URL: 'fixture-sensitive%' }, 'runtime'))
      .toThrow(/^Invalid database connection configuration$/);
  });

  it('rejects an unapproved hostname', () => {
    expect(() => productionDatabaseConnection({ ...runtime, DATABASE_URL: target().replace(host, 'wrong.pooler.supabase.com') }, 'runtime'))
      .toThrow('Database endpoint, project, or role is not approved');
  });

  it('rejects a noncanonical port for the selected endpoint', () => {
    expect(() => productionDatabaseConnection({ ...runtime, DATABASE_URL: target(undefined, 1234) }, 'runtime'))
      .toThrow('Database endpoint, project, or role is not approved');
  });

  it('accepts a custom runtime username only for the expected Supabase project', () => {
    expect(productionDatabaseConnection(runtime, 'runtime')).toMatchObject({ host, port: 6543, pooler: true });
    expect(() => productionDatabaseConnection({ ...runtime, DATABASE_URL: target('enako_runtime.aaaaaaaaaaaaaaaaaaaa') }, 'runtime'))
      .toThrow('Database endpoint, project, or role is not approved');
  });

  it('requires the expected project in the direct endpoint hostname', () => {
    const direct = `db.${project}.supabase.co`;
    expect(productionDatabaseConnection({
      ...runtime, DATABASE_RUNTIME_ENDPOINT: `${direct}:5432`,
      DATABASE_URL: target('enako_runtime', 5432, direct),
    }, 'runtime')).toMatchObject({ host: direct, port: 5432, pooler: false });
    expect(() => productionDatabaseConnection({
      ...runtime, DATABASE_RUNTIME_ENDPOINT: `${direct}:5432`,
      SUPABASE_DB_PROJECT_REF: 'aaaaaaaaaaaaaaaaaaaa',
      DATABASE_URL: target('enako_runtime', 5432, direct),
    }, 'runtime')).toThrow('Database endpoint, project, or role is not approved');
  });

  it('overwrites all TLS parameters and preserves approved pooler settings', () => {
    const url = new URL(productionDatabaseConnection({
      ...runtime,
      DATABASE_URL: target() + '?sslmode=disable&sslmode=prefer&SSLACCEPT=accept_invalid_certs&sslcert=other&sslrootcert=other&pgbouncer=true',
    }, 'runtime').url);
    expect(url.searchParams.getAll('sslmode')).toEqual(['require']);
    expect(url.searchParams.getAll('sslaccept')).toEqual(['strict']);
    expect(url.searchParams.get('sslcert')).toMatch(/supabase-ca\.crt$/);
    expect(url.searchParams.has('SSLACCEPT')).toBe(false);
    expect(url.searchParams.has('sslrootcert')).toBe(false);
    expect(url.searchParams.get('pgbouncer')).toBe('true');
  });

  it.each(['host=%2Ftmp', 'sslidentity=unapproved', 'schema=public&schema=other'])(
    'rejects unsupported or ambiguous settings (%s)', parameter => {
      expect(() => productionDatabaseConnection({ ...runtime, DATABASE_URL: target() + '?' + parameter }, 'runtime'))
        .toThrow('Unsupported database connection parameter');
    },
  );

  it('fails closed when the trust certificate is missing', () => {
    const read = jest.spyOn(fs, 'readFileSync').mockImplementationOnce(() => { throw new Error('fixture-sensitive'); });
    try {
      expect(() => productionDatabaseConnection(runtime, 'runtime'))
        .toThrow(/^Supabase database trust certificate is unavailable or invalid$/);
    } finally {
      read.mockRestore();
    }
  });

  it('fails closed when the trust certificate is replaced', () => {
    const read = jest.spyOn(fs, 'readFileSync').mockReturnValueOnce(Buffer.from('fixture replacement'));
    try {
      expect(() => productionDatabaseConnection(runtime, 'runtime'))
        .toThrow('Supabase database trust certificate is unavailable or invalid');
    } finally {
      read.mockRestore();
    }
  });

  it('isolates migration credentials and secures the release connection', () => {
    const { migrationEnvironment } = require('../../scripts/security/migrate-deploy.cjs');
    const guarded = migrationEnvironment(migration, productionDatabaseConnection);
    expect(guarded.DIRECT_URL).toBe(guarded.DATABASE_URL);
    expect(new URL(guarded.DIRECT_URL).searchParams.get('sslaccept')).toBe('strict');
    expect(() => productionDatabaseConnection({ ...runtime, DIRECT_URL: migration.DIRECT_URL }, 'runtime'))
      .toThrow('Runtime and migration database credentials must be provisioned separately');
    expect(() => migrationEnvironment({ ...migration, DATABASE_URL: runtime.DATABASE_URL }, productionDatabaseConnection))
      .toThrow('Runtime and migration database credentials must be provisioned separately');
    expect(() => migrationEnvironment({ ...migration, DATABASE_MIGRATION_ROLE: 'enako_runtime', DIRECT_URL: target(undefined, 5432) }, productionDatabaseConnection))
      .toThrow('Database endpoint, project, or role is not approved');
    expect(() => migrationEnvironment({ ...migration, DATABASE_MIGRATION_ENDPOINT: `${host}:6543`,
      DIRECT_URL: target(`fixture_owner.${project}`) }, productionDatabaseConnection))
      .toThrow('Database endpoint, project, or role is not approved');
  });

  it('keeps isolated loopback fixtures unchanged outside production', () => {
    const url = 'postgresql://fixture:synthetic@127.0.0.1:5432/postgres';
    expect(secureDatabaseUrl(url)).toBe(url);
    expect(secureDatabaseUrl(undefined)).toBeUndefined();
  });
});
