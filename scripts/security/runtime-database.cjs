'use strict';

const { fork } = require('node:child_process');
const { connect } = require('node:net');
const tls = require('node:tls');

const AUDIT_TIMEOUT_MS = 12000;

function probeEndpointTls({ host, port, ca }, address = host) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: address, port });
    let encrypted;
    const timer = setTimeout(() => complete(new Error('Database TLS handshake timed out')), 4000);
    function complete(error, report) {
      clearTimeout(timer);
      encrypted?.destroy();
      socket.destroy();
      if (error) reject(error);
      else resolve(report);
    }

    socket.on('error', complete);
    socket.once('end', () => complete(new Error('Database TLS handshake closed')));
    socket.once('connect', () => {
      // PostgreSQL SSLRequest. No StartupMessage, username or password is sent.
      const request = Buffer.alloc(8);
      request.writeUInt32BE(8, 0);
      request.writeUInt32BE(80877103, 4);
      socket.write(request);
    });
    socket.once('data', response => {
      if (response.length !== 1 || response[0] !== 0x53) {
        complete(new Error('Database endpoint refused TLS'));
        return;
      }
      encrypted = tls.connect({
        socket, servername: host, ca, rejectUnauthorized: true, minVersion: 'TLSv1.2',
      });
      encrypted.on('error', complete);
      encrypted.once('secureConnect', () => complete(null, {
        verified: encrypted.authorized,
        protocol: encrypted.getProtocol(),
        cipher: encrypted.getCipher().name,
      }));
    });
  });
}

function readDatabaseEvidence(prisma, schema, expectedRole) {
  const { Prisma } = require('@prisma/client');
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const [metadata] = await tx.$queryRaw`
      SELECT current_database() AS "databaseName", current_user AS "currentRole",
        session_user AS "sessionRole", current_schema() AS "applicationSchema",
        (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = ${schema} AND c.relkind = 'r'
           AND c.relname <> '_prisma_migrations') AS "physicalTableCount",
        (SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()) AS "enabled",
        (SELECT version FROM pg_stat_ssl WHERE pid = pg_backend_pid()) AS "protocol",
        (SELECT cipher FROM pg_stat_ssl WHERE pid = pg_backend_pid()) AS "cipher",
        (SELECT has_schema_privilege(n.oid, 'USAGE')
                AND has_table_privilege(c.oid, 'SELECT')
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = ${schema} AND c.relname = '_prisma_migrations'
            AND c.relkind IN ('r', 'p')) AS "ledgerReadable"
    `;
    const { ledgerReadable, enabled, protocol, cipher, ...identity } = metadata;
    if (identity.applicationSchema !== schema || identity.currentRole !== expectedRole) {
      throw new Error('Unexpected runtime database identity');
    }
    const ledger = { status: ledgerReadable === null ? 'absent' : ledgerReadable ? 'readable' : 'inaccessible' };
    if (ledgerReadable) {
      // The policy validates the schema as a PostgreSQL identifier before use.
      const table = Prisma.raw('"' + schema + '"."_prisma_migrations"');
      ledger.entries = await tx.$queryRaw`
        SELECT migration_name AS name, checksum,
          finished_at IS NOT NULL AS completed, rolled_back_at IS NOT NULL AS "rolledBack"
        FROM ${table} ORDER BY started_at, migration_name
      `;
    }
    return {
      ...identity,
      databaseTls: { enabled, protocol, cipher },
      migrationLedger: ledger,
    };
  }, { maxWait: 2000, timeout: 4500 });
}

async function collectEvidence() {
  const { PrismaClient } = require('@prisma/client');
  const { productionDatabaseConnection, runtimeDatabaseRole } = require('../../dist/common/database-connection');
  const connection = productionDatabaseConnection(process.env, 'runtime');
  const endpointTls = await probeEndpointTls(connection);
  const prisma = new PrismaClient({ datasources: { db: { url: connection.url } } });
  try {
    const report = await readDatabaseEvidence(prisma, connection.schema, runtimeDatabaseRole);
    const endpoint = connection.pooler ? (connection.port === 6543 ? 'transaction-pooler' : 'session-pooler') : 'direct';
    return { ...report, projectMatchesExpected: true, endpoint, endpointTls };
  } finally {
    await prisma.$disconnect();
  }
}

function runAudit(workerPath = __filename, timeout = AUDIT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const env = { NODE_ENV: 'production' };
    for (const key of ['DATABASE_URL', 'DIRECT_URL', 'SUPABASE_DB_PROJECT_REF', 'DATABASE_RUNTIME_ENDPOINT']) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    const worker = fork(workerPath, ['--worker'], {
      env, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    let report;
    const timer = setTimeout(() => {
      worker.kill('SIGKILL');
      reject(new Error('timeout'));
    }, timeout);
    worker.once('message', message => { report = message; });
    worker.once('error', () => {
      clearTimeout(timer);
      reject(new Error('failed'));
    });
    worker.once('exit', code => {
      clearTimeout(timer);
      if (code === 0 && report) resolve(report);
      else reject(new Error('failed'));
    });
  });
}

if (require.main === module) {
  if (process.argv[2] === '--worker' && process.send) {
    collectEvidence().then(report => {
      process.send(report, error => { if (error) process.exitCode = 1; });
    }).catch(() => { process.exitCode = 1; });
  } else {
    runAudit().then(report => console.log(JSON.stringify({ audit: 'database-runtime', status: 'complete', ...report })))
      .catch(error => {
        console.log(JSON.stringify({ audit: 'database-runtime', status: error.message === 'timeout' ? 'timeout' : 'failed' }));
        process.exitCode = 1;
      });
  }
}

module.exports = { probeEndpointTls, readDatabaseEvidence, runAudit };
