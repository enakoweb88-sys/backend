'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { backup, verify, failureReport } = require('./legacy-kyc-backup.cjs');

function source(drift) {
  let inventoryPass = 0;
  const files = Array.from({ length: 101 }, (_, i) => ({
    id: String(i + 1), name: 'synthetic-' + String(i).padStart(3, '0'), metadata: { mimetype: 'application/pdf' },
  }));
  return {
    async list(folder, { offset, limit }) {
      if (!folder && !offset) inventoryPass++;
      let entries = folder ? files : [{ name: 'folder', id: null }];
      if (folder && inventoryPass > 1 && drift === 'added') {
        entries = [...files, { id: 'added', name: 'synthetic-new' }];
      }
      if (folder && inventoryPass > 1 && drift === 'missing') entries = files.slice(1);
      return { data: entries.slice(offset, offset + limit) };
    },
    async download(name) {
      return { data: new Blob([name + (drift === 'changed' && inventoryPass > 1 ? '-changed' : '')]) };
    },
    async info() { return { data: { mimeType: 'application/pdf', userMetadata: { classification: 'synthetic' } } }; },
  };
}

test('paginates, encrypts and verifies a synthetic nested archive; detects tampering and wrong key', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'enako-kyc-fixture-'));
  t.after(async () => { for (const name of await fs.readdir(dir)) await fs.unlink(path.join(dir, name)); await fs.rmdir(dir); });
  const key = randomBytes(32);
  const counts = { copied: 0, added: 0, missing: 0, changed: 0, verified: 0 };
  await backup(source(), dir, key, counts);
  await verify(dir, key, counts);
  assert.equal(counts.verified, 101);
  await assert.rejects(verify(dir, randomBytes(32), { verified: 0 }));
  const objectFile = path.join(dir, (await fs.readdir(dir)).find(name => name !== 'manifest.enc'));
  const originalObject = await fs.readFile(objectFile);
  const changedObject = Buffer.from(originalObject);
  changedObject[28] ^= 1;
  await fs.writeFile(objectFile, changedObject);
  await assert.rejects(verify(dir, key, { verified: 0 }));
  await fs.writeFile(objectFile, originalObject);
  const encrypted = await fs.readFile(path.join(dir, 'manifest.enc'));
  assert.equal(encrypted.includes('synthetic-001'), false);
  encrypted[30] ^= 1;
  await fs.writeFile(path.join(dir, 'manifest.enc'), encrypted);
  await assert.rejects(verify(dir, key, { verified: 0 }));
});

test('detects changed source bytes and withholds the manifest', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'enako-kyc-fixture-'));
  t.after(async () => { for (const name of await fs.readdir(dir)) await fs.unlink(path.join(dir, name)); await fs.rmdir(dir); });
  const counts = { copied: 0, added: 0, missing: 0, changed: 0, verified: 0 };
  await assert.rejects(backup(source('changed'), dir, randomBytes(32), counts));
  assert.equal(counts.changed, 101);
  assert.equal((await fs.readdir(dir)).includes('manifest.enc'), false);
});

for (const drift of ['added', 'missing']) {
  test('reports ' + drift + ' objects and withholds the manifest', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'enako-kyc-fixture-'));
    t.after(async () => { for (const name of await fs.readdir(dir)) await fs.unlink(path.join(dir, name)); await fs.rmdir(dir); });
    const counts = { copied: 0, added: 0, missing: 0, changed: 0, verified: 0 };
    await assert.rejects(backup(source(drift), dir, randomBytes(32), counts));
    assert.equal(counts[drift], 1);
    assert.equal((await fs.readdir(dir)).includes('manifest.enc'), false);
  });
}

