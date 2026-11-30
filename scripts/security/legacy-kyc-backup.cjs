'use strict';

const { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const APPROVED_ROOT = 'D:\\ENAKO-SECURITY\\Backups\\Supabase\\KYC';
const REQUEST_TIMEOUT_MS = 30000;
const MAX_ATTEMPTS = 3;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const TRANSIENT_CONNECTION = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_SOCKET',
]);
const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
const MAX_OBJECT_BYTES = 64 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 32 * 1024 * 1024;
const MAX_METADATA_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES = 25000;

const BUCKET = 'kyc-documents';
const PAGE_SIZE = 100;
const MANIFEST = 'manifest.enc';
const FORMAT = 'enako-kyc-backup-v1';

class BackupFailure extends Error {
  constructor(kind, request) {
    super(kind);
    this.kind = kind;
    this.request = request;
  }
}

async function at(stage, ordinal, fallback, work) {
  try {
    return await work();
  } catch (error) {
    const failure = error instanceof BackupFailure ? error : new BackupFailure(fallback);
    if (!failure.stage) {
      failure.stage = stage;
      failure.ordinal = ordinal;
    }
    if (error?.code === 'EEXIST') failure.code = 'EEXIST';
    throw failure;
  }
}

function failureReport(error) {
  const failure = error instanceof BackupFailure ? error : new BackupFailure('configuration_failure');
  return {
    stage: failure.stage ?? 'configuration',
    objectOrdinal: failure.ordinal ?? null,
    kind: failure.kind,
    ...(Number.isInteger(failure.request?.httpStatus) ? { httpStatus: failure.request.httpStatus } : {}),
    ...(failure.request ? {
      attempts: failure.request.attempts,
      requestElapsedMs: failure.request.requestElapsedMs,
    } : {}),
  };
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function seal(key, name, bytes) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(FORMAT + ':' + name));
  const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
}

function unseal(key, name, bytes) {
  if (bytes.length < 28) throw new Error();
  const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  cipher.setAAD(Buffer.from(FORMAT + ':' + name));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]);
}

async function inventory(bucket) {
  const folders = [''];
  const visited = new Set();
  const objects = new Map();
  let total = 0;
  let metadataSize = 0;
  for (const folder of folders) {
    if (visited.has(folder)) throw new Error();
    visited.add(folder);
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const { data, error } = await bucket.list(folder, {
        limit: PAGE_SIZE, offset, sortBy: { column: 'name', order: 'asc' },
      });
      if (error || !Array.isArray(data) || data.length > PAGE_SIZE) throw new Error();
      metadataSize += Buffer.byteLength(JSON.stringify(data));
      if (metadataSize > MAX_MANIFEST_BYTES) throw new BackupFailure('size_violation');
      for (const entry of data) {
        if (++total > MAX_ENTRIES) throw new BackupFailure('size_violation');
        if (typeof entry?.name !== 'string' || !entry.name ||
            /[/\\\u0000]/u.test(entry.name) || ['.', '..'].includes(entry.name)) throw new Error();
        const objectPath = folder ? folder + '/' + entry.name : entry.name;
        if (entry.id == null) folders.push(objectPath);
        else {
          if (objects.has(objectPath)) throw new Error();
          objects.set(objectPath, entry);
        }
      }
      if (data.length < PAGE_SIZE) break;
    }
  }
  return objects;
}

async function sourceBytes(bucket, objectPath) {
  const { data, error } = await bucket.download(objectPath);
  if (!error && Buffer.isBuffer(data?.bytes) && data.bytes.length <= MAX_OBJECT_BYTES) return data;
  if (!error && (Buffer.isBuffer(data?.bytes) || data?.size > MAX_OBJECT_BYTES)) throw new BackupFailure('size_violation');
  if (error || !data || !Number.isSafeInteger(data.size)) throw new BackupFailure('invalid_metadata');
  return { bytes: Buffer.from(await data.arrayBuffer()), contentType: data.type };
}

async function objectInfo(bucket, objectPath) {
  const { data, error } = await bucket.info(objectPath);
  if (error || !data || typeof data !== 'object' || Array.isArray(data)) throw new BackupFailure('invalid_metadata');
  return data;
}

function metadataFingerprint(metadata) {
  const stable = { ...metadata };
  // Source reads can change the access timestamp without changing the object.
  delete stable.last_accessed_at;
  delete stable.lastAccessedAt;
  return JSON.stringify(stable);
}

