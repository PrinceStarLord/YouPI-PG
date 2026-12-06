import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Database } from '@youpi/db';
import { resolveSecret } from '@youpi/common';
import { startServer } from '../index.js';
import { authFetch } from '../../../../scripts/test-support.js';

const DEFAULT_MERCHANT = '00000000-0000-0000-0000-000000000001';

describe('Android pairing tokens and observer-ingest authentication', () => {
  let api;
  let db;
  let baseUrl;

  const post = (path, body, headers = {}) =>
    fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body)
    });
  const getQr = async () => (await authFetch(`${baseUrl}/api/v1/admin/sms-gateway/pair-qr`)).json();

  before(async () => {
    db = new Database({ inMemory: true });
    api = await startServer(6211, db);
    baseUrl = `http://localhost:${api.port}`;
  });

  after(async () => {
    await api.close();
    db.close();
  });

  test('pairing QR no longer embeds the long-lived enrollment secret', async () => {
    const qr = await getQr();
    const secret = resolveSecret('android_enrollment_secret', 'ANDROID_ENROLLMENT_SECRET');
    assert.ok(qr.enrollmentToken);
    assert.notEqual(qr.enrollmentToken, secret);
    assert.ok(!JSON.stringify(qr).includes(secret));
  });

  test('a QR token pairs exactly once (replay is rejected)', async () => {
    const { enrollmentToken } = await getQr();
    const first = await post('/api/v1/observers/sms/pair', { enrollmentToken, deviceName: 'Phone A' });
    assert.equal(first.status, 200);
    const replay = await post('/api/v1/observers/sms/pair', { enrollmentToken, deviceName: 'Phone B' });
    assert.equal(replay.status, 401);
  });

  test('the merchant is taken from the token record, not from the request body', async () => {
    const { enrollmentToken } = await getQr();
    const res = await post('/api/v1/observers/sms/pair', {
      enrollmentToken,
      merchantId: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
      deviceName: 'Phone C'
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.merchantId, DEFAULT_MERCHANT);
    const row = db.queryOne('SELECT merchant_id FROM android_devices WHERE id = ?', [data.deviceId]);
    assert.equal(row.merchant_id, DEFAULT_MERCHANT);
  });

  test('an unknown token is rejected', async () => {
    const res = await post('/api/v1/observers/sms/pair', { enrollmentToken: 'not-a-real-token' });
    assert.equal(res.status, 401);
  });

  test('legacy enrollment secret still works but only for an existing merchant', async () => {
    const secret = resolveSecret('android_enrollment_secret', 'ANDROID_ENROLLMENT_SECRET');
    const bad = await post('/api/v1/observers/sms/pair', { enrollmentToken: secret, merchantId: 'no-such-merchant' });
    assert.equal(bad.status, 400);
    const ok = await post('/api/v1/observers/sms/pair', { enrollmentToken: secret, merchantId: DEFAULT_MERCHANT });
    assert.equal(ok.status, 200);
  });

  test('POST /pollers/events cannot be called with just a known X-Device-Id header', async () => {
    const { enrollmentToken } = await getQr();
    const paired = await (await post('/api/v1/observers/sms/pair', { enrollmentToken, deviceName: 'Phone D' })).json();

    const forged = await post(
      '/api/v1/pollers/events',
      {
        source: 'SMS',
        sender: 'HDFCBK',
        rawText: 'A/C credited with Rs 100.00 on 19-Oct-2026. Ref: 123456123456'
      },
      { 'X-Device-Id': paired.deviceId }
    );
    assert.equal(forged.status, 401);
  });
});
