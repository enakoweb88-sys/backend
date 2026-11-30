'use strict';

const { spawnSync } = require('node:child_process');

function migrationEnvironment(env, configure) {
  const { url } = configure(env, 'migration');
  // Prisma's schema declares both variables. Pass only the validated release credential.
  return { ...env, NODE_ENV: 'production', DATABASE_URL: url, DIRECT_URL: url };
}

if (require.main === module) {
  try {
    const { productionDatabaseConnection } = require('../../dist/common/database-connection');
    const env = migrationEnvironment(process.env, productionDatabaseConnection);
    const result = spawnSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env,
      stdio: 'ignore',
    });
    if (result.status !== 0) throw new Error();
    console.log('Prisma migration deploy completed.');
  } catch {
    console.error('Prisma migration deploy failed. Check the release database configuration and migration status.');
    process.exitCode = 1;
  }
}

module.exports = { migrationEnvironment };