async function writeEncrypted(directory, key, name, bytes, ordinal) {
  const manifest = name === MANIFEST;
  const encrypted = await at(manifest ? 'manifest_creation' : 'encryption', ordinal, 'encryption_failure', () => {
    if (bytes.length > (manifest ? MAX_MANIFEST_BYTES : MAX_OBJECT_BYTES)) {
      throw new BackupFailure('size_violation');
    }
    return seal(key, name, bytes);
  });
  await at(manifest ? 'manifest_creation' : 'local_write', ordinal, 'filesystem_failure',
    () => fs.writeFile(path.join(directory, name), encrypted, { flag: 'wx', mode: 0o600 }));
}

async function backup(bucket, directory, key, counts) {
  const list = () => at('inventory', null, 'invalid_metadata', () => inventory(bucket));
  const before = await list();
  counts.before = before.size;
  const records = [];
  let metadataSize = 0;
  for (const [objectPath, metadata] of before) {
    const ordinal = records.length + 1;
    const info = await at('object_metadata', ordinal, 'invalid_metadata', () => objectInfo(bucket, objectPath));
    const { bytes, contentType } = await at('download', ordinal, 'connection_failure', () => sourceBytes(bucket, objectPath));
    metadataSize += Buffer.byteLength(JSON.stringify({ objectPath, metadata, info, contentType }));
    if (metadataSize > MAX_MANIFEST_BYTES) {
      await at('manifest_creation', ordinal, 'invalid_metadata', () => { throw new BackupFailure('size_violation'); });
    }
    const name = randomUUID() + '.enc';
    await writeEncrypted(directory, key, name, bytes, ordinal);
    records.push({ objectPath, metadata, info, contentType, name, size: bytes.length, sha256: digest(bytes) });
    counts.copied++;
  }
  const after = await list();
  counts.after = after.size;
  counts.added = [...after.keys()].filter(name => !before.has(name)).length;
  let checked = 0;
  let firstDrift = null;
  for (const record of records) {
    const ordinal = ++checked;
    const metadata = after.get(record.objectPath);
    if (!metadata) { counts.missing++; firstDrift ??= ordinal; continue; }
    const info = await at('object_metadata', ordinal, 'invalid_metadata', () => objectInfo(bucket, record.objectPath));
    const { bytes, contentType } = await at('download', ordinal, 'connection_failure', () => sourceBytes(bucket, record.objectPath));
    if (metadataFingerprint(record.metadata) !== metadataFingerprint(metadata) ||
        metadataFingerprint(record.info) !== metadataFingerprint(info) ||
        record.contentType !== contentType || record.sha256 !== digest(bytes)) {
      counts.changed++;
      firstDrift ??= ordinal;
    }
  }
  if (counts.added || counts.missing || counts.changed) {
    await at('consistency_check', firstDrift, 'integrity_failure', () => { throw new Error(); });
  }
  const finalInventory = await list();
  counts.after = finalInventory.size;
  counts.added = [...finalInventory.keys()].filter(name => !after.has(name)).length;
  counts.missing = [...after.keys()].filter(name => !finalInventory.has(name)).length;
  counts.changed = [...finalInventory].filter(([name, metadata]) =>
    after.has(name) && metadataFingerprint(after.get(name)) !== metadataFingerprint(metadata)).length;
  if (counts.added || counts.missing || counts.changed) {
    const index = records.findIndex(record => !finalInventory.has(record.objectPath) ||
      metadataFingerprint(after.get(record.objectPath)) !== metadataFingerprint(finalInventory.get(record.objectPath)));
    await at('consistency_check', index < 0 ? null : index + 1, 'integrity_failure', () => { throw new Error(); });
  }
  await at('manifest_creation', null, 'invalid_metadata', () =>
    writeEncrypted(directory, key, MANIFEST, Buffer.from(JSON.stringify({ format: FORMAT, bucket: BUCKET, records }))));
}

