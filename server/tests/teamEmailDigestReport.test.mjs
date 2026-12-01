import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('daily staff digest uses settled revenue and includes staff payment reconciliation', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'wrap-roll-team-digest-'));
  const previousPath = process.env.DB_PATH;
  let setupDb;
  let db;

  try {
    process.env.DB_PATH = path.join(directory, 'team-digest.db');
    const database = await import(`../db/database.js?team-digest-report=${Date.now()}`);
    setupDb = database.default;
    await database.ensureDatabase();
    db = (await import('../db/database.js')).default;
    db.prepare("INSERT INTO settings (key, value) VALUES ('timezone', 'Africa/Dar_es_Salaam') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();

    const staffA = db.prepare('INSERT INTO users (name, role, pin) VALUES (?, ?, ?)')
      .run('Digest Staff A', 'foh', 'digest-a').lastInsertRowid;
    const staffB = db.prepare('INSERT INTO users (name, role, pin) VALUES (?, ?, ?)')
      .run('Digest Staff B', 'foh', 'digest-b').lastInsertRowid;
    const addOrder = db.prepare(`INSERT INTO orders
      (id, order_type, subtotal, tax, total, payment_method, payment_status, status, created_at, updated_at)
      VALUES (?, 'takeaway', ?, 0, ?, 'cash', ?, ?, ?, ?)`);
    const day = '2026-03-09T12:00:00.000Z';
    addOrder.run('digest-settled-open-order', 1000, 1000, 'pending', 'ready', day, day);
    addOrder.run('digest-completed-order', 500, 500, 'paid', 'completed', day, day);
    addOrder.run('digest-cancelled-order', 9999, 9999, 'paid', 'cancelled', day, day);
    addOrder.run('digest-unpaid-order', 7777, 7777, 'pending', 'ready', day, day);
    db.prepare(`INSERT INTO payments
      (id, order_id, payment_reference, provider, payment_method, amount, status, paid_at, created_at, updated_at)
      VALUES ('digest-settlement', 'digest-settled-open-order', 'DIGEST-SETTLEMENT', 'test', 'cash', 1000, 'paid', ?, ?, ?)`)
      .run(day, day, day);
    db.prepare(`INSERT INTO shift_handover_records
      (shift_date, shift, reconciliation_json, inventory_counts_json, created_at, updated_at)
      VALUES ('2026-03-09', 'morning', ?, '[]', ?, ?)`)
      .run(JSON.stringify({ cashSales: { expected: 1000 } }), day, day);
    const addCount = db.prepare(`INSERT INTO shift_payment_reconciliation_counts
      (shift_date, shift, channel, user_id, actual_amount, notes, submitted_at)
      VALUES ('2026-03-09', 'morning', 'cashSales', ?, ?, ?, ?)`);
    addCount.run(staffA, 980, 'Short by 20', day);
    addCount.run(staffB, 1000, '', day);

    const { buildTeamDigestReport, renderTeamDigest } = await import(`../utils/teamEmailDigest.js?team-digest-report=${Date.now()}`);
    const report = buildTeamDigestReport('daily', new Date('2026-03-10T12:00:00.000Z'));
    assert.deepEqual(report.period, { start: '2026-03-09', end: '2026-03-09' });
    assert.equal(report.financial.revenue, 1500);
    assert.equal(report.financial.orders, 2);
    assert.deepEqual(report.financial.shiftReconciliation.map(({ staff, actual, variance }) => ({ staff, actual, variance })), [
      { staff: 'Digest Staff A', actual: 980, variance: -20 },
      { staff: 'Digest Staff B', actual: 1000, variance: 0 },
    ]);

    const email = renderTeamDigest(report);
    assert.match(email.text, /Digest Staff A · cashSales: expected 1000 TZS, counted 980 TZS, variance -20 TZS · Short by 20/);
    assert.match(email.html, /Digest Staff B/);
  } finally {
    db?.close();
    setupDb?.close();
    if (previousPath === undefined) delete process.env.DB_PATH;
    else process.env.DB_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  }
});