async function standalone(t) {
  const tmp = await fs.realpath(os.tmpdir());
  const base = await fs.mkdtemp(path.join(tmp, 'enako-standalone-'));
  t.after(async () => {
    assert.equal(path.dirname(await fs.realpath(base)), tmp);
    assert.match(path.basename(base), /^enako-standalone-/);
    await fs.rm(base, { recursive: true });
  });
  const workspace = path.join(base, 'workspace');
  const backend = path.join(workspace, 'enako-ecosystem', 'apps', 'backend');
  const tools = path.join(base, 'ENAKO-SECURITY', 'Tools');
  const root = path.join(base, 'ENAKO-SECURITY', 'Backups', 'Supabase', 'KYC');
  await Promise.all([backend, tools, root].map(dir => fs.mkdir(dir, { recursive: true })));
  await fs.writeFile(path.join(backend, 'package.json'), '{}');
  const keyFile = path.join(tools, 'fixture.key');
  await fs.writeFile(keyFile, randomBytes(32));
  const copy = path.join(tools, 'legacy-kyc-backup.cjs');
  await fs.copyFile(require.resolve('./legacy-kyc-backup.cjs'), copy);
  const env = {
    KYC_BACKUP_WORKSPACE_ROOT: workspace,
    KYC_BACKUP_KEY_FILE: keyFile,
    KYC_BACKUP_PROJECT_REF: 'abcdefghijklmnopqrst',
    SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'synthetic-only',
  };
  return { ...require(copy), copy, root, workspace, base, env };
}

function counts() {
  return { copied: 0, added: 0, missing: 0, changed: 0, verified: 0 };
}

test('relocated standalone copy backs up to the approved root and verifies offline', async t => {
  const fixture = await standalone(t);
  const dir = path.join(fixture.root, 'archive');
  const result = counts();
  await fixture.run('backup', dir, fixture.env, result, fixture.root, () => source());
  assert.equal(result.verified, 101);
  await fixture.run('verify', dir, {
    KYC_BACKUP_WORKSPACE_ROOT: fixture.workspace,
    KYC_BACKUP_KEY_FILE: fixture.env.KYC_BACKUP_KEY_FILE,
  }, counts(), fixture.root);
  await assert.rejects(fixture.run('backup', dir, fixture.env, counts(), fixture.root, () => source()), { code: 'EEXIST' });
});

test('rejects forbidden roots, malformed paths, traversal and keys in restricted locations', async t => {
  const { run, root, workspace, base, env } = await standalone(t);
  const allowed = path.join(root, 'archive');
  const neverConnect = () => assert.fail('unexpected Storage access');
  for (const destination of [root, path.join(base, 'outside'), path.join(workspace, 'outside'),
    'relative', root + path.sep + '..' + path.sep + 'outside']) {
    await assert.rejects(run('backup', destination, env, counts(), root, neverConnect));
  }
  await assert.rejects(run('backup', allowed, { ...env, KYC_BACKUP_WORKSPACE_ROOT: undefined }, counts(), root, neverConnect));
  await assert.rejects(run('backup', allowed, { ...env, KYC_BACKUP_WORKSPACE_ROOT: base }, counts(), root, neverConnect));
  for (const restricted of [workspace, root]) {
    const key = path.join(restricted, 'wrong-location.key');
    await fs.writeFile(key, randomBytes(32));
    await assert.rejects(run('backup', allowed, { ...env, KYC_BACKUP_KEY_FILE: key }, counts(), root, neverConnect));
  }
});