async function verify(directory, key, counts) {
  const read = (name, limit, ordinal) => at('verification', ordinal, 'filesystem_failure',
    () => readRegular(path.join(directory, name), limit));
  const encryptedManifest = await read(MANIFEST, MAX_MANIFEST_BYTES + 28, null);
  const manifest = await at('verification', null, 'integrity_failure', () => {
    const value = JSON.parse(unseal(key, MANIFEST, encryptedManifest));
    if (value.format !== FORMAT || value.bucket !== BUCKET ||
        !Array.isArray(value.records) || value.records.length > MAX_ENTRIES) throw new Error();
    return value;
  });
  const paths = new Set();
  const files = new Set([MANIFEST]);
  for (const [index, record] of manifest.records.entries()) {
    const ordinal = index + 1;
    await at('verification', ordinal, 'integrity_failure', async () => {
      if (typeof record.objectPath !== 'string' || !record.objectPath || paths.has(record.objectPath) ||
          !/^[0-9a-f-]{36}\.enc$/.test(record.name) || files.has(record.name)) throw new Error();
      paths.add(record.objectPath);
      files.add(record.name);
      const encrypted = await read(record.name, MAX_OBJECT_BYTES + 28, ordinal);
      const bytes = unseal(key, record.name, encrypted);
      if (bytes.length !== record.size || digest(bytes) !== record.sha256) throw new Error();
      counts.verified++;
    });
  }
  const actual = await at('verification', null, 'filesystem_failure', () => fs.readdir(directory));
  await at('verification', null, 'integrity_failure', () => {
    if (actual.length !== files.size || actual.some(name => !files.has(name))) throw new Error();
  });
}

function checkedAbsolute(target) {
  if (typeof target !== 'string' || !path.isAbsolute(target) ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(target))) throw new Error();
  const root = path.parse(target).root;
  const tail = target.slice(root.length);
  const parts = tail ? tail.split(process.platform === 'win32' ? /[\\/]/ : '/') : [];
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || /[\x00-\x1f\x7f]/.test(part) ||
        (process.platform === 'win32' && (/[<>:"|?*]|[ .]$/.test(part) ||
          /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)))) throw new Error();
  }
  return path.join(root, ...parts);
}

function within(root, target) {
  const relative = path.relative(root, target);
  return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

async function canonical(target, file = false) {
  const absolute = checkedAbsolute(target);
  const root = path.parse(absolute).root;
  let current = root;
  for (const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink() || (file && current === absolute ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) {
      throw new Error();
    }
  }
  const resolved = await fs.realpath(absolute);
  if (path.relative(absolute, resolved) || (file && absolute === root)) throw new Error();
  return resolved;
}

async function readRegular(target, maximum) {
  const filename = await canonical(target, true);
  const expected = await fs.lstat(filename);
  const file = await fs.open(filename, 'r');
  try {
    const stat = await file.stat();
    if (stat.size > maximum) throw new BackupFailure('size_violation');
    if (!stat.isFile() || stat.nlink !== 1 ||
        stat.dev !== expected.dev || stat.ino !== expected.ino || expected.isSymbolicLink()) throw new Error();
    const result = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < result.length) {
      const { bytesRead } = await file.read(result, size, result.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size !== stat.size) throw new Error();
    return result.subarray(0, size);
  } finally {
    await file.close();
  }
}

async function validatePaths(env, destination, creating, approvedRoot = APPROVED_ROOT) {
  const workspace = await canonical(env.KYC_BACKUP_WORKSPACE_ROOT);
  if (workspace === path.parse(workspace).root) throw new Error();
  await canonical(path.join(workspace, 'enako-ecosystem', 'apps', 'backend', 'package.json'), true);
  const root = await canonical(approvedRoot);
  if (within(workspace, root) || within(root, workspace)) throw new Error();
  const keyFile = await canonical(env.KYC_BACKUP_KEY_FILE, true);
  if (within(workspace, keyFile) || within(root, keyFile)) throw new Error();

  const absolute = checkedAbsolute(destination);
  const directory = creating
    ? path.join(await canonical(path.dirname(absolute)), path.basename(absolute))
    : await canonical(absolute);
  if (!path.relative(root, directory) || !within(root, directory)) throw new Error();
  return { keyFile, directory };
}

async function responseBytes(response, maximum) {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maximum) {
    void response.body?.cancel().catch(() => {});
    if (!response.ok) throw new BackupFailure('http_failure');
    if (!response.body) throw new BackupFailure('invalid_metadata');
    throw new BackupFailure('size_violation');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > maximum) throw new BackupFailure('size_violation');
      chunks.push(value);
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function storageBucket(origin, token, request = fetch, timeout = REQUEST_TIMEOUT_MS, backoff = 250) {
  const headers = { apikey: token, Authorization: 'Bearer ' + token };
  const objectPath = name => name.split('/').map(encodeURIComponent).join('/');
  async function read(route, maximum, payload, parseMetadata) {
    let requestElapsedMs = 0;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const started = performance.now();
      const signal = AbortSignal.timeout(timeout);
      const options = { headers, redirect: 'error', signal };
      if (payload) {
        options.method = 'POST';
        options.headers = { ...headers, 'content-type': 'application/json' };
        options.body = JSON.stringify(payload);
      }
      let httpStatus;
      try {
        const response = await request(origin + '/storage/v1/object/' + route, options);
        if (Number.isInteger(response.status) && response.status >= 100 && response.status <= 599) {
          httpStatus = response.status;
        }
        const bytes = await responseBytes(response, maximum);
        if (parseMetadata) {
          try {
            const data = JSON.parse(bytes);
            if (!parseMetadata(data)) throw new Error();
            return { data };
          } catch {
            throw new BackupFailure('invalid_metadata');
          }
        }
        return { data: { bytes, contentType: response.headers.get('content-type') ?? '' } };
      } catch (error) {
        const code = error?.cause?.code ?? error?.code;
        const timedOut = signal.aborted || error?.name === 'TimeoutError' || TIMEOUT_CODES.has(code);
        const kind = error instanceof BackupFailure ? error.kind : timedOut ? 'network_timeout' : 'connection_failure';
        const retryable = kind === 'network_timeout' ||
          (kind === 'connection_failure' && TRANSIENT_CONNECTION.has(code)) ||
          (kind === 'http_failure' && RETRYABLE_STATUS.has(httpStatus));
        requestElapsedMs += performance.now() - started;
        if (!retryable || attempt === MAX_ATTEMPTS) {
          throw new BackupFailure(kind, {
            attempts: attempt,
            requestElapsedMs: Math.round(requestElapsedMs),
            ...(httpStatus === undefined ? {} : { httpStatus }),
          });
        }
        await delay(backoff * 2 ** (attempt - 1));
      }
    }
  }

  return {
    list(prefix, options) {
      return read('list/' + BUCKET, MAX_METADATA_BYTES, { ...options, prefix }, data =>
        Array.isArray(data) && data.length <= PAGE_SIZE && data.every(entry =>
          typeof entry?.name === 'string' && entry.name && !entry.name.includes('/') &&
          !entry.name.includes('\\') && !entry.name.includes('\0') && !['.', '..'].includes(entry.name)));
    },
    info(name) {
      return read('info/' + BUCKET + '/' + objectPath(name), MAX_METADATA_BYTES, null,
        data => Boolean(data && typeof data === 'object' && !Array.isArray(data)));
    },
    download(name) {
      return read('authenticated/' + BUCKET + '/' + objectPath(name), MAX_OBJECT_BYTES);
    },
  };
}

