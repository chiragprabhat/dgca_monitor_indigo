import { getDatabase, transaction } from '../config/database.js';
import { todayIST } from './priority-service.js';

const prefix = 'neon_email_delivery_v1:';
const retryDelay = 5 * 60_000;

export const decemberRecovery = Object.freeze({
  id: '6a182880-af49-4c3f-b837-3a7563d7483a',
  title: 'Preparedness for IT System Outages Affecting Airline Passenger Service Systems (PSS) and Departure Control Systems (DCS)',
  date: '2026-12-10',
  detected: '2026-12-11T12:37:18.787Z',
  recipients: Object.freeze(['chirag131004@gmail.com', 'chiragprabhat50@gmail.com']),
  pdf: 'https://www.dgca.gov.in/digigov-portal/Upload?flag=iframeAttachView&attachId=Fm8EiFjuVv53%2BCqHqNg8uA%3D%3D&baseLocale=en',
});

export function recoveryRecipients(addresses) {
  return Array.isArray(addresses) && addresses.length === decemberRecovery.recipients.length &&
    decemberRecovery.recipients.every(address => addresses.includes(address));
}

export function eligibleDecemberRecovery(update, cutoff, now = Date.now()) {
  const policy = detectionPolicyTime(cutoff, now);
  const detected = Date.parse(decemberRecovery.detected);
  return process.env.DGCA_NEON_RUNTIME === '1' && policy !== null && cutoff <= detected && detected < policy &&
    update?.id === decemberRecovery.id && update.title === decemberRecovery.title &&
    update.publication_date === decemberRecovery.date && update.detected_at === decemberRecovery.detected &&
    update.section === 'announcements' && update.origin === 'monitor';
}

function canonicalInstant(value, now) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value ?? '')) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) && time <= now && new Date(time).toISOString() === value ? time : null;
}

export function activationTime(env = process.env, now = Date.now()) {
  if (env.EMAIL_NOTIFICATIONS_ENABLED !== 'true') return null;
  return canonicalInstant(env.NEON_EMAIL_ACTIVATED_AT, now);
}

export function detectionPolicyTime(cutoff, now = Date.now(), env = process.env) {
  const start = canonicalInstant(env.NEON_EMAIL_DETECTION_POLICY_AT, now);
  return cutoff !== null && start !== null && start >= cutoff ? start : null;
}

export function eligiblePublication(update, cutoff, now = Date.now(), env = process.env) {
  if (cutoff === null || (update.origin ?? 'monitor') !== 'monitor') return false;
  const raw = update.detected_at;
  const detected = typeof raw === 'string' && /^\d{4}-\d{2}-\d{2} \d\d:\d\d:\d\d$/.test(raw)
    ? Date.parse(raw.replace(' ', 'T') + 'Z')
    : typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}T.*Z$/.test(raw) ? Date.parse(raw) : NaN;
  if (!Number.isFinite(detected) || detected < cutoff || detected > now) return false;
  if (env.NEON_EMAIL_DETECTION_POLICY_AT !== undefined) {
    const policy = detectionPolicyTime(cutoff, now, env);
    return policy !== null && update.origin === 'monitor' && detected >= policy;
  }
  return update.publication_date === todayIST(detected) && update.publication_date === todayIST(now);
}

export async function getTransientRetryUpdates(cutoff, now = Date.now()) {
  const policy = detectionPolicyTime(cutoff, now);
  if (policy === null) return [];
  const since = new Date(policy).toISOString();
  const { rows } = await getDatabase().query(`
    SELECT u.* FROM updates u JOIN config c ON c.key=$1||u.id
    WHERE u.origin='monitor' AND replace(u.detected_at, ' ', 'T') >= left($2, 19)
      AND u.email_status IN ('failed','partial') AND COALESCE(u.is_notified,0)=0
      AND EXISTS (SELECT 1 FROM jsonb_each(CASE WHEN starts_with(c.key,$1) THEN c.value::jsonb->'recipients' END) recipient
        WHERE recipient.value @> '{"state":"rejected","retryable":true,"attempts":1}'::jsonb
          AND jsonb_typeof(recipient.value->'at') = 'number' AND recipient.value->'at' <= to_jsonb($3::bigint))
    ORDER BY u.detected_at LIMIT 12
  `, [prefix, since, now - retryDelay]);
  return rows.filter(row => eligiblePublication(row, cutoff, now));
}

export async function savedEmailEnabled(db = getDatabase()) {
  const { rows: [row] } = await db.query("SELECT value FROM config WHERE key = 'emailEnabled'");
  return row?.value === 'true';
}

export function classifyDelivery(recipients, info, error) {
  const includes = (list, address) => Array.isArray(list) &&
    list.some(value => typeof value === 'string' && value.toLowerCase() === address);
  const outcomes = {};
  for (const address of recipients) {
    if (!error && includes(info?.accepted, address) &&
        !includes(info?.rejected, address) && !includes(info?.pending, address)) {
      outcomes[address] = { state: 'accepted' };
    } else if (!error && includes(info?.pending, address)) {
      outcomes[address] = { state: 'pending' };
    } else if (includes((info ?? error)?.rejected, address)) {
      const detail = (info ?? error).rejectedErrors?.find(item => item.recipient?.toLowerCase() === address);
      outcomes[address] = { state: 'rejected', retryable: detail?.responseCode >= 400 && detail.responseCode < 500 };
    } else if (error?.code === 'ETIMEDOUT' && ['CONNECT_TIMEOUT', 'GREETING_TIMEOUT'].includes(error.timeoutType)) {
      outcomes[address] = { state: 'rejected', retryable: true };
    } else if (error?.syscall === 'connect' && (error.code === 'ECONNREFUSED' || error.errno === 'ECONNREFUSED')) {
      outcomes[address] = { state: 'rejected', retryable: true };
    } else if (error?.code === 'EAUTH' || ['EHLO', 'HELO', 'STARTTLS', 'AUTH', 'MAIL FROM'].includes(error?.command)) {
      outcomes[address] = { state: 'rejected', retryable: error.code !== 'EAUTH' &&
        error.responseCode >= 400 && error.responseCode < 500 };
    } else {
      // A disconnect during DATA can follow acceptance. An accepted RCPT in a thrown
      // transaction is also insufficient evidence that the message was accepted.
      outcomes[address] = { state: 'ambiguous' };
    }
  }
  return outcomes;
}

