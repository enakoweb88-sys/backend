'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { PrismaClient, Prisma } = require('@prisma/client');
const { localPostgres } = require('../local-postgres.cjs');
const { probeEndpointTls, readDatabaseEvidence, runAudit } = require('./runtime-database.cjs');

const tempRoot = fs.realpathSync(os.tmpdir());
const directory = fs.mkdtempSync(path.join(tempRoot, 'enako-tls-'));
const certificate = path.join(directory, 'server.crt');
const key = path.join(directory, 'server.key');
const unrelatedCertificate = path.join(directory, 'unrelated.crt');
const unrelatedKey = path.join(directory, 'unrelated.key');
let instance;
let endpoint;

function generateCertificate(certPath, keyPath) {
  const config = path.join(directory, 'openssl.cnf');
  fs.writeFileSync(config, '[req]\ndistinguished_name = dn\n[dn]\n');
  execFileSync(process.env.TEST_OPENSSL || 'openssl', [
    'req', '-config', config, '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost', '-keyout', keyPath, '-out', certPath,
  ], { stdio: 'ignore', windowsHide: true });
  fs.chmodSync(keyPath, 0o600);
}

before(async () => {
  generateCertificate(certificate, key);
  generateCertificate(unrelatedCertificate, unrelatedKey);
  instance = await localPostgres(['-c', 'ssl=on', '-c', 'ssl_max_protocol_version=TLSv1.2', '-c', 'ssl_cert_file=' + certificate, '-c', 'ssl_key_file=' + key]);
  endpoint = { host: 'localhost', port: Number(new URL(instance.url).port), ca: fs.readFileSync(certificate) };
});

