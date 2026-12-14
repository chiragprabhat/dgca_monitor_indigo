import assert from 'node:assert/strict';
import test from 'node:test';
import { activationTime, classifyDelivery, eligiblePublication } from '../src/services/recipient-delivery-service.js';
import { analyzeAlert } from '../src/services/summary-service.js';

const env = {
  EMAIL_NOTIFICATIONS_ENABLED: 'true',
  NEON_EMAIL_ACTIVATED_AT: '2026-11-28T17:15:20.558Z',
  NEON_EMAIL_DETECTION_POLICY_AT: '2026-12-14T17:00:00.000Z'
};
const now = Date.parse('2026-12-14T19:07:00.000Z');
const cutoff = activationTime(env, now);
const eligible = (detectedAt, date, origin = 'monitor', time = now, policy = env) =>
  eligiblePublication({ detected_at: detectedAt, publication_date: date, origin }, cutoff, time, policy);

test('backdated and late detections qualify after the rollout fence across IST midnight', () => {
  assert.equal(eligible('2026-12-14T18:29:00.000Z', '2026-12-10'), true);
  assert.equal(eligible('2026-12-14 18:37:20', '2026-12-14'), true);
  assert.equal(eligible('2026-12-14T17:00:00.000Z', null), true);
  assert.equal(eligible('2026-12-14T18:29:00.000Z', '2026-12-14', 'monitor', now, {}), false);
});

test('policy fences reject archives, old pending items and invalid times while retaining interrupted new work', () => {
  for (const timestamp of ['2026-11-28T17:15:20.557Z', '2026-12-11T12:37:18.787Z', '2026-12-14T16:59:59.999Z',
    '2026-12-14T19:07:00.001Z', 'invalid']) assert.equal(eligible(timestamp, '2026-12-10'), false);
  assert.equal(eligible('2026-12-14T17:00:00.001Z', '2026-12-10', 'archive'), false);
  assert.equal(eligible('2026-12-14T17:00:00.000Z', '2026-12-10', 'monitor', Date.parse('2026-12-16T17:00:00.001Z')), true);
  assert.equal(eligible('2026-12-14T18:29:00.000Z', '2026-12-14', 'monitor', now,
    { ...env, NEON_EMAIL_DETECTION_POLICY_AT: 'bad' }), false);
});

test('definitive TCP refusal is retryable, but an uncertain disconnect or authentication failure is not', () => {
  const address = 'test@example.invalid';
  const result = error => classifyDelivery([address], undefined, error)[address];
  assert.deepEqual(result({ code: 'ESOCKET', errno: 'ECONNREFUSED', syscall: 'connect' }), { state: 'rejected', retryable: true });
  assert.deepEqual(result({ code: 'ECONNRESET', command: 'DATA' }), { state: 'ambiguous' });
  assert.deepEqual(result({ code: 'EAUTH', responseCode: 454 }), { state: 'rejected', retryable: false });
});

test('summary processing failure falls back to metadata without pretending to have read the PDF', async () => {
  const metadata = { title: 'Synthetic DGCA notice', section: 'announcements', publicationDate: '2026-12-10' };
  const fails = async () => { throw Error('Synthetic summary failure'); };
  const fallback = await analyzeAlert(metadata, null, { metadataFallback: true }, fails);
  assert.equal(fallback.source, 'basic');
  assert.match(fallback.summary, /summary was unavailable.*official DGCA document/);
  await assert.rejects(analyzeAlert(metadata, null, {}, fails), /Synthetic summary failure/);
});
