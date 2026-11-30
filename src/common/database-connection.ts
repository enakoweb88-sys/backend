import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const certificatePath = resolve(__dirname, '../../config/supabase-ca.crt');
const certificateFingerprint = '80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA';
export const runtimeDatabaseRole = 'enako_runtime';

const tlsParameters = new Set(['sslmode', 'sslaccept', 'sslcert', 'sslrootcert']);
const tuningParameters = new Set([
  'schema', 'pgbouncer', 'application_name', 'connection_limit', 'connect_timeout',
  'pool_timeout', 'socket_timeout', 'statement_cache_size',
]);

function parseDatabaseUrl(raw: string) {
  try {
    if (/[\s\\#]/.test(raw) || /%(?![a-f0-9]{2})/i.test(raw)) throw new Error();
    const url = new URL(raw);
    if (!['postgresql:', 'postgres:'].includes(url.protocol) || !url.hostname) throw new Error();
    if (decodeURIComponent(url.username).includes('\0') || decodeURIComponent(url.password).includes('\0')) throw new Error();
    return url;
  } catch {
    throw new Error('Invalid database connection configuration');
  }
}

function configureTls(url: URL) {
  let ca: Buffer;
  try {
    ca = readFileSync(certificatePath);
    const certificate = new X509Certificate(ca);
    const now = Date.now();
    if ((ca.toString().match(/-----BEGIN CERTIFICATE-----/g) ?? []).length !== 1
      || certificate.fingerprint256 !== certificateFingerprint || !certificate.ca
      || now < Date.parse(certificate.validFrom) || now > Date.parse(certificate.validTo)) throw new Error();
  } catch {
    throw new Error('Supabase database trust certificate is unavailable or invalid');
  }
  for (const key of [...url.searchParams.keys()]) {
    if (tlsParameters.has(key.toLowerCase())) url.searchParams.delete(key);
  }
  url.searchParams.set('sslmode', 'require');
  url.searchParams.set('sslaccept', 'strict');
  url.searchParams.set('sslcert', certificatePath);
  return ca;
}

export function productionDatabaseConnection(env: NodeJS.ProcessEnv, purpose: 'runtime' | 'migration') {
  const runtime = purpose === 'runtime';
  const raw = runtime ? env.DATABASE_URL : env.DIRECT_URL;
  if (!raw) throw new Error(runtime ? 'Production requires DATABASE_URL' : 'Migration requires DIRECT_URL');
  if (runtime ? env.DIRECT_URL : env.DATABASE_URL) {
    throw new Error('Runtime and migration database credentials must be provisioned separately');
  }

  const url = parseDatabaseUrl(raw);
  const project = env.SUPABASE_DB_PROJECT_REF;
  const expectedEndpoint = runtime ? env.DATABASE_RUNTIME_ENDPOINT : env.DATABASE_MIGRATION_ENDPOINT;
  const role = runtime ? runtimeDatabaseRole : env.DATABASE_MIGRATION_ROLE;
  const host = url.hostname;
  const port = Number(url.port || '5432');
  const pooler = /^[a-z0-9-]+\.pooler\.supabase\.com$/.test(host);
  const expectedUser = pooler ? `${role}.${project}` : role;
  if (!project || !/^[a-z0-9]{20}$/.test(project) || expectedEndpoint !== `${host}:${port}`
    || (!pooler && host !== `db.${project}.supabase.co`)
    || (port !== 5432 && !(runtime && pooler && port === 6543))
    || !role || !/^[a-z_][a-z0-9_]*$/.test(role) || (!runtime && role === runtimeDatabaseRole)
    || url.username !== expectedUser || !url.password || !/^\/[a-zA-Z_][a-zA-Z0-9_]*$/.test(url.pathname)) {
    throw new Error('Database endpoint, project, or role is not approved');
  }

  const seen = new Set<string>();
  for (const [key] of url.searchParams) {
    if (tlsParameters.has(key.toLowerCase())) continue;
    if (!tuningParameters.has(key) || seen.has(key)) throw new Error('Unsupported database connection parameter');
    seen.add(key);
  }
  if (!runtime && url.searchParams.has('pgbouncer') && url.searchParams.get('pgbouncer') !== 'false') {
    throw new Error('Migrations require a direct or session database connection');
  }
  const schema = url.searchParams.get('schema') ?? 'public';
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(schema)) throw new Error('Invalid application database schema');
  const ca = configureTls(url);
  return { url: url.toString(), ca, host, port, schema, pooler };
}

export function secureDatabaseUrl(raw: string | undefined): string | undefined {
  if (process.env.NODE_ENV === 'production') {
    return productionDatabaseConnection({ ...process.env, DATABASE_URL: raw }, 'runtime').url;
  }
  if (!raw) return undefined;
  const url = parseDatabaseUrl(raw);
  if (url.hostname.endsWith('.supabase.co') || url.hostname.endsWith('.supabase.com')) configureTls(url);
  return url.toString();
}
