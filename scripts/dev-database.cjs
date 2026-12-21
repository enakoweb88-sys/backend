const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { randomBytes, createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { Client } = require('pg');

// Provisioning is confined to this loopback cluster, never deployment DB URLs.
async function startDevDatabase() {
  const root = path.resolve(__dirname, '..');
  const local = path.join(root, '.local-dev');
  fs.mkdirSync(local, { recursive: true });
  const stateFile = path.join(local, 'state.json');
  let state;
  if (fs.existsSync(stateFile)) state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  else {
    const socket = net.createServer();
    await new Promise((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve); });
    const port = socket.address().port;
    await new Promise(resolve => socket.close(resolve));
    const secret = () => randomBytes(48).toString('hex');
    state = { version: 1, port, adminPassword: secret(), runtimePassword: secret(), password: randomBytes(18).toString('base64url'), cashPassword: randomBytes(18).toString('base64url'), access: secret(), refresh: secret(), cash: secret(), limiter: secret(), vault: randomBytes(32).toString('hex') };
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600, flag: 'wx' });
  }
  if (state.version !== 1 || !Number.isInteger(state.port) || state.port < 1024 || state.port > 65535 || !/^[a-f0-9]{96}$/.test(state.adminPassword) || !/^[a-f0-9]{96}$/.test(state.runtimePassword)) throw new Error('Invalid local database state');
  if (typeof state.cashPassword !== 'string' || !/^[A-Za-z0-9_-]{24}$/.test(state.cashPassword)) {
    state.cashPassword = randomBytes(18).toString('base64url');
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
  }
  const adminUrl = `postgresql://enako_dev_admin:${state.adminPassword}@127.0.0.1:${state.port}/postgres`;
  const runtimeUrl = `postgresql://enako_runtime:${state.runtimePassword}@127.0.0.1:${state.port}/postgres`;
  const directory = path.join(local, 'postgres');
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const pg = new EmbeddedPostgres({ databaseDir: directory, user: 'enako_dev_admin', password: state.adminPassword, port: state.port, authMethod: 'scram-sha-256', persistent: true, createPostgresUser: false, autoRehydrateSymlinks: true, initdbFlags: ['--encoding=UTF8', '--locale=C'], postgresFlags: ['-h', '127.0.0.1'], onLog: () => {}, onError: () => {} });
  let started = false;
  async function close() {
    if (!started) return;
    started = false;
    if (process.platform === 'win32' && pg.process) {
      const ctl = path.join(root, 'node_modules/@embedded-postgres/windows-x64/native/bin/pg_ctl.exe');
      await promisify(execFile)(ctl, ['stop', '-D', directory, '-m', 'fast', '-w', '-t', '15'], { windowsHide: true, timeout: 20000 });
      pg.process = undefined;
    } else await pg.stop();
  }
  let cashGrants = {};
  try {
    const existing = new Client({ connectionString: adminUrl, connectionTimeoutMillis: 1500 });
    try { await existing.connect(); await existing.query('SELECT 1'); }
    catch {
      if (!fs.existsSync(path.join(directory, 'PG_VERSION'))) await pg.initialise();
      await pg.start(); started = true;
    } finally { await existing.end().catch(() => {}); }
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    try {
      const roles = await admin.query("SELECT rolname FROM pg_roles WHERE rolname IN ('enako_runtime','anon','authenticated')");
      const names = new Set(roles.rows.map(row => row.rolname));
      // Generated hex password is validated above; no user-supplied SQL.
      if (!names.has('enako_runtime')) await admin.query(`CREATE ROLE enako_runtime LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD '${state.runtimePassword}'`);
      for (const name of ['anon', 'authenticated']) if (!names.has(name)) await admin.query(`CREATE ROLE ${name} NOLOGIN`);
      await admin.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
      await admin.query('CREATE SCHEMA IF NOT EXISTS local_setup; REVOKE ALL ON SCHEMA local_setup FROM PUBLIC; CREATE TABLE IF NOT EXISTS local_setup.migrations (name TEXT PRIMARY KEY, checksum TEXT NOT NULL)');
      for (const folder of fs.readdirSync(path.join(root, 'prisma/migrations')).sort()) {
        const file = path.join(root, 'prisma/migrations', folder, 'migration.sql');
        if (!fs.existsSync(file)) continue;
        const sql = fs.readFileSync(file, 'utf8');
        const checksum = createHash('sha256').update(sql).digest('hex');
        const applied = await admin.query('SELECT checksum FROM local_setup.migrations WHERE name = $1', [folder]);
        if (applied.rows.length) {
          // Git can change Windows checkout line endings without changing the migration.
          const lf = sql.replace(/\r\n/g, '\n');
          const equivalent = [checksum, ...[lf, lf.replace(/\n/g, '\r\n')]
            .map(text => createHash('sha256').update(text).digest('hex'))];
          if (!equivalent.includes(applied.rows[0].checksum)) throw new Error('An applied local migration changed: ' + folder);
          continue;
        }
        await admin.query('BEGIN');
        try { await admin.query(sql); await admin.query('INSERT INTO local_setup.migrations (name, checksum) VALUES ($1, $2)', [folder, checksum]); await admin.query('COMMIT'); }
        catch (error) { await admin.query('ROLLBACK'); throw error; }
      }
    } finally { await admin.end(); }
    const { PrismaClient } = require('@prisma/client');
    const bcrypt = require('bcryptjs');
    const db = new PrismaClient({ datasources: { db: { url: adminUrl } } });
    try {
      // Seed the roles supported by the migrations applied to this local database.
      const roles = await db.$queryRaw`SELECT unnest(enum_range(NULL::"RoleName"))::text AS name`;
      for (const { name } of roles) await db.role.upsert({ where: { name }, create: { name }, update: {} });
      const role = await db.role.findUniqueOrThrow({ where: { name: 'EMPLOYEE' } });
      const department = await db.department.upsert({ where: { name: 'Engineering' }, create: { name: 'Engineering' }, update: {} });
      await db.user.upsert({ where: { id: 'local-developer' }, update: {}, create: { id: 'local-developer', email: 'developer@enako.local', fullName: 'Local Developer', title: 'Software Developer', roleId: role.id, departmentId: department.id, passwordHash: await bcrypt.hash(state.password, 12) } });
      const cashFixtures = [
        { id: 'local-cash-admin', level: 'administrator', label: 'Cash Administrator', email: 'cash-admin@enako.local', terminalId: 'LOCAL-ADMIN' },
        { id: 'local-cash-ceo', level: 'ceo', label: 'Chief Executive Officer', email: 'cash-ceo@enako.local', terminalId: 'LOCAL-CEO' },
        { id: 'local-cash-coo', level: 'coo', label: 'Chief Operating Officer', email: 'cash-coo@enako.local', terminalId: 'LOCAL-COO' },
        { id: 'local-cash-operations', level: 'operations', label: 'Operations Officer', email: 'cash-operations@enako.local', terminalId: 'LOCAL-OPERATIONS' },
        { id: 'local-cash-accountant', level: 'accountant', label: 'Accountant', email: 'cash-accountant@enako.local', terminalId: 'LOCAL-ACCOUNTANT' },
        { id: 'local-cash-operator', level: 'operator', label: 'Field Cash Collector', email: 'cash-operator@enako.local', terminalId: 'LOCAL-OPERATOR' },
      ];
      const cashPasswordHash = await bcrypt.hash(state.cashPassword, 12);
      for (const fixture of cashFixtures) {
        const account = await db.cashUser.upsert({
          where: { email: fixture.email },
          create: { id: fixture.id, email: fixture.email, fullName: fixture.label, terminalId: fixture.terminalId, branch: 'Local Test Branch', jobLabel: fixture.label, passwordHash: cashPasswordHash },
          update: { fullName: fixture.label, terminalId: fixture.terminalId, branch: 'Local Test Branch', jobLabel: fixture.label, passwordHash: cashPasswordHash, status: 'ACTIVE' },
        });
        cashGrants[account.id] = fixture.level;
      }
      const cashLoginFile = path.join(local, 'cash-login.txt');
      fs.writeFileSync(cashLoginFile, [
        'ENAKO OTC LOCAL TEST LOGINS',
        '',
        'Frontend: http://localhost:3003',
        'Backend API: http://127.0.0.1:5000/api/v1',
        'Password for all accounts: ' + state.cashPassword,
        '',
        ...cashFixtures.flatMap(account => [account.label + ' (' + account.level + ')', 'Email: ' + account.email, 'Terminal ID: ' + account.terminalId, '']),
        'Local development database only; these accounts do not exist in production.',
      ].join('\n') + '\n', { mode: 0o600 });
    } finally { await db.$disconnect(); }
    const loginFile = path.join(local, 'login.txt');
    fs.writeFileSync(loginFile, `ENAKOOS LOCAL TEST LOGIN\n\nURL: http://localhost:3000/login?role=EMPLOYEE\nRole: Staff Member\nEmail: developer@enako.local\nPassword: ${state.password}\n\nThis account belongs only to your local development database.\n`, { mode: 0o600 });
    return { close, loginFile, cashLoginFile: path.join(local, 'cash-login.txt'), env: { DATABASE_URL: runtimeUrl, DIRECT_URL: runtimeUrl, JWT_ACCESS_SECRET: state.access, JWT_REFRESH_SECRET: state.refresh, CASH_JWT_SECRET: state.cash, JWT_ISSUER: 'http://127.0.0.1:5000', JWT_AUDIENCE: 'enako-local-os', RATE_LIMIT_HASH_SECRET: state.limiter, VAULT_ENCRYPTION_KEY: state.vault, VAULT_OWNER_USER_ID: 'local-developer', OS_PERMISSION_GRANTS: JSON.stringify({ 'local-developer': ['self', 'finance.read', 'finance.write', 'analytics.read', 'digital.manage', 'bd.manage', 'hr.manage', 'outreach.manage', 'audit.read'] }), CASH_ACCESS_GRANTS: JSON.stringify(cashGrants), CORS_ORIGIN: 'http://localhost:3000,http://127.0.0.1:3000,http://localhost:3003,http://127.0.0.1:3003', SENTRY_ENABLED: 'false' } };
  } catch (error) { await close().catch(() => {}); throw error; }
}
module.exports = { startDevDatabase };
