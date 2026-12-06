import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../../../../scripts/test-support.js';
import { Database, runMigrations, MerchantRepository, PaymentSessionRepository } from '@youpi/db';
import { WebhookEngine } from '../webhook-engine.js';

// A merchant with a persisted but invalid webhook URL must not be able to occupy the whole
// recovery batch and starve a correctly configured merchant queued behind it.

function fixture() {
  const db = new Database({ inMemory: true });
  runMigrations(db);
  const merchants = new MerchantRepository(db);
  const sessions = new PaymentSessionRepository(db);
  const broken = merchants.create({
    businessName: 'Broken endpoint merchant', slug: 'broken-endpoint',
    contactEmail: 'broken@example.com', contactPhone: '9000000001',
    webhookUrl: 'not-a-url', webhookSecret: 'synthetic_broken_secret_for_tests'
  });
  const healthy = merchants.create({
    businessName: 'Healthy merchant', slug: 'healthy-endpoint',
    contactEmail: 'healthy@example.com', contactPhone: '9000000002',
    webhookUrl: 'http://localhost:54321/webhook', webhookSecret: 'synthetic_healthy_secret_for_tests'
  });
  const engine = new WebhookEngine({ db, merchantRepo: merchants, sessionRepo: sessions });
  return { db, merchants, sessions, broken, healthy, engine };
}

function expire(sessions, merchant, count, prefix) {
  const ids = [];
  for (let i = 0; i < count; i++) {
    const s = sessions.create({ merchantId: merchant.id, orderId: `${prefix}-${i}`, amountPaise: 100n, status: 'ACTIVE' });
    sessions.transitionToTerminal(s.id, 'EXPIRED');
    ids.push(s.id);
  }
  return ids;
}

test('recoverOutbox delivers a healthy merchant event behind 100+ invalid-endpoint events', async () => {
  const { db, sessions, broken, healthy, engine } = fixture();
  const previousFetch = globalThis.fetch;
  try {
    expire(sessions, broken, 120, 'BROKEN');
    const [healthyId] = expire(sessions, healthy, 1, 'HEALTHY');

    const sent = [];
    globalThis.fetch = async (_url, opts) => {
      sent.push(opts.headers['X-Gateway-Delivery-Id']);
      return { ok: true, status: 200, text: async () => 'ok' };
    };

    const outcomes = await engine.recoverOutbox();
    assert.equal(outcomes.length, 1, 'only the healthy merchant event is deliverable');
    assert.equal(outcomes[0].delivered, true);
    assert.equal(sent.length, 1);
    assert.ok(db.queryOne('SELECT id FROM webhook_deliveries WHERE payment_id = ?', [healthyId]));
    // The blocked backlog is retained for remediation, never silently dropped.
    assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM payment_webhook_outbox').n >= 120, true);
  } finally {
    globalThis.fetch = previousFetch;
    db.close();
  }
});

test('recoverMissingDeliveries backfills a healthy merchant behind 100+ invalid-endpoint sessions', () => {
  const { db, sessions, broken, healthy, engine } = fixture();
  try {
    expire(sessions, broken, 120, 'BROKEN');
    const [healthyId] = expire(sessions, healthy, 1, 'HEALTHY');
    // Simulate a crash that lost the outbox-prepared delivery rows.
    db.execute('DELETE FROM webhook_deliveries');

    const recovered = engine.recoverMissingDeliveries();
    assert.equal(recovered, 1);
    assert.ok(db.queryOne('SELECT id FROM webhook_deliveries WHERE payment_id = ?', [healthyId]));
    assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM webhook_deliveries WHERE merchant_id = ?', [broken.id]).n, 0);
  } finally {
    db.close();
  }
});

test('recoverMissingDeliveries still honours the batch size for valid merchants', () => {
  const { db, sessions, healthy, engine } = fixture();
  try {
    expire(sessions, healthy, 130, 'BULK');
    db.execute('DELETE FROM webhook_deliveries');
    assert.equal(engine.recoverMissingDeliveries(), 100);
    assert.equal(engine.recoverMissingDeliveries(), 30);
    assert.equal(engine.recoverMissingDeliveries(), 0);
  } finally {
    db.close();
  }
});