async function run(mode, destination, env, counts, approvedRoot = APPROVED_ROOT, makeBucket = storageBucket) {
  if (!['backup', 'verify'].includes(mode)) throw new Error();
  const { keyFile, directory } = await at('path_validation', null, 'filesystem_failure',
    () => validatePaths(env, destination, mode === 'backup', approvedRoot));
  const key = await at('key_read', null, 'filesystem_failure', () => readRegular(keyFile, 32));
  try {
    if (key.length !== 32) throw new Error();
    if (mode === 'backup') {
      const endpoint = new URL(env.SUPABASE_URL);
      const project = env.KYC_BACKUP_PROJECT_REF;
      if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password ||
          endpoint.pathname !== '/' || endpoint.search || endpoint.hash ||
          !/^[a-z0-9]{20}$/.test(project ?? '') || endpoint.origin !== 'https://' + project + '.supabase.co' ||
          !env.SUPABASE_SERVICE_ROLE_KEY) throw new Error();
      const bucket = makeBucket(endpoint.origin, env.SUPABASE_SERVICE_ROLE_KEY);
      await at('local_write', null, 'filesystem_failure', () => fs.mkdir(directory, { mode: 0o700 }));
      await backup(bucket, directory, key, counts);
    }
    await verify(directory, key, counts);
  } finally {
    key.fill(0);
  }
}

async function main() {
  const counts = { before: 0, copied: 0, after: 0, added: 0, missing: 0, changed: 0, verified: 0 };
  try {
    const [mode, destination, ...extra] = process.argv.slice(2);
    if (extra.length) throw new Error();
    await run(mode, destination, process.env, counts);
    console.log(JSON.stringify({ ...counts, ok: true }));
  } catch (error) {
    console.error(JSON.stringify({ ...counts, ok: false, failure: failureReport(error) }));
    process.exitCode = 1;
  }
}

if (require.main === module) void main();
module.exports = { backup, verify, run, storageBucket, failureReport };