after(async () => {
  try {
    await instance?.close();
  } finally {
    assert.equal(path.dirname(fs.realpathSync(directory)), tempRoot);
    assert.match(path.basename(directory), /^enako-tls-/);
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

async function prismaConnect(host, caPath) {
  const url = new URL(instance.url);
  url.hostname = host;
  url.searchParams.set('sslmode', 'require');
  url.searchParams.set('sslaccept', 'strict');
  url.searchParams.set('sslcert', caPath);
  url.searchParams.set('connect_timeout', '3');
  const prisma = new PrismaClient({ datasources: { db: { url: url.href } } });
  try {
    return await prisma.$queryRaw`SELECT ssl, version, cipher FROM pg_stat_ssl WHERE pid = pg_backend_pid()`;
  } finally {
    await prisma.$disconnect();
  }
}

let prismaTlsSession;
async function checkedPrismaTlsSession(context) {
  prismaTlsSession ??= prismaConnect('localhost', certificate);
  try {
    return await prismaTlsSession;
  } catch (error) {
    if (process.platform === 'win32' && error.message.includes('-2146893042')) {
      context.skip('Windows Schannel could not initialize Prisma TLS in this environment');
      return undefined;
    }
    throw error;
  }
}

test('Prisma 5.22 establishes TLS with the trusted CA and matching hostname', async context => {
  assert.equal(Prisma.prismaVersion.client, '5.22.0');
  const sessions = await checkedPrismaTlsSession(context);
  if (!sessions) return;
  const [session] = sessions;
  assert.equal(session.ssl, true);
  assert.match(session.version, /^TLSv1\.[23]$/);
  assert.ok(session.cipher);
});

test('Prisma 5.22 rejects an untrusted PostgreSQL certificate', async context => {
  if (!await checkedPrismaTlsSession(context)) return;
  await assert.rejects(prismaConnect('localhost', unrelatedCertificate),
    /TLS connection:.*(?:self.signed|issuer|untrusted|certificate verify|not trusted by the trust provider)/i);
});

test('Prisma 5.22 rejects a trusted PostgreSQL certificate for another hostname', async context => {
  if (!await checkedPrismaTlsSession(context)) return;
  await assert.rejects(prismaConnect('127.0.0.1', certificate),
    /TLS connection:.*(?:hostname|IP address|name mismatch|CN name does not match)/i);
});

test('credential-free PostgreSQL probe verifies trust, hostname, protocol and cipher', async () => {
  const report = await probeEndpointTls(endpoint, '127.0.0.1');
  assert.equal(report.verified, true);
  assert.match(report.protocol, /^TLSv1\.[23]$/);
  assert.ok(report.cipher);
  await assert.rejects(probeEndpointTls({
    ...endpoint, ca: fs.readFileSync(unrelatedCertificate),
  }, '127.0.0.1'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  await assert.rejects(probeEndpointTls({
    ...endpoint, host: 'wrong.fixture.invalid',
  }, '127.0.0.1'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
});

test('audit reads runtime identity, physical tables and all three ledger states', async () => {
  // Exercise the metadata SQL even on hosts where the pinned engine cannot initialize TLS.
  const fixtureUrl = new URL(instance.url);
  fixtureUrl.searchParams.set('sslmode', 'disable');
  const admin = new PrismaClient({ datasources: { db: { url: fixtureUrl.href } } });
  const runtimeUrl = new URL(fixtureUrl);
  runtimeUrl.username = 'enako_runtime';
  runtimeUrl.password = randomBytes(24).toString('hex');
  const runtime = new PrismaClient({ datasources: { db: { url: runtimeUrl.href } } });
  try {
    await admin.$executeRawUnsafe("CREATE ROLE enako_runtime LOGIN PASSWORD '" + runtimeUrl.password + "'");
    await admin.$executeRaw`CREATE TABLE public.fixture_table (id int)`;
    const read = () => readDatabaseEvidence(runtime, 'public', 'enako_runtime');
    const first = await read();
    assert.equal(first.currentRole, 'enako_runtime');
    assert.equal(first.sessionRole, 'enako_runtime');
    assert.equal(first.applicationSchema, 'public');
    assert.equal(first.physicalTableCount, 1);
    assert.deepEqual(first.migrationLedger, { status: 'absent' });

    await admin.$executeRaw`CREATE TABLE public._prisma_migrations (
      migration_name text, checksum text, started_at timestamptz, finished_at timestamptz, rolled_back_at timestamptz
    )`;
    assert.deepEqual((await read()).migrationLedger, { status: 'inaccessible' });
    await admin.$executeRaw`INSERT INTO public._prisma_migrations VALUES
      ('fixture_complete', 'fixture-checksum', now(), now(), NULL),
      ('fixture_rolled_back', 'fixture-checksum', now(), NULL, now())`;
    await admin.$executeRaw`GRANT SELECT ON public._prisma_migrations TO enako_runtime`;
    const last = await read();
    assert.equal(last.physicalTableCount, 1);
    assert.deepEqual(last.migrationLedger, { status: 'readable', entries: [
      { name: 'fixture_complete', checksum: 'fixture-checksum', completed: true, rolledBack: false },
      { name: 'fixture_rolled_back', checksum: 'fixture-checksum', completed: false, rolledBack: true },
    ] });
  } finally {
    await runtime.$disconnect();
    await admin.$disconnect();
  }
});

test('audit watchdog terminates a stalled worker', async () => {
  const worker = path.join(directory, 'stalled.cjs');
  fs.writeFileSync(worker, 'setInterval(() => {}, 1000);');
  await assert.rejects(runAudit(worker, 180), { message: 'timeout' });
});

test('audit suppresses worker output, failures and secret-bearing configuration errors', async () => {
  const worker = path.join(directory, 'failed.cjs');
  fs.writeFileSync(worker, "console.log('fixture-secret'); throw new Error('fixture-secret');");
  await assert.rejects(runAudit(worker, 4000), { message: 'failed' });
  const result = spawnSync(process.execPath, [require.resolve('./runtime-database.cjs')], {
    env: { DATABASE_URL: 'fixture-secret%' }, encoding: 'utf8', timeout: 15000,
  });
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout), { audit: 'database-runtime', status: 'failed' });
  assert.equal(result.stderr, '');

  const release = spawnSync(process.execPath, [require.resolve('./migrate-deploy.cjs')], {
    env: { DIRECT_URL: 'fixture-secret%' }, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(release.status, 1);
  assert.equal(release.stdout, '');
  assert.equal(release.stderr.trim(),
    'Prisma migration deploy failed. Check the release database configuration and migration status.');
});

test('startup continues despite a failed opt-in diagnostic and skips it when disabled', () => {
  const shell = process.env.TEST_SHELL || 'sh';
  const app = path.join(directory, 'app');
  fs.mkdirSync(path.join(app, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(app, 'scripts/security'), { recursive: true });
  fs.copyFileSync(path.resolve(__dirname, '../../start.sh'), path.join(app, 'start.sh'));
  fs.writeFileSync(path.join(app, 'dist/main.js'), "console.log('fixture app started');");
  fs.writeFileSync(path.join(app, 'scripts/security/runtime-database.cjs'), 'process.exitCode = 1;');
  for (const flag of ['0', '1']) {
    const result = spawnSync(shell, ['./start.sh'], {
      cwd: app, env: { ...process.env, VERIFY_RUNTIME_DATABASE: flag, FILE_SCANNER_EMBEDDED: 'false' },
      encoding: 'utf8', timeout: 8000,
    });
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), 'fixture app started');
    assert.equal(result.stderr.trim(), flag === '1' ? 'Database audit did not complete.' : '');
  }
});
