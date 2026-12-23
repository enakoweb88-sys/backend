require('./register-typescript.cjs');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Client } = require('pg');
const { PrismaClient } = require('@prisma/client');
const { ValidationPipe } = require('@nestjs/common');
const { Test } = require('@nestjs/testing');
const { localPostgres } = require('./local-postgres.cjs');
const bcrypt = require('bcryptjs');
let passed = 0;
async function check(name, fn) { await fn(); console.log('PASS ' + name); passed++; }
async function main() {
  const root = path.resolve(__dirname, '..'), fixture = await localPostgres();
  const runtimePassword = randomBytes(32).toString('hex');
  const runtimeUrl = new URL(fixture.url); runtimeUrl.username = 'enako_runtime'; runtimeUrl.password = runtimePassword;
  const admin = new Client({ connectionString: fixture.url }); await admin.connect();
  await admin.query('CREATE ROLE enako_runtime LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD ' + "'" + runtimePassword + "'");
  await admin.query('CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  for (const directory of fs.readdirSync(path.join(root, 'prisma/migrations')).sort()) {
    const file = path.join(root, 'prisma/migrations', directory, 'migration.sql');
    if (!fs.existsSync(file)) continue;
    const sql = fs.readFileSync(file, 'utf8');
    if (directory === '20261223000200_device_details') {
      await check('existing asset retains its number, serial and revision through the details migration', async () => {
        await admin.query('BEGIN');
        try {
          await admin.query("INSERT INTO company_devices(id,number,kind,model,serial,location,revision) VALUES(gen_random_uuid(),52,'Desktop','Legacy','OLD52','Office',4)");
          await admin.query(sql);
          const row = (await admin.query('SELECT number, serial, revision, brand FROM company_devices')).rows[0];
          assert.deepEqual(row, { number: 52, serial: 'OLD52', revision: 4, brand: null });
        } finally { await admin.query('ROLLBACK'); }
      });
    }
    await admin.query(sql);
  }
  const prisma = new PrismaClient({ datasources: { db: { url: runtimeUrl.href } } });
  const cwd = process.cwd(), isolated = fs.mkdtempSync(path.join(root, '.test-runtime/app-'));
  let app;
  try {
    await check('RLS denies anonymous database access and runtime cannot create tables', async () => {
      await admin.query('SET ROLE anon'); await assert.rejects(admin.query('SELECT * FROM users'), /permission denied/); await admin.query('RESET ROLE');
      for (const role of ['anon', 'authenticated']) {
        await admin.query('SET ROLE ' + role);
        await assert.rejects(admin.query('SELECT * FROM "Donation"'), /permission denied/);
        await admin.query('RESET ROLE');
      }
      const tables = await admin.query("SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname = 'public'");
      assert.ok(tables.rows.length > 0);
      for (const table of tables.rows) assert.equal(table.rowsecurity, true, 'Missing RLS: ' + table.tablename);
      assert.equal(await prisma.donation.count(), 0);
      await assert.rejects(prisma.$executeRawUnsafe('CREATE TABLE public.forbidden_fixture (id int)'), /permission denied/);
      const { PrismaService } = require('../src/modules/prisma/prisma.service.ts'); await PrismaService.prototype.onModuleInit.call(prisma);
    });
    const roles = {}, users = {}, password = randomBytes(24).toString('hex'), passwordHash = await bcrypt.hash(password, 12);
    for (const name of ['CEO', 'MANAGER', 'CTO', 'EMPLOYEE', 'OUTREACH_MANAGER']) roles[name] = await prisma.role.create({ data: { name } });
    for (const [name, role] of Object.entries({ ceo: 'CEO', manager: 'MANAGER', cto: 'CTO', engineer: 'EMPLOYEE', other: 'EMPLOYEE', outreach: 'OUTREACH_MANAGER' })) users[name] = await prisma.user.create({ data: { fullName: name, email: name + '@fixture.invalid', passwordHash, roleId: roles[role].id, responsibilities: name === 'collector' ? JSON.stringify({ cashManaged: true }) : null } });
    const cashPassword = randomBytes(24).toString('hex'), cashHash = await bcrypt.hash(cashPassword, 12);
    const cashUsers = {};
    for (const [name, email] of [['admin', users.manager.email], ['collector', 'collector@fixture.invalid']]) cashUsers[name] = await prisma.cashUser.create({ data: { fullName: 'Personal Cash ' + name, email, terminalId: 'FIXTURE-' + name, passwordHash: cashHash } });
    // No environment files or remote credentials can enter the test application.
    for (const key of Object.keys(process.env)) if (/SMTP|RESEND|SUPABASE|MTN_|PIX|CASH_|JWT_|CF_ACCESS|OS_PERMISSION|ENAKO_API|ENAKO_AI/.test(key)) delete process.env[key];
    Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: runtimeUrl.href, DIRECT_URL: runtimeUrl.href, JWT_ACCESS_SECRET: randomBytes(48).toString('hex'), JWT_REFRESH_SECRET: randomBytes(48).toString('hex'), JWT_ISSUER: 'fixture', JWT_AUDIENCE: 'fixture-os', CASH_JWT_SECRET: randomBytes(48).toString('hex'), CASH_ACCESS_GRANTS: JSON.stringify({ [cashUsers.collector.id]: 'operator', [cashUsers.admin.id]: 'administrator' }), RATE_LIMIT_HASH_SECRET: randomBytes(48).toString('hex'), GATEWAY_ACCESS_MODE: 'local-only', CORS_ORIGIN: 'http://127.0.0.1:3000' });
    process.env.FILE_SCANNER_MODE = 'required';
    process.env.CTO_SECRETS_ENCRYPTION_KEY = randomBytes(32).toString('hex');
    delete process.env.FILE_SCANNER_EMBEDDED;
    process.chdir(isolated);
    const { AppModule } = require('../src/app.module.ts'), { PrismaService } = require('../src/modules/prisma/prisma.service.ts'), { MailService } = require('../src/modules/mail/mail.service.ts');
    let verification;
    const mail = new Proxy({}, { get: (_target, name) => name === 'then' ? undefined : async options => {
      if (options?.subject === 'ENAKO OS Secrets verification') verification = options;
      return { success: true, messageId: 'mock-fixture' };
    } });
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(PrismaService).useValue(prisma).overrideProvider(MailService).useValue(mail).compile();
    // Surface fixture-only initialization failures without a production error response.
    await module.get(require('../src/modules/auth/auth.service.ts').AuthService).login({ email: users.ceo.email, password });
    app = module.createNestApplication({ logger: false }); app.setGlobalPrefix('api/v1'); app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true })); await app.listen(0, '127.0.0.1');
    const base = await app.getUrl();
    const call = async (route, method = 'GET', body, token) => { const response = await fetch(base + '/api/v1' + route, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: response.status, data: await response.json() }; };
    const tokens = {};
    await check('full backend starts with isolated, restricted runtime role and all real guards', async () => {
      for (const name of Object.keys(users)) { const result = await call('/auth/login', 'POST', { email: users[name].email, password }); assert.equal(result.status, 201, JSON.stringify(result.data)); tokens[name] = result.data.accessToken; }
    });
    await check('Secrets require CTO account email verification and isolate encrypted group data', async () => {
      for (const role of ['ceo', 'engineer', 'manager', 'outreach']) {
        assert.equal((await call('/secrets/request-code', 'POST', {}, tokens[role])).status, 403);
      }
      assert.equal((await call('/secrets/groups', 'GET', undefined, tokens.cto)).status, 403);
      const request = () => call('/secrets/request-code', 'POST', {}, tokens.cto);
      const verify = code => call('/secrets/verify', 'POST', { code }, tokens.cto);
      assert.equal((await request()).status, 201);
      assert.equal(verification.to, users.cto.email);
      assert.equal(verification.exactRecipient, true);
      assert.equal((await request()).status, 429);
      const where = { userId: users.cto.id };
      await prisma.secretAccess.update({ where, data: { expiresAt: new Date(0), requestedAt: new Date(0) } });
      assert.equal((await verify(verification.text.match(/\d{6}/)[0])).status, 403);
      assert.equal((await request()).status, 201);
      const code = verification.text.match(/\d{6}/)[0];
      assert.equal((await verify('000000')).status, 403);
      const unlocked = await verify(code);
      assert.equal(unlocked.status, 201);
      assert.equal((await verify(code)).status, 403);
      const access = async (path, method = 'GET', data, jwt = tokens.cto) => fetch(base + '/api/v1/secrets/groups' + path, {
        method, headers: { Authorization: 'Bearer ' + jwt, 'x-vault-token': unlocked.data.token, 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      const created = await access('', 'POST', { name: 'Production' });
      assert.equal(created.status, 201);
      const { id } = await created.json();
      const path = '/' + id;
      const entries = [{ key: 'DB_URL', type: 'Database URL', value: 'fixture-secret', explanation: 'Primary database', instructions: 'Set in Render' }];
      const payload = { entries, version: 1 };
      assert.equal((await access(path, 'PUT', payload)).status, 200);
      assert.equal((await access(path, 'PUT', payload)).status, 409);
      const stored = await prisma.secretGroup.findUniqueOrThrow({ where: { id } });
      assert.doesNotMatch(stored.ciphertext, /fixture-secret|Primary database|DB_URL/);
      assert.equal((await access(path, 'GET', undefined, tokens.ceo)).status, 403);
      assert.equal((await call('/vault/platforms', 'GET', undefined, tokens.cto)).status >= 400, true);
      const opened = await access(path);
      assert.match(opened.headers.get('cache-control'), /no-store/);
      assert.deepEqual((await opened.json()).entries, entries);
      await call('/secrets/lock', 'POST', {}, tokens.cto);
      assert.equal((await access(path)).status, 403);
    });
    await check('CTO device labels retain their identity through custody changes', async () => {
      const device = { kind: 'Laptop', model: 'Test', serial: ' sn-101 ', location: 'Store' };
      assert.equal((await call('/devices')).status, 401);
      for (const token of [tokens.ceo, tokens.manager, tokens.engineer]) {
        assert.equal((await call('/devices', 'POST', device, token)).status, 403);
      }
      const saved = await call('/devices', 'POST', device, tokens.cto);
      assert.equal(saved.status, 201, JSON.stringify(saved.data));
      assert.equal(saved.data.serial, 'SN-101');
      assert.equal((await call('/devices', 'POST', { ...device, serial: 'SN-101' }, tokens.cto)).status, 409);
      const path = '/devices/' + saved.data.id;
      const recovery = await fetch(base + '/api/v1/public' + path);
      assert.equal(recovery.status, 200);
      assert.match(recovery.headers.get('content-type'), /text\/html/);
      const html = await recovery.text();
      assert.ok(html.includes('https://enakoos.com/app' + path));
      assert.ok(html.includes('ENK-DEV-000001') && html.includes('Laptop'));
      assert.ok(html.includes('tel:+237670671249') && html.includes('mailto:support@enako.cm'));
      assert.doesNotMatch(html, /SN-101|Store|Registered at|fixture.invalid/);
      assert.equal((await call('/devices', 'GET', undefined, tokens.ceo)).data.devices.length, 1);
      const assign = { revision: 1, status: 'Assigned', holderId: users.engineer.id, location: 'Office', note: 'Issued' };
      assert.equal((await call(path, 'PATCH', assign, tokens.cto)).status, 200);
      assert.equal((await call(path, 'PATCH', assign, tokens.ceo)).status, 403);
      const executive = await call(path, 'GET', undefined, tokens.ceo);
      assert.equal(executive.data.holder.id, users.engineer.id);
      assert.equal(executive.data.events.length, 2);
      assert.equal(await (await fetch(base + '/api/v1/public' + path)).text(), html);
      assert.equal((await call(path, 'PATCH', assign, tokens.cto)).status, 409);
      assert.equal((await call(path, 'GET', undefined, tokens.engineer)).status, 403);
      const returned = await call(path, 'PATCH', { ...assign, status: 'Available', revision: 2, note: 'Returned' }, tokens.cto);
      assert.equal(returned.data.holderId, null);
      const profile = await call(path, 'GET', undefined, tokens.cto);
      assert.equal(profile.data.events.length, 3);
      assert.equal(profile.data.number, saved.data.number);
      assert.equal((await call('/devices', 'GET', undefined, tokens.cto)).data.devices.length, 1);
    });
    await check('public endpoints work while every sensitive module denies anonymous requests', async () => {
      const health = await call('/health'); assert.equal(health.status, 200); assert.deepEqual(health.data, { status: 'ok' });
      assert.equal((await call('/public/impact')).status, 200);
      for (const route of ['/finance/banking', '/analytics/overview', '/digital/posts', '/bd/leads', '/outreach/admin/posts', '/employees', '/kyc/submissions', '/cash-collections']) assert.equal((await call(route)).status, 401, route);
    });
    await check('employee sensitive-route denial, explicit outreach role and manager escalation denial', async () => {
      for (const route of ['/finance/banking', '/analytics/overview', '/digital/posts', '/bd/leads', '/outreach/admin/posts']) assert.equal((await call(route, 'GET', undefined, tokens.engineer)).status, 403, route);
      assert.equal((await call('/outreach/admin/posts', 'GET', undefined, tokens.outreach)).status, 200);
      assert.equal((await call('/employees', 'POST', { email: 'escalation@fixture.invalid', fullName: 'Fixture', role: 'CEO', password }, tokens.manager)).status, 403);
      for (const token of [tokens.engineer, tokens.manager]) assert.equal((await call('/admin/audit-logs', 'GET', undefined, token)).status, 403);
      const event = await prisma.auditLog.create({ data: { actorId: users.ceo.id, action: 'FIXTURE_EVENT', entity: 'transaction', entityId: 'synthetic', metadata: { privatePayload: 'must-not-be-returned' } } });
      const audit = await call('/admin/audit-logs', 'GET', undefined, tokens.ceo); assert.equal(audit.status, 200);
      assert.ok(audit.data.some(row => row.id === event.id)); assert.doesNotMatch(JSON.stringify(audit.data), /privatePayload|passwordHash|must-not-be-returned/);
    });
    await check('tasks and objectives persist with employee/creator privacy and assignment notifications', async () => {
      const personal = await call('/tasks', 'POST', { title: 'Private work' }, tokens.engineer); assert.equal(personal.status, 201);
      assert.equal((await call('/tasks/' + personal.data.id, 'GET', undefined, tokens.ceo)).status, 403);
      const task = await call('/tasks', 'POST', { title: 'Assigned work', assigneeId: users.engineer.id }, tokens.ceo); assert.equal(task.status, 201);
      assert.equal((await call('/tasks/' + task.data.id, 'GET', undefined, tokens.engineer)).status, 200);
      const goal = await call('/goals', 'POST', { title: 'Daily fixture objective', scope: 'PERSONAL', cadence: 'DAILY' }, tokens.engineer); assert.equal(goal.status, 201, JSON.stringify(goal.data));
      assert.equal((await call('/goals/' + goal.data.id, 'GET', undefined, tokens.ceo)).status, 404);
      assert.ok(await prisma.notification.count({ where: { userId: users.engineer.id } })); assert.equal(await prisma.goal.count({ where: { id: goal.data.id, ownerId: users.engineer.id } }), 1);
    });
    await check('Cash identity is independent and a collection never creates company accounting records', async () => {
      assert.equal((await call('/auth/login', 'POST', { email: cashUsers.collector.email, password })).status, 401);
      const login = await call('/cash-auth/login', 'POST', { identifier: cashUsers.collector.email, password: cashPassword }); assert.equal(login.status, 201);
      const record = await call('/cash-collections', 'POST', { clientName: 'Synthetic Client', location: 'Fixture', amountCollected: 20, description: '{}' }, login.data.accessToken); assert.equal(record.status, 201, JSON.stringify(record.data));
      assert.equal(await prisma.transaction.count(), 0);
      assert.equal(await prisma.cashTransaction.count(), 0);
      assert.equal(await prisma.user.count({ where: { email: cashUsers.collector.email } }), 0);
      assert.equal((await call('/cash-collections/' + record.data.id, 'GET', undefined, tokens.ceo)).status, 401);
    });
    await check('OS roles, matching emails, tokens and record IDs confer no cross-application access', async () => {
      const deniedCash = await call('/cash-auth/login', 'POST', { identifier: users.manager.email, password }); assert.equal(deniedCash.status, 401);
      const login = await call('/cash-auth/login', 'POST', { identifier: cashUsers.admin.email, password: cashPassword }); assert.equal(login.status, 201); const cashToken = login.data.accessToken;
      assert.equal(login.data.user.osRole, undefined);
      for (const route of ['/employees', '/transactions', '/kyc/submissions', '/goals', '/reports/daily', '/files']) assert.equal((await call(route, 'GET', undefined, cashToken)).status, 401, route);
      for (const route of ['/cash-collections', '/cash-transactions', '/cash-kyc/submissions']) assert.equal((await call(route, 'GET', undefined, tokens.ceo)).status, 401, route);
      assert.equal((await call('/cash-transactions', 'GET', undefined, cashToken)).status, 200);
      assert.equal((await call('/cash-kyc/submissions', 'GET', undefined, cashToken)).status, 200);
      const created = await call('/cash-collections/collectors', 'POST', { fullName: 'Independent cash identity', email: users.engineer.email, password: cashPassword }, cashToken); assert.equal(created.status, 201);
      assert.equal(await prisma.user.count({ where: { email: users.engineer.email } }), 1); assert.equal(await prisma.cashUser.count({ where: { email: users.engineer.email } }), 1);
    });
    await check('meals reject concurrent duplicate employee entries and expenses preserve details with independent review', async () => {
      const results = await Promise.all(Array.from({ length: 3 }, () => call('/meals', 'POST', { employeeId: users.engineer.id, date: '2026-11-05', status: 'ATE' }, tokens.engineer)));
      assert.equal(results.filter(result => result.status === 201).length, 1); assert.equal(results.filter(result => result.status === 409).length, 2);
      const expense = await call('/expenses', 'POST', { description: 'Fixture claim', amount: 20, department: 'Engineering', expenseDate: '2026-11-04', paymentMethod: 'Cash', notes: 'Fixture note' }, tokens.manager);
      assert.equal(expense.status, 201); assert.equal(expense.data.department, 'Engineering'); assert.equal(expense.data.status, 'PENDING');
      assert.equal((await call('/expenses/' + expense.data.id + '/approve', 'PATCH', {}, tokens.manager)).status, 403);
      assert.equal((await call('/expenses/' + expense.data.id + '/approve', 'PATCH', {}, tokens.ceo)).status, 200);
      assert.equal((await call('/expenses/' + expense.data.id + '/approve', 'PATCH', {}, tokens.ceo)).status, 409);
    });
    await check('KYC file submission persists exact bytes privately; scanner outage and unrelated readers are denied', async () => {
      const net = require('node:net');
      const scanner = net.createServer(socket => { let received = Buffer.alloc(0); socket.on('data', chunk => { received = Buffer.concat([received, chunk]); if (received.length >= 18 && received.subarray(-4).equals(Buffer.alloc(4))) socket.end('stream: OK\0'); }); });
      await new Promise(resolve => scanner.listen(0, '127.0.0.1', resolve));
      Object.assign(process.env, { FILE_SCANNER_HOST: '127.0.0.1', FILE_SCANNER_PORT: String(scanner.address().port) });
      const bytes = Buffer.from('%PDF-1.7\nfixture identity document');
      const form = () => { const data = new FormData(); data.set('applicantType', 'individual'); data.set('applicantName', 'Synthetic Applicant'); data.set('payload', JSON.stringify({ address: 'Fixture' })); data.set('identity', new Blob([bytes], { type: 'text/html' }), 'identity.pdf'); return data; };
      try {
        const result = await fetch(base + '/api/v1/kyc/submissions', { method: 'POST', body: form() }); assert.equal(result.status, 201); const submission = await result.json();
        const file = await prisma.secureFile.findFirst({ where: { parentId: submission.id, scope: 'kyc' } }); assert.ok(file); assert.deepEqual(Buffer.from(file.data), bytes); assert.equal(file.mimeType, 'application/pdf');
        const documentRecord = await prisma.kycDocument.findFirst({ where: { submissionId: submission.id } });
        assert.ok(documentRecord);
        assert.equal(documentRecord.fileUrl, '/api/v1/files/private/' + file.id);
        const route = '/kyc/submissions/' + submission.id + '/documents/' + documentRecord.id + '/file';
        assert.equal((await call(route)).status, 401);
        assert.equal((await call(route, 'GET', undefined, tokens.engineer)).status, 403);
        for (const token of [tokens.ceo, tokens.manager]) {
          const document = await fetch(base + '/api/v1' + route, { headers: { Authorization: 'Bearer ' + token } });
          assert.equal(document.status, 200);
          assert.equal(document.headers.get('cache-control'), 'private, no-store');
          assert.deepEqual(Buffer.from(await document.arrayBuffer()), bytes);
          assert.equal((await call('/files/private/' + file.id, 'GET', undefined, token)).status, 404);
        }
        const invalidRoute = '/kyc/submissions/' + submission.id + '/documents/' + randomBytes(16).toString('hex') + '/file';
        assert.equal((await call(invalidRoute, 'GET', undefined, tokens.ceo)).status, 404);
        const malformedRoute = '/kyc/submissions/' + submission.id + '/documents/invalid%2Fid/file';
        assert.equal((await call(malformedRoute, 'GET', undefined, tokens.manager)).status, 404);
        const cashLogin = await call('/cash-auth/login', 'POST', { identifier: cashUsers.admin.email, password: cashPassword });
        const cashResult = await fetch(base + '/api/v1/cash-kyc/submissions', { method: 'POST', body: form() }); assert.equal(cashResult.status, 201);
        const cashSubmission = await cashResult.json();
        const cashFile = await prisma.cashDocument.findFirst({ where: { parentId: cashSubmission.id } }); assert.ok(cashFile); assert.deepEqual(Buffer.from(cashFile.data), bytes);
        assert.equal(await prisma.secureFile.count(), 1); assert.equal(await prisma.kycSubmission.count(), 1);
        const cashRoute = '/cash-collections/documents/' + cashFile.id;
        assert.equal((await call(cashRoute, 'GET', undefined, tokens.ceo)).status, 401);
        assert.equal((await call('/files/private/' + cashFile.id, 'GET', undefined, tokens.ceo)).status, 404);
        const cashDownload = await fetch(base + '/api/v1' + cashRoute, { headers: { Authorization: 'Bearer ' + cashLogin.data.accessToken } });
        assert.equal(cashDownload.status, 200); assert.deepEqual(Buffer.from(await cashDownload.arrayBuffer()), bytes);
        const approval = await call('/cash-kyc/submissions/' + cashSubmission.id + '/review', 'PATCH', { status: 'APPROVED' }, cashLogin.data.accessToken); assert.equal(approval.status, 200);
        assert.equal((await call('/cash-kyc/submissions/' + cashSubmission.id + '/review', 'PATCH', { status: 'APPROVED' }, cashLogin.data.accessToken)).status, 200);
        assert.equal(await prisma.cashClient.count({ where: { id: 'C-KYC-' + cashSubmission.id } }), 1);
        assert.equal(await prisma.cashAuditLog.count({ where: { entityId: cashSubmission.id, action: 'CASH_KYC_REVIEWED' } }), 1);
        delete process.env.FILE_SCANNER_HOST;
        assert.equal((await fetch(base + '/api/v1/kyc/submissions', { method: 'POST', body: form() })).status, 503);
        assert.equal(await prisma.kycSubmission.count(), 1);
        process.env.FILE_SCANNER_MODE = 'auto'; process.env.FILE_SCANNER_EMBEDDED = 'false';
        const unscannedOs = await fetch(base + '/api/v1/kyc/submissions', { method: 'POST', body: form() });
        assert.equal(unscannedOs.status, 201); const unscannedOsSubmission = await unscannedOs.json();
        const unscannedOsFile = await prisma.secureFile.findFirst({ where: { parentId: unscannedOsSubmission.id } });
        assert.equal(unscannedOsFile.scanStatus, 'UNSCANNED');
        const unscannedDocument = await prisma.kycDocument.findFirst({ where: { submissionId: unscannedOsSubmission.id } });
        assert.ok(unscannedDocument);
        const secondRoute = '/kyc/submissions/' + unscannedOsSubmission.id + '/documents/' + unscannedDocument.id + '/file';
        const wrongSubmission = '/kyc/submissions/' + unscannedOsSubmission.id + '/documents/' + documentRecord.id + '/file';
        assert.equal((await call(wrongSubmission, 'GET', undefined, tokens.manager)).status, 404);
        await prisma.kycDocument.update({ where: { id: unscannedDocument.id }, data: { fileUrl: documentRecord.fileUrl } });
        try {
          assert.equal((await call(secondRoute, 'GET', undefined, tokens.ceo)).status, 404);
        } finally {
          await prisma.kycDocument.update({ where: { id: unscannedDocument.id }, data: { fileUrl: unscannedDocument.fileUrl } });
        }
        const osDownload = await fetch(base + '/api/v1' + secondRoute, { headers: { Authorization: 'Bearer ' + tokens.ceo } });
        assert.equal(osDownload.status, 200); assert.deepEqual(Buffer.from(await osDownload.arrayBuffer()), bytes);
        assert.equal((await call('/files/private/' + unscannedOsFile.id, 'GET', undefined, tokens.engineer)).status, 404);
        const unscannedCash = await fetch(base + '/api/v1/cash-kyc/submissions', { method: 'POST', body: form() });
        assert.equal(unscannedCash.status, 201); const unscannedCashSubmission = await unscannedCash.json();
        const unscannedCashFile = await prisma.cashDocument.findFirst({ where: { parentId: unscannedCashSubmission.id } });
        assert.equal(unscannedCashFile.scanStatus, 'UNSCANNED');
        const cashUnscannedDownload = await fetch(base + '/api/v1/cash-collections/documents/' + unscannedCashFile.id, { headers: { Authorization: 'Bearer ' + cashLogin.data.accessToken } });
        assert.equal(cashUnscannedDownload.status, 200); assert.deepEqual(Buffer.from(await cashUnscannedDownload.arrayBuffer()), bytes);
        assert.equal((await call('/cash-collections/documents/' + unscannedCashFile.id, 'GET', undefined, tokens.ceo)).status, 401);
        const reportForm = new FormData(); reportForm.append('title', 'Scanner-disabled fixture report'); reportForm.append('documents', new Blob([bytes], { type: 'application/pdf' }), 'fixture.pdf');
        const reportUpload = await fetch(base + '/api/v1/reports/daily/upload', { method: 'POST', body: reportForm, headers: { Authorization: 'Bearer ' + tokens.engineer } });
        assert.equal(reportUpload.status, 201); const report = await reportUpload.json();
        const reportDownload = await fetch(base + '/api/v1/reports/daily/' + report.id + '/documents/' + report.documents[0].id, { headers: { Authorization: 'Bearer ' + tokens.manager } });
        assert.equal(reportDownload.status, 200); assert.deepEqual(Buffer.from(await reportDownload.arrayBuffer()), bytes);
        assert.equal(await prisma.kycSubmission.count(), 2); assert.equal(await prisma.cashKycSubmission.count(), 2);
      } finally { delete process.env.FILE_SCANNER_HOST; delete process.env.FILE_SCANNER_PORT; delete process.env.FILE_SCANNER_EMBEDDED; process.env.FILE_SCANNER_MODE = 'required'; await new Promise(resolve => scanner.close(resolve)); }
    });
    await check('subscription receipts are private even from the employee who uploads them', async () => {
      const details = { name: 'Fixture subscription', cost: 25, cycle: 'Monthly', startDate: '2026-11-05', nextBilling: '2026-12-05' };
      const pdf = Buffer.from('%PDF-1.7\nfixture subscription receipt');
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jApUAAAAASUVORK5CYII=', 'base64');
      const upload = (route, token, bytes, fileName, fields = {}) => {
        const body = new FormData();
        for (const [key, value] of Object.entries(fields)) body.set(key, String(value));
        body.set('receipt', new Blob([bytes]), fileName);
        return fetch(base + '/api/v1' + route, { method: 'POST', body, headers: { Authorization: 'Bearer ' + token } });
      };
      const checkReceipt = async (url, bytes, mimeType) => {
        for (const token of [tokens.ceo, tokens.manager, tokens.cto]) {
          const result = await fetch(base + url, { headers: { Authorization: 'Bearer ' + token } });
          assert.equal(result.status, 200);
          assert.equal(result.headers.get('content-type'), mimeType);
          assert.equal(result.headers.get('cache-control'), 'private, no-store');
          assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes);
        }
        for (const token of [tokens.engineer, tokens.other, tokens.outreach]) {
          assert.equal((await call(url.slice('/api/v1'.length), 'GET', undefined, token)).status, 404);
        }
        assert.equal((await call(url.slice('/api/v1'.length))).status, 401);
      };

      process.env.FILE_SCANNER_MODE = 'disabled';
      try {
        const invalid = await upload('/subscriptions', tokens.engineer, Buffer.from('invalid'), 'receipt.pdf', details);
        assert.equal(invalid.status, 400);
        assert.equal(await prisma.subscription.count({ where: { name: details.name } }), 0);
        const created = await upload('/subscriptions', tokens.engineer, pdf, 'receipt.pdf', details);
        assert.equal(created.status, 201);
        const { id, receiptUrl } = await created.json();
        assert.equal(receiptUrl, undefined);
        const employeeList = await call('/subscriptions', 'GET', undefined, tokens.engineer);
        assert.equal(employeeList.data.find(sub => sub.id === id).receiptUrl, undefined);
        const managerList = await call('/subscriptions', 'GET', undefined, tokens.manager);
        const employeeReceiptUrl = managerList.data.find(sub => sub.id === id).receiptUrl;
        await checkReceipt(employeeReceiptUrl, pdf, 'application/pdf');
        const legacyFileId = employeeReceiptUrl.split('/').at(-1);
        await prisma.secureFile.update({ where: { id: legacyFileId }, data: { scope: 'general' } });
        await checkReceipt(employeeReceiptUrl, pdf, 'application/pdf');
        const ctoList = await call('/subscriptions', 'GET', undefined, tokens.cto);
        assert.equal(ctoList.data.find(sub => sub.id === id).receiptUrl, employeeReceiptUrl);
        assert.equal((await call('/subscriptions/' + id, 'DELETE', undefined, tokens.cto)).status, 404);
        assert.equal((await call('/subscriptions/' + id, 'DELETE', undefined, tokens.engineer)).status, 403);

        const ctoCreated = await upload('/subscriptions', tokens.cto, pdf, 'receipt.pdf', details);
        assert.equal(ctoCreated.status, 201);
        const ctoSubscription = await ctoCreated.json();
        await checkReceipt(ctoSubscription.receiptUrl, pdf, 'application/pdf');
        const deleted = await fetch(base + '/api/v1/subscriptions/' + ctoSubscription.id, {
          method: 'DELETE', headers: { Authorization: 'Bearer ' + tokens.cto },
        });
        assert.equal(deleted.status, 204);
        assert.equal(await prisma.subscription.count({ where: { id: ctoSubscription.id } }), 0);
        assert.equal(await prisma.secureFile.count({ where: { parentId: ctoSubscription.id } }), 0);
        assert.equal((await call(ctoSubscription.receiptUrl.slice('/api/v1'.length), 'GET', undefined, tokens.cto)).status, 404);

        const existing = await call('/subscriptions', 'POST', details, tokens.engineer);
        assert.equal(existing.status, 201);
        const receiptRoute = '/subscriptions/' + existing.data.id + '/receipt';
        assert.equal((await upload(receiptRoute, tokens.engineer, png, 'receipt.png')).status, 403);
        const attached = await upload(receiptRoute, tokens.manager, png, 'receipt.png');
        assert.equal(attached.status, 201);
        await checkReceipt((await attached.json()).receiptUrl, png, 'image/png');
        assert.equal((await upload(receiptRoute, tokens.manager, png, 'receipt.png')).status, 409);
      } finally {
        process.env.FILE_SCANNER_MODE = 'required';
      }
    });
    await check('message and notification reads survive reauthentication and remain private per employee', async () => {
      const privateChat = await call('/private-chat', 'POST', { recipientId: users.engineer.id }, tokens.ceo);
      assert.equal(privateChat.status, 201);
      const channel = privateChat.data.name;
      const sent = await call('/messages', 'POST', { channel, content: 'Synthetic read-state verification' }, tokens.ceo);
      assert.equal(sent.status, 201);
      let inbox = await call('/messages/unread', 'GET', undefined, tokens.engineer);
      assert.ok(inbox.data.some(message => message.id === sent.data.id));
      assert.equal((await call('/messages/read', 'PATCH', { channel, messageIds: [sent.data.id] }, tokens.other)).status, 403);
      assert.equal((await call('/messages/read', 'PATCH', { channel, messageIds: [sent.data.id] }, tokens.engineer)).status, 200);
      const notification = await prisma.notification.findFirst({ where: { userId: users.engineer.id, title: 'New private message' }, orderBy: { createdAt: 'desc' } });
      assert.equal((await call('/notifications/' + notification.id + '/read', 'PATCH', undefined, tokens.other)).status, 404);
      assert.equal((await call('/notifications/' + notification.id + '/read', 'PATCH', undefined, tokens.engineer)).status, 200);
      const login = await call('/auth/login', 'POST', { email: users.engineer.email, password }); assert.equal(login.status, 201);
      const freshToken = login.data.accessToken;
      inbox = await call('/messages/unread', 'GET', undefined, freshToken);
      assert.ok(!inbox.data.some(message => message.id === sent.data.id));
      const notifications = await call('/notifications', 'GET', undefined, freshToken);
      assert.ok(notifications.data.find(item => item.id === notification.id).readAt);
      const newMessage = await call('/messages', 'POST', { channel, content: 'New message stays unread' }, tokens.ceo);
      inbox = await call('/messages/unread', 'GET', undefined, freshToken);
      assert.ok(inbox.data.some(message => message.id === newMessage.data.id));
      assert.ok(!inbox.data.some(message => message.id === sent.data.id));
      assert.equal((await call('/messages/unread')).status, 401);
      assert.equal((await call('/notifications/unread-count', 'GET', undefined, freshToken)).data.count >= 1, true);
    });
    await check('custom catering providers persist with fixed pricing and employee payroll data stays private', async () => {
      assert.equal((await call('/meals/providers')).status, 401);
      const own = await call('/meals', 'POST', { employeeId: users.engineer.id, date: '2026-11-08', status: 'ATE', vendor: ' Mami   Fixture ', mealName: 'Beans and plantain', price: 1, companyAmount: 999, employeeAmount: 1 }, tokens.engineer);
      assert.equal(own.status, 201); assert.equal(own.data.vendor, 'Mami Fixture');
      assert.equal(Number(own.data.totalAmount), 1000); assert.equal(Number(own.data.companyAmount), 500); assert.equal(Number(own.data.employeeAmount), 500);
      const other = await call('/meals', 'POST', { employeeId: users.engineer.id, date: '2026-11-08', status: 'ATE', vendor: 'Second Fixture Provider', mealName: 'Rice' }, tokens.other);
      assert.equal(other.status, 201); assert.equal(other.data.employeeId, users.other.id);
      const providers = await call('/meals/providers', 'GET', undefined, tokens.engineer);
      assert.ok(providers.data.includes('Mami Fixture')); assert.ok(providers.data.includes('Second Fixture Provider'));
      assert.ok(providers.data.every(name => typeof name === 'string'));
      const personal = await call('/meals', 'GET', undefined, tokens.engineer);
      assert.ok(personal.data.items.every(meal => meal.employeeId === users.engineer.id));
      assert.ok(!personal.data.items.some(meal => meal.id === other.data.id));
      const manager = await call('/meals', 'GET', undefined, tokens.manager);
      assert.ok(manager.data.items.some(meal => meal.id === other.data.id));
      assert.equal((await call('/meals', 'POST', { employeeId: users.engineer.id, date: '2026-11-09', status: 'ATE', vendor: 'Other', mealName: 'Rice' }, tokens.engineer)).status, 400);
    });
    await check('same-office users have independent login budgets and forwarded headers cannot bypass account limits', async () => {
      for (let i = 0; i < 5; i++) assert.equal((await call('/auth/login', 'POST', { email: 'absent@fixture.invalid', password })).status, 401);
      const blocked = await fetch(base + '/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '192.0.2.22' }, body: JSON.stringify({ email: 'absent@fixture.invalid', password }) }); assert.equal(blocked.status, 429);
      assert.equal((await call('/auth/login', 'POST', { email: users.other.email, password })).status, 201);
    });
    await check('device registration, assignments, private attachments, updates and QR privacy', async () => {
      const fields = {
        kind: 'Phone', model: 'Fixture', serial: 'TEST-MOBILE', location: 'Office', brand: 'PrivateBrand',
        colour: 'Blue', condition: 'New', processor: 'CPU', ram: '8 GB', storage: '64 GB', os: 'Android', osVersion: '15',
        hostname: 'internal', macAddress: '02:00:00:00:00:01', ipAddress: '192.0.2.42', imei: '123456789012345',
        purchaseDate: '2026-01-01', priceFcfa: '250000', supplier: 'PrivateSupplier', warrantyExpiry: '2027-01-01',
        department: 'Engineering', holderId: users.engineer.id, assignedOn: '2026-01-02', returnDue: '2026-10-01',
        antivirus: 'Yes', encryption: 'Enabled', firewall: 'Enabled', inspectedOn: '2026-01-02',
        nextInspection: '2026-02-02', observations: 'PrivateNotes', ports: '', printTechnology: '',
      };
      const pdf = Buffer.from('%PDF-1.7\nfixture document');
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jApUAAAAASUVORK5CYII=', 'base64');
      const send = (data, path = '', photo = png) => {
        const body = new FormData();
        for (const [key,value] of Object.entries(data)) body.set(key,value);
        if (!path) {
          body.set('photo', new Blob([photo]), 'photo.png');
          for (const key of ['receipt','handover']) body.set(key, new Blob([pdf]), key + '.pdf');
        }
        return fetch(base + '/api/v1/devices' + path, { method: path ? 'PATCH' : 'POST', body, headers: { Authorization: 'Bearer ' + tokens.cto } });
      };
      process.env.FILE_SCANNER_MODE = 'disabled';
      try {
        assert.equal((await send({ ...fields, priceFcfa: '-1' })).status, 400);
        assert.equal((await send({ ...fields, returnDue: '2025-01-01' })).status, 400);
        assert.equal((await send(fields, '', Buffer.from('invalid'))).status, 400);
        assert.equal(await prisma.companyDevice.count({ where: { serial: fields.serial } }), 0);
        const response = await send(fields);
        const saved = await response.json();
        assert.equal(response.status, 201, JSON.stringify(saved));
        assert.equal(saved.status, 'Assigned');
        assert.equal(saved.attachments.length, 3);
        for (const [name, value] of Object.entries(fields)) {
          assert.equal(String(saved[name] ?? '').split('T00:00:00.000Z')[0], value, name);
        }
        for (const file of saved.attachments) {
          const url = base + '/api/v1/files/private/' + file.id;
          for (const role of ['ceo','cto','manager','engineer']) {
            const read = await fetch(url, { headers: { Authorization: 'Bearer ' + tokens[role] } });
            if (['cto','ceo'].includes(role)) assert.deepEqual(Buffer.from(await read.arrayBuffer()), file.scope === 'device:photo' ? png : pdf);
            else assert.equal(read.status, 404);
          }
        }
        const html = await (await fetch(base + '/api/v1/public/devices/' + saved.id)).text();
        assert.match(html, /Phone/);
        assert.doesNotMatch(html, /Private|192\.0|123456789012345|TEST-MOBILE|handover|250000/);
        const edit = await send({ ...fields, revision: '1', status: 'Available', holderId: '', colour: 'Black', note: 'Return' }, '/' + saved.id);
        const updated = await edit.json();
        assert.equal(edit.status, 200, JSON.stringify(updated));
        assert.equal(updated.colour, 'Black');
        assert.equal(updated.assignedOn, null);
        assert.equal(updated.returnDue, null);
        assert.equal(updated.number, saved.number);
        assert.equal(updated.attachments.length, 3);
        const view = await call('/devices/' + saved.id, 'GET', undefined, tokens.ceo);
        assert.equal(view.data.observations, 'PrivateNotes');
      } finally { process.env.FILE_SCANNER_MODE = 'required'; }
    });
    await check('facilities assets retain type-specific answers and unique tags without invented serials', async () => {
      const catalog = (await call('/devices', 'GET', undefined, tokens.cto)).data.equipmentTypes;
      const tags = new Set();
      const register = (kind, fields, serial = '') => call('/devices', 'POST', {
        kind, serial, location: 'Room 1', model: 'Equipment', specifications: JSON.stringify(fields),
      }, tokens.cto);
      for (const [kind, fields] of [
        ['Table', { length: '160', stable: 'Yes' }], ['Voltage stabilizer', { rating: '1000', overload: 'No' }],
        ['Fridge', { litres: '250', cooling: 'Yes' }], ['Generator', { fuel: 'Diesel', hours: '12.5' }],
        ['Fire extinguisher', { agent: 'Foam', expiry: '2028-05-15' }],
        ['AC', { capacity: '12000', filter: '2026-12-01' }], ['Fan', { speeds: '3', guard: 'Yes' }],
      ]) {
        const saved = await register(kind, fields);
        assert.equal(saved.status, 201, JSON.stringify(saved.data));
        assert.equal(saved.data.serial, null);
        tags.add(saved.data.number);
        const path = '/devices/' + saved.data.id;
        const view = (await call(path, 'GET', undefined, tokens.ceo)).data;
        assert.deepEqual(view.specifications, fields);
        assert.ok(catalog.some(c => c.name === view.kind));
        const publicPage = await (await fetch(base + '/api/v1/public' + path)).text();
        assert.ok(publicPage.includes(view.kind));
        assert.doesNotMatch(publicPage, /Room 1|Diesel|2028-05-15|12000/);
        if (kind === 'Table') {
          const patch = { revision: 1, location: 'Room 2', status: 'Available', note: 'Moved' };
          assert.deepEqual((await call(path, 'PATCH', patch, tokens.cto)).data.specifications, fields);
          const changed = await call(path, 'PATCH', { ...patch, revision: 2, kind: 'Fan', specifications: '{"speeds":"4"}' }, tokens.cto);
          assert.deepEqual(changed.data.specifications, { speeds: '4' });
        }
      }
      assert.equal(tags.size, 7);
      assert.equal((await register('Laptop', {})).status, 400);
      assert.equal((await register('Fan', { fuel: 'Diesel' })).status, 400);
      assert.equal((await register('Generator', { hours: '-5' })).status, 400);
      assert.equal((await register('Fire extinguisher', { expiry: '2026-02-30' })).status, 400);
    });
    console.log('Full HTTP integration: ' + passed + ' passed');
  } finally {
    if (app) await app.close(); await prisma.$disconnect(); await admin.end(); process.chdir(cwd);
    if (!path.resolve(isolated).startsWith(path.join(root, '.test-runtime') + path.sep)) throw Error('Unsafe fixture cleanup'); fs.rmSync(isolated, { recursive: true, force: true }); await fixture.close();
  }
}
main().catch(error => { console.error(error.message?.replace(/postgres(?:ql)?:\/\/\S+/g, '[REDACTED]')); process.exitCode = 1; });