export async function claimRecipients(id, recipients, cutoff, retry = false, now = Date.now(), recovery = false) {
  return transaction(async db => {
    const { rows: [update] } = await db.query('SELECT * FROM updates WHERE id=$1 FOR UPDATE', [id]);
    const eligible = recovery ? eligibleDecemberRecovery(update, cutoff, now) : update && eligiblePublication(update, cutoff, now);
    if (!eligible || !await savedEmailEnabled(db)) return null;
    const key = prefix + id;
    const { rows: [record] } = await db.query('SELECT value FROM config WHERE key=$1 FOR UPDATE', [key]);
    let ledger;
    let addresses;
    if (recovery) {
      const { rows: [saved] } = await db.query("SELECT value FROM config WHERE key='recipients' FOR SHARE");
      if (retry || record || !recoveryRecipients(recipients) ||
          !saved || !recoveryRecipients(JSON.parse(saved.value)) ||
          (await db.query('SELECT 1 FROM notifications WHERE update_id=$1 LIMIT 1', [id])).rowCount) return null;
    }
    if (record) {
      if (!retry || update.is_notified) return null;
      ledger = JSON.parse(record.value);
      if (ledger.recovery) return null;
      addresses = Object.keys(ledger.recipients).filter(address => {
        const entry = ledger.recipients[address];
        return recipients.includes(address) && entry.state === 'rejected' && entry.retryable === true &&
          entry.attempts === 1 && now - entry.at >= retryDelay;
      });
    } else {
      if (retry || update.email_delivery_started_at || update.email_status || update.is_notified ||
          (await db.query("SELECT 1 FROM notifications WHERE update_id=$1 AND status='sent' LIMIT 1", [id])).rowCount) return null;
      addresses = recipients;
      ledger = { version: 1, recipients: Object.fromEntries(recipients.map(address => [address, { attempts: 0 }])) };
      if (recovery) ledger.recovery = { consumedAt: new Date(now).toISOString(), messageId: `<dgca-delayed-${id}@gmail.com>` };
      await db.query('UPDATE updates SET email_delivery_started_at=dgca_utc_now() WHERE id=$1', [id]);
    }
    if (!addresses.length) return null;
    for (const address of addresses) {
      ledger.recipients[address] = { state: 'ambiguous', attempts: ledger.recipients[address].attempts + 1, at: now };
    }
    const claim = JSON.stringify(ledger);
    await db.query(`INSERT INTO config (key,value) VALUES ($1,$2)
      ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=dgca_utc_now()`, [key, claim]);
    return { key, claim, ledger, addresses };
  });
}

export async function recordDelivery(id, attempt, outcomes, smtpCode, submission) {
  return transaction(async db => {
    // Take locks in the same order as claimRecipients.
    await db.query('SELECT 1 FROM updates WHERE id=$1 FOR UPDATE', [id]);
    for (const address of attempt.addresses) {
      const outcome = outcomes[address];
      Object.assign(attempt.ledger.recipients[address], outcome,
        attempt.ledger.recovery ? { retryable: false, ...submission } : {});
    }
    const changed = await db.query('UPDATE config SET value=$1,updated_at=dgca_utc_now() WHERE key=$2 AND value=$3',
      [JSON.stringify(attempt.ledger), attempt.key, attempt.claim]);
    if (changed.rowCount !== 1) throw new Error('Delivery claim changed before outcome was recorded');
    const entries = Object.entries(attempt.ledger.recipients);
    const accepted = entries.filter(([, entry]) => entry.state === 'accepted').length;
    const success = accepted === entries.length;
    const status = success ? 'sent' : accepted ? 'partial' : 'failed';
    const states = attempt.addresses.map(address => outcomes[address].state);
    const details = ['accepted', 'rejected', 'pending', 'ambiguous']
      .map(state => `${state}: ${states.filter(value => value === state).length}`).join(', ');
    if (attempt.ledger.recovery) {
      for (const address of attempt.addresses) {
        const state = outcomes[address].state;
        // Keep the existing website convention that a successful history row has status "sent".
        const historyStatus = state === 'accepted' ? 'sent' : state;
        await db.query('INSERT INTO notifications (update_id,recipient_email,status,error_message) VALUES ($1,$2,$3,$4)',
          [id, address, historyStatus, state === 'accepted' ? null : [smtpCode, state].filter(Boolean).join(' · ')]);
      }
    } else {
      await db.query('INSERT INTO notifications (update_id,recipient_email,status,error_message) VALUES ($1,$2,$3,$4)',
        [id, attempt.addresses.join(', '), status, success ? null : [smtpCode, details].filter(Boolean).join(' · ')]);
    }
    if (success) await db.query('UPDATE updates SET is_notified=1,notified_at=dgca_utc_now() WHERE id=$1', [id]);
    await db.query('UPDATE updates SET email_status=$1 WHERE id=$2', [status, id]);
    return { success, accepted, total: entries.length, results: Object.fromEntries(entries.map(([address, entry]) => [address, entry.state])) };
  });
}
