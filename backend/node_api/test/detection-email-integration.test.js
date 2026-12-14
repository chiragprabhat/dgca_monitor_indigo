import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import axios from 'axios';
import nodemailer from 'nodemailer';
import { fixture, fixtureUrl } from '../test-support/recipient-fixture.js';

const first = 'one@example.invalid';
const second = 'two@example.invalid';
const recipientList = [first, second];

test('forward email policy processes verified announcements during a partial Regulation slot and retries only the transient recipient',
  { skip: !fixtureUrl }, async t => {
    const db = await fixture(t);
    process.env.NEON_EMAIL_DETECTION_POLICY_AT = new Date(Date.now() - 30_000).toISOString();
    t.after(() => { delete process.env.NEON_EMAIL_DETECTION_POLICY_AT; });
    await db.query("INSERT INTO config(key,value) VALUES ('recipients',$1),('emailEnabled','true')", [JSON.stringify(recipientList)]);
    const old = randomUUID();
    await db.query("INSERT INTO updates(id,title,section,publication_date,detected_at,origin) VALUES ($1,'Old pending fixture','announcements','2026-12-10',$2,'monitor')",
      [old, new Date(Date.now() - 45_000).toISOString()]);
    t.mock.method(axios, 'post', async (_url, body) => ({ data: body.includes('classification=regulations') ? '<html>Unavailable</html>' :
      '<div class="sub-section"><p class="sub-heading">New verified fixture</p><p class="sub-content">10/12/2020</p></div>' }));
    t.mock.method(axios, 'request', async ({ method }) => ({ data: method === 'post' ? { contents: ['Fallback only'], startDate: ['10/12/2020'] } : '<html></html>' }));
    const sent = [];
    let acceptAll = false;
    t.mock.method(nodemailer, 'createTransport', () => ({
      async sendMail(message) {
        sent.push(message.envelope.to);
        assert.deepEqual(message.attachments, []);
        if (acceptAll) return { accepted: message.envelope.to, rejected: [] };
        return message.envelope.to.length === 2
          ? { accepted: [first], rejected: [second], rejectedErrors: [{ recipient: second, responseCode: 450 }] }
          : { accepted: [second], rejected: [] };
      }
    }));
    const { checkForUpdates } = await import('../src/services/monitor-service.js');
    const run = slot => checkForUpdates({ scheduledSlot: `2026-12-14T${slot}:00.000Z` });
    const partial = await run('18:00');
    assert.equal(partial.success, false);
    assert.equal(partial.sectionResults.regulation, 'partial');
    assert.deepEqual(sent, [recipientList, recipientList, recipientList]);
    const { rows: [row] } = await db.query("SELECT id,email_status FROM updates WHERE title='New verified fixture' AND section='announcements'");
    assert.equal((await db.prepare('SELECT email_status FROM updates WHERE id=$1').get(old)).email_status, null);
    assert.equal((await db.prepare("SELECT count(*) AS n FROM updates WHERE title='Fallback only'").get()).n, 0);
    assert.equal((await run('18:00')).reason, 'Slot already claimed');
    const key = 'neon_email_delivery_v1:' + row.id;
    const ledger = JSON.parse((await db.prepare('SELECT value FROM config WHERE key=$1').get(key)).value);
    assert.equal(ledger.recipients[first].state, 'accepted');
    assert.equal(ledger.recipients[second].retryable, true);
    ledger.recipients[second].at -= 6 * 60_000;
    await db.query('UPDATE config SET value=$1 WHERE key=$2', [JSON.stringify(ledger), key]);
    await run('18:30');
    assert.deepEqual(sent.at(-1), [second]);
    assert.equal((await db.prepare('SELECT email_status FROM updates WHERE id=$1').get(row.id)).email_status, 'sent');
    await run('19:00');
    assert.equal(sent.length, 4);

    acceptAll = true;
    const { sendNotification } = await import('../src/services/notification-service.js');
    const { rows: [saved] } = await db.query(`INSERT INTO updates(id,title,section,publication_date,detected_at,origin)
      VALUES ($1,'Interrupted preparation fixture','announcements','2020-12-10',$2,'monitor') RETURNING *`,
    [randomUUID(), new Date().toISOString()]);
    const analysis = { summary: 'Fixture summary', priority: 'low' };
    const pdf = { buffer: Buffer.alloc(16 * 1024 * 1024), filename: 'large-fixture.pdf' };
    await assert.rejects(sendNotification(saved, { analysis, pdf, automatic: true,
      assertHeld() { throw new Error('Interrupted before claim'); } }), /Interrupted before claim/);
    assert.equal(await db.prepare('SELECT 1 FROM config WHERE key=$1').get('neon_email_delivery_v1:' + saved.id), undefined);
    assert.equal((await sendNotification(saved, { analysis, pdf, automatic: true })).success, true);
    assert.deepEqual(sent.at(-1), recipientList);
    assert.equal((await sendNotification(saved, { analysis, pdf, automatic: true })).alreadyAttempted, true);
  });
