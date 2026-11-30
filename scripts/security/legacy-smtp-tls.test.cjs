'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const fixedPortScripts = [
  'resend-welcome-chinji.js', 'send-welcome-chelsea.js', 'test-send-real-welcome.js',
  'test-welcome-email.js', 'update-and-resend-chinji.js',
];
const configurableScripts = ['send-confirmation-enakoweb88.js', 'test-email.js'];

for (const [script, port] of [
  ...fixedPortScripts.map(name => [name, 587]),
  ...configurableScripts.flatMap(name => [465, 587].map(port => [name, port])),
]) {
  test(script + ' protects SMTP on port ' + port, () => {
    const source = fs.readFileSync(path.resolve(__dirname, '..', script), 'utf8');
    const transportCall = source.match(/nodemailer\.createTransport\(\{[\s\S]*?\}\);/)?.[0];
    assert.ok(transportCall !== undefined, 'Missing SMTP transport configuration');
    const user = 'fixture@fixture.invalid';
    const pass = 'synthetic-smtp-only';
    let transportCreated = false;

    // Evaluate only the options expression against a mock. Script bodies can send
    // email or perform maintenance and must never run in this test.
    vm.runInNewContext(transportCall, {
      host: 'smtp.fixture.invalid', port, user, pass,
      nodemailer: {
        createTransport(options) {
          transportCreated = true;
          assert.equal(options.port, port);
          assert.equal(options.secure, port === 465);
          assert.equal(options.requireTLS, port !== 465);
          assert.equal(options.tls?.rejectUnauthorized, true);
          assert.equal(options.tls?.minVersion, 'TLSv1.2');
          assert.equal(options.tls?.checkServerIdentity === undefined, true);
          assert.equal(options.ignoreTLS !== true, true);
          assert.equal(options.auth?.user === user && options.auth?.pass === pass, true);
        },
      },
    }, { timeout: 1000 });
    assert.equal(transportCreated, true);
  });
}
