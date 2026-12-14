import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import axios from 'axios';
import nodemailer from 'nodemailer';
import { fixture, fixtureUrl } from '../test-support/recipient-fixture.js';
import { emptyRecoveryBody, recoveryAuthorized } from '../src/scripts/neon-worker.js';
import { decemberRecovery, eligibleDecemberRecovery, eligiblePublication } from '../src/services/recipient-delivery-service.js';

const activation = '2026-11-28T17:15:20.558Z';
const policy = '2026-12-14T16:50:57.294Z';

test('recovery HTTP permission is bounded and accepts only zero body bytes', async () => {
  const token = 'a'.repeat(64);
  const now = Date.parse('2026-12-14T22:00:00Z');
  const env = {
    NEON_DECEMBER_RECOVERY_SHA256: createHash('sha256').update(token).digest('hex'),
    NEON_DECEMBER_RECOVERY_EXPIRES_AT: '2026-12-14T22:30:00.000Z',
  };
  const request = (method, value, body) => new Request('https://example.invalid/recover-december-10',
    { method, headers: { authorization: 'Bearer ' + value }, body });
  assert.equal(recoveryAuthorized(request('POST', token), env, now), true);
  assert.equal(recoveryAuthorized(request('POST', token), env, now + 1_800_000), false);
  assert.equal(recoveryAuthorized(request('POST', token), env, now - 1_900_000), false);
  assert.equal(recoveryAuthorized(request('POST', token), {}, now), false);
  assert.equal(recoveryAuthorized(request('POST', 'b'.repeat(64)), env, now), false);
  assert.equal(recoveryAuthorized(request('GET', token), env, now), false);
  assert.equal(await emptyRecoveryBody(request('POST', token)), true);
  assert.equal(await emptyRecoveryBody(request('POST', token, '{}')), false);
  const streamedEmpty = new Request('https://example.invalid/recover-december-10', {
    method: 'POST', duplex: 'half', headers: { authorization: 'Bearer ' + token },
    body: new ReadableStream({ start(controller) { controller.close(); } }),
  });
  assert.ok(streamedEmpty.body);
  assert.equal(await emptyRecoveryBody(streamedEmpty), true);
  assert.equal(recoveryAuthorized(streamedEmpty, env, now), true);
});

test('one historical alert consumes its durable authorization before submission', { skip: !fixtureUrl }, async t => {
  const db = await fixture(t);
  process.env.NEON_EMAIL_ACTIVATED_AT = activation;
  process.env.NEON_EMAIL_DETECTION_POLICY_AT = policy;
  t.after(() => { delete process.env.NEON_EMAIL_DETECTION_POLICY_AT; });
  const { recipients, id, title, date, detected, pdf } = decemberRecovery;
  const { rows: [update] } = await db.query(`INSERT INTO updates
    (id,title,section,publication_date,detected_at,origin,summary,pdf_text)
    VALUES ($1,$2,'announcements',$3,$4,'monitor','Scanned document metadata fixture','') RETURNING *`, [id, title, date, detected]);
  const old = { ...update, id: randomUUID() };
  assert.equal(eligibleDecemberRecovery(old, Date.parse(activation)), false);
  assert.equal(eligiblePublication(update, Date.parse(activation)), false);
  assert.equal(eligiblePublication(old, Date.parse(activation)), false);
  assert.equal(eligiblePublication({ ...old, detected_at: new Date().toISOString() }, Date.parse(activation)), true);
  const { recoverDecemberAlert, sendNotification } = await import('../src/services/notification-service.js');
  const journalKey = 'neon_email_delivery_v1:' + id;
  let mode = 'partial';
  const sent = [];
  t.mock.method(axios, 'get', async url => {
    assert.equal(url, pdf);
    return { headers: { 'content-type': 'application/pdf' }, data: Buffer.from('%PDF- fixture') };
  });
  t.mock.method(nodemailer, 'createTransport', () => ({
    async sendMail(message) {
      sent.push(message);
      const [journal] = (await db.query('SELECT value FROM config WHERE key=$1', [journalKey])).rows;
      assert.ok(JSON.parse(journal.value).recovery.consumedAt);
      assert.deepEqual(Object.values(JSON.parse(journal.value).recipients).map(recipient => recipient.state), ['ambiguous', 'ambiguous']);
      if (mode === 'uncertain') throw Object.assign(Error('DATA disconnected'), { code: 'ECONNRESET', command: 'DATA' });
      if (mode === 'success') return { accepted: recipients, messageId: message.messageId };
      return { accepted: [recipients[0]], rejected: [recipients[1]],
        rejectedErrors: [{ recipient: recipients[1], responseCode: 450 }], messageId: message.messageId };
    },
  }));
  const recover = () => recoverDecemberAlert({ assertHeld() {} });
  await db.query("INSERT INTO config(key,value) VALUES ('recipients',$1),('emailEnabled','true')",
    [JSON.stringify([...recipients, 'unauthorized@example.invalid'])]);
  assert.equal((await recover()).skipped, true);
  await db.query("UPDATE config SET value=$1 WHERE key='recipients'", [JSON.stringify(recipients)]);
  await db.query("INSERT INTO notifications(update_id,recipient_email,status) VALUES ($1,$2,'sent')", [id, recipients[0]]);
  assert.equal((await recover()).alreadyAttempted, true);
  assert.equal(sent.length, 0);
  await db.query('DELETE FROM notifications WHERE update_id=$1', [id]); // fixture only
  for (mode of ['partial', 'uncertain', 'success']) {
    const result = await recover();
    const states = mode === 'partial' ? ['accepted', 'rejected'] : mode === 'uncertain'
      ? ['ambiguous', 'ambiguous'] : ['accepted', 'accepted'];
    const message = sent.at(-1);
    assert.deepEqual(message.envelope, { from: 'dgcamonitor@gmail.com', to: recipients });
    assert.equal(message.subject, `Delayed DGCA Alert: ${title}`);
    assert.match(message.text, /Delayed regulatory notification/);
    assert.match(message.text, /December 10, 2026|10 Dec 2026|Dec 10, 2026|2026-12-10/i);
    assert.ok(message.text.includes(pdf) && message.text.includes(update.summary));
    assert.match(message.text, /metadata only/);
    assert.equal(message.attachments.length, 1);
    assert.equal(result.messageId, message.messageId);
    const ledger = JSON.parse((await db.query('SELECT value FROM config WHERE key=$1', [journalKey])).rows[0].value);
    assert.deepEqual(recipients.map(address => ledger.recipients[address].state), states);
    for (const entry of Object.values(ledger.recipients)) {
      assert.equal(entry.attempts, 1);
      assert.equal(entry.retryable, false);
      assert.equal(entry.messageId, message.messageId);
      assert.equal(entry.submittedAt, result.submittedAt);
    }
    const history = (await db.query('SELECT status FROM notifications WHERE update_id=$1 ORDER BY id', [id])).rows;
    assert.deepEqual(history.map(row => row.status), states.map(state => state === 'accepted' ? 'sent' : state));
    const before = sent.length;
    assert.equal((await recover()).alreadyAttempted, true);
    assert.equal((await sendNotification(update, { retry: true })).skipped, true);
    assert.equal(sent.length, before);
    // Reset only this scratch fixture to exercise another simulated SMTP outcome.
    await db.query('DELETE FROM notifications WHERE update_id=$1', [id]);
    await db.query('DELETE FROM config WHERE key=$1', [journalKey]);
    await db.query('UPDATE updates SET email_status=NULL,email_delivery_started_at=NULL,is_notified=0,notified_at=NULL WHERE id=$1', [id]);
  }
});
