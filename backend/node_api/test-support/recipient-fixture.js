import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { checkServerIdentity } from 'node:tls';
import pg from 'pg';

export const fixtureUrl = process.env.DGCA_RECIPIENT_TEST_DATABASE_URL;
const fixtureHost = 'ep-morning-hall-be8rl9fd.c-9.us-east-2.aws.neon.tech';

export async function fixture(t) {
  const url = new URL(fixtureUrl);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  assert.ok(local || (url.hostname === fixtureHost && url.pathname === '/neondb' &&
    url.username === 'neondb_owner' && !url.port), 'Use loopback or the confirmed deployment-test endpoint');
  for (const key of [...url.searchParams.keys()]) assert.ok(['sslmode', 'channel_binding'].includes(key));
  if (!local) url.search = '';
  const admin = new pg.Client({ connectionString: url.href, ...(local ? {} : { ssl: { rejectUnauthorized: true } }) });
  await admin.connect();
  let cleanFixture;
  t.after(async () => {
    try { await cleanFixture?.(); }
    finally { await admin.end(); }
  });
  if (!local) {
    const socket = admin.connection.stream;
    assert.ok(socket.encrypted && socket.authorized && !checkServerIdentity(fixtureHost, socket.getPeerCertificate()));
    const { rows: [identity] } = await admin.query(`SELECT current_setting('neon.project_id') AS project,
      current_setting('neon.branch_id') AS branch, current_setting('neon.endpoint_id') AS endpoint`);
    assert.deepEqual(identity, { project: 'tiny-sea-21255890', branch: 'br-plain-pine-belvpen0', endpoint: 'ep-morning-hall-be8rl9fd' });
  }

  const schema = 'recipient_test_' + randomUUID().replaceAll('-', '');
  await admin.query('CREATE SCHEMA ' + schema);
  cleanFixture = () => admin.query('DROP SCHEMA ' + schema + ' CASCADE');
  url.searchParams.set('options', '-c search_path=' + schema);
  delete process.env.VERCEL;
  Object.assign(process.env, {
    DATABASE_URL: url.href, DGCA_NEON_RUNTIME: '1', EMAIL_NOTIFICATIONS_ENABLED: 'true', USE_WINDOWS_CERTS: 'false',
    NEON_EMAIL_ACTIVATED_AT: new Date(Date.now() - 60_000).toISOString(),
    NEON_GMAIL_APP_PASSWORD: 'a'.repeat(16), SUMMARY_PROVIDER: 'basic', SCRAPER_RETRY_ATTEMPTS: '1'
  });
  const { closeDatabase, getDatabase, initializeDatabase } = await import('../src/config/database.js');
  cleanFixture = async () => {
    try { await closeDatabase(); }
    finally { await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); }
  };
  await initializeDatabase();
  const db = getDatabase();
  await db.query(await readFile(new URL('../src/config/deployment.sql', import.meta.url), 'utf8'));
  return db;
}