test('rejects Windows junction or symlink escapes for archive parents and key paths', async t => {
  const { run, root, base, env } = await standalone(t);
  const alias = path.join(root, 'alias');
  await fs.symlink(base, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const neverConnect = () => assert.fail('unexpected Storage access');
  await assert.rejects(run('backup', path.join(alias, 'escaped'), env, counts(), root, neverConnect));
  await assert.rejects(run('verify', alias, env, counts(), root, neverConnect));
  await assert.rejects(run('backup', path.join(alias, 'archive'), env, counts(), alias, neverConnect));
  await assert.rejects(run('backup', path.join(root, 'archive'), {
    ...env, KYC_BACKUP_KEY_FILE: path.join(alias, 'ENAKO-SECURITY', 'Tools', 'fixture.key'),
  }, counts(), root, neverConnect));
});

test('interruption leaves only encrypted partial objects and no verifiable archive', async t => {
  const { run, root, env } = await standalone(t);
  const dir = path.join(root, 'interrupted');
  const bucket = source();
  const download = bucket.download;
  let requests = 0;
  bucket.download = async name => {
    if (++requests === 2) throw new Error('synthetic interruption');
    return download(name);
  };
  await assert.rejects(run('backup', dir, env, counts(), root, () => bucket));
  const files = await fs.readdir(dir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^[0-9a-f-]+\.enc$/);
  assert.equal((await fs.readFile(path.join(dir, files[0]))).includes('synthetic-000'), false);
  await assert.rejects(run('verify', dir, env, counts(), root));
});

test('Storage adapter uses only inventory and read routes and enforces response size caps', async () => {
  const { storageBucket } = require('./legacy-kyc-backup.cjs');
  const calls = [];
  const bucket = storageBucket('https://fixture.invalid', 'synthetic-only', async (url, options) => {
    calls.push([new URL(url).pathname, options.method ?? 'GET', options.redirect]);
    if (url.includes('/authenticated/')) return new Response('x', { headers: { 'content-length': '999999999' } });
    return new Response(url.includes('/list/') ? '[]' : '{}');
  });
  await bucket.list('', { limit: 100, offset: 0 });
  await bucket.info('folder/object name');
  await assert.rejects(bucket.download('folder/object name'));
  assert.deepEqual(calls, [
    ['/storage/v1/object/list/kyc-documents', 'POST', 'error'],
    ['/storage/v1/object/info/kyc-documents/folder/object%20name', 'GET', 'error'],
    ['/storage/v1/object/authenticated/kyc-documents/folder/object%20name', 'GET', 'error'],
  ]);
});

test('request timeout bounds a stalled synthetic response body and size checks count streamed bytes', async t => {
  const http = require('node:http');
  const { storageBucket } = require('./legacy-kyc-backup.cjs');
  const server = http.createServer((req, res) => {
    res.writeHead(200);
    if (req.url.endsWith('/oversized')) res.end('x'.repeat(2 * 1024 * 1024 + 1));
    else res.write('partial');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  await assert.rejects(storageBucket(origin, 'synthetic-only', fetch, 120, 1).info('stalled'), error => {
    const report = failureReport(error);
    assert.equal(report.kind, 'network_timeout');
    assert.equal(report.attempts, 3);
    assert.ok(report.requestElapsedMs >= 250);
    return true;
  });
  await assert.rejects(storageBucket(origin, 'synthetic-only').info('oversized'));
});

test('fourth copy failure reports the download ordinal and preserves the partial archive', async t => {
  const { run, storageBucket, failureReport, root, env } = await standalone(t);
  const dir = path.join(root, 'partial archive');
  const bucket = source();
  const requests = [];
  const adapter = storageBucket('https://fixture.invalid', 'synthetic-secret-only', async url => {
    requests.push(url);
    if (requests.length === 4) return new Response('synthetic private error body', { status: 404 });
    return new Response('synthetic document');
  }, 1000, 1);
  bucket.download = adapter.download;
  const state = counts();
  await assert.rejects(run('backup', dir, env, state, root, () => bucket), error => {
    const report = failureReport(error);
    assert.deepEqual({ ...report, requestElapsedMs: undefined }, {
      stage: 'download', objectOrdinal: 4, kind: 'http_failure', httpStatus: 404, attempts: 1, requestElapsedMs: undefined,
    });
    assert.ok(Number.isInteger(report.requestElapsedMs) && report.requestElapsedMs >= 0);
    for (const sensitive of ['fixture.invalid', 'synthetic-secret-only', 'synthetic private error body',
      'synthetic-003', path.basename(dir)]) assert.equal(JSON.stringify(report).includes(sensitive), false);
    return true;
  });
  assert.equal(state.copied, 3);
  assert.equal(requests.length, 4);
  const saved = await fs.readdir(dir);
  assert.equal(saved.length, 3);
  assert.ok(saved.every(name => /^[0-9a-f-]+\.enc$/.test(name) && name !== 'manifest.enc'));
  await assert.rejects(run('backup', dir, env, counts(), root, () => bucket), { code: 'EEXIST' });
  assert.deepEqual(await fs.readdir(dir), saved);
});

test('recovers from a timed-out response and a transient socket reset', async () => {
  const { storageBucket } = require('./legacy-kyc-backup.cjs');
  let attempts = 0;
  const bucket = storageBucket('https://fixture.invalid', 'synthetic-only', async (_url, { signal }) => {
    attempts++;
    if (attempts === 1) {
      const keepAlive = setTimeout(() => {}, 1000);
      try {
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      } finally {
        clearTimeout(keepAlive);
      }
    }
    if (attempts === 2) throw new TypeError('synthetic private message', { cause: { code: 'ECONNRESET' } });
    return new Response('{"size":3}');
  }, 20, 1);
  assert.deepEqual(await bucket.info('synthetic-private-path'), { data: { size: 3 } });
  assert.equal(attempts, 3);
});

test('retries throttling and transient HTTP failures only up to the attempt bound', async () => {
  const { storageBucket } = require('./legacy-kyc-backup.cjs');
  let calls = 0;
  const statuses = [429, 502, 503];
  const bucket = storageBucket('https://fixture.invalid', 'synthetic-only',
    async () => new Response('synthetic private message', { status: statuses[calls++] }), 100, 1);
  await assert.rejects(bucket.download('synthetic-private-path'), error => {
    const report = failureReport(error);
    assert.equal(report.httpStatus, 503);
    assert.equal(report.attempts, 3);
    assert.equal(report.kind, 'http_failure');
    assert.ok(report.requestElapsedMs >= 0);
    return true;
  });
  assert.equal(calls, 3);
});

test('denials, size violations, malformed metadata and untrusted connections fail without retries', async () => {
  const { storageBucket } = require('./legacy-kyc-backup.cjs');
  for (const [respond, kind, status] of [
    [() => new Response('private body', { status: 401 }), 'http_failure', 401],
    [() => new Response('private body', { status: 403 }), 'http_failure', 403],
    [() => new Response('private body', { status: 200 }), 'invalid_metadata', 200],
    [() => new Response('{}', { headers: { 'content-length': '999999999' } }), 'size_violation', 200],
    [() => { throw new TypeError('private certificate details', { cause: { code: 'CERT_HAS_EXPIRED' } }); },
      'connection_failure', undefined],
  ]) {
    let calls = 0;
    const bucket = storageBucket('https://fixture.invalid', 'synthetic-only', async () => {
      calls++;
      return respond();
    }, 100, 1);
    await assert.rejects(bucket.info('synthetic-private-path'), error => {
      const report = failureReport(error);
      assert.equal(report.kind, kind);
      assert.equal(report.httpStatus, status);
      assert.equal(report.attempts, 1);
      assert.equal(JSON.stringify(report).includes('private'), false);
      return true;
    });
    assert.equal(calls, 1);
  }
});

test('verification and local write errors report safe stages', async t => {
  const { run, failureReport, root, env } = await standalone(t);
  const dir = path.join(root, 'fixture');
  await run('backup', dir, env, counts(), root, () => source());
  await assert.rejects(run('backup', dir, env, counts(), root, () => source()), error => {
    assert.deepEqual(failureReport(error), { stage: 'local_write', objectOrdinal: null, kind: 'filesystem_failure' });
    return true;
  });
  const wrongKey = path.join(path.dirname(env.KYC_BACKUP_KEY_FILE), 'wrong.key');
  await fs.writeFile(wrongKey, randomBytes(32));
  await assert.rejects(run('verify', dir, { ...env, KYC_BACKUP_KEY_FILE: wrongKey }, counts(), root), error => {
    assert.deepEqual(failureReport(error), { stage: 'verification', objectOrdinal: null, kind: 'integrity_failure' });
    return true;
  });
});

test('CLI failure output exposes neither arguments nor raw exceptions', async t => {
  const { copy } = await standalone(t);
  const { spawnSync } = require('node:child_process');
  const marker = 'synthetic-sensitive-argument';
  const result = spawnSync(process.execPath, [copy, marker, marker], { env: {}, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.includes(marker), false);
  const report = JSON.parse(result.stderr);
  assert.equal(report.ok, false);
  assert.deepEqual(report.failure, { stage: 'configuration', objectOrdinal: null, kind: 'configuration_failure' });
});
