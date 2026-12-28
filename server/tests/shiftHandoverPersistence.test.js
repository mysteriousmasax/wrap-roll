import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import test from 'node:test';

test('new stock and cash-float counts persist through a shift close', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'wrap-roll-shift-close-'));
  const previousPath = process.env.DB_PATH;
  const previousSecret = process.env.JWT_SECRET;
  let db;
  let server;
  process.env.DB_PATH = path.join(directory, 'shift.db');
  process.env.JWT_SECRET = 'shift-handover-persistence-test-secret';

  try {
    const database = await import('../db/database.js');
    db = database.default;
    await database.ensureDatabase();
    const { default: inventoryRouter } = await import('../routes/inventory.js');
    const { default: businessRouter } = await import('../routes/business.js');
    const { signToken } = await import('../middleware/auth.js');
    const userId = Number(db.prepare('INSERT INTO users (name, role, pin, avatar) VALUES (?, ?, ?, ?)')
      .run('Test Manager', 'manager', '9010', '').lastInsertRowid);

    const app = express();
    app.use(express.json());
    app.use('/api/inventory', inventoryRouter);
    app.use('/api/business', businessRouter);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');

    const baseUrl = `http://127.0.0.1:${server.address().port}/api`;
    const token = signToken({ id: userId, name: 'Test Manager', role: 'manager' });
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const itemResponse = await fetch(`${baseUrl}/inventory`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Shift Close Test Item', quantity: 0, unit: 'units' }),
    });
    assert.equal(itemResponse.status, 201);
    const item = await itemResponse.json();
    const date = new Date().toISOString().slice(0, 10);
    const handoverBody = {
      date,
      shift: 'morning',
      reconciliation: {
        cashFloat: { expected: 100000, actual: 72500, notes: 'Till float counted' },
      },
      inventoryCounts: [{
        item: item.name,
        inventoryId: item.id,
        unit: item.unit,
        opening: '',
        added: 3,
        closing: 3,
      }],
    };

    const saveResponse = await fetch(`${baseUrl}/business/shift-handover`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(handoverBody),
    });
    assert.equal(saveResponse.status, 200);
    assert.equal(db.prepare('SELECT quantity FROM inventory WHERE id = ?').get(item.id).quantity, 3);

    const handoverUrl = `${baseUrl}/business/shift-handover?date=${date}&shift=morning`;
    const savedResponse = await fetch(handoverUrl, { headers });
    assert.equal(savedResponse.status, 200);
    const saved = await savedResponse.json();
    assert.equal(saved.reconciliation.cashFloat.expected, 100000);
    assert.equal(saved.reconciliation.cashFloat.actual, '72500');
    assert.equal(saved.reconciliation.cashFloat.canSubmitCount, false);
    assert.equal(saved.reconciliation.cashFloat.countEntries[0].actual, 72500);
    assert.equal(saved.inventoryCounts.find((row) => row.inventoryId === item.id).closing, 3);

    const changedCountResponse = await fetch(`${baseUrl}/business/shift-handover`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        ...handoverBody,
        reconciliation: {
          ...handoverBody.reconciliation,
          cashFloat: { ...handoverBody.reconciliation.cashFloat, actual: 71000 },
        },
      }),
    });
    assert.equal(changedCountResponse.status, 409);
    assert.match((await changedCountResponse.json()).error, /already been submitted/i);
    assert.equal(
      db.prepare(`SELECT actual_amount AS actual FROM shift_payment_reconciliation_counts
        WHERE shift_date = ? AND shift = 'morning' AND channel = 'cashFloat' AND user_id = ?`)
        .get(date, userId).actual,
      72500
    );

    const secondUserId = Number(db.prepare('INSERT INTO users (name, role, pin, avatar) VALUES (?, ?, ?, ?)')
      .run('Second Staff', 'foh', '9011', '').lastInsertRowid);
    const thirdUserId = Number(db.prepare('INSERT INTO users (name, role, pin, avatar) VALUES (?, ?, ?, ?)')
      .run('Third Staff', 'kitchen', '9012', '').lastInsertRowid);
    const staffHandoverBody = {
      ...handoverBody,
      inventoryCounts: [{
        item: item.name,
        inventoryId: item.id,
        unit: item.unit,
        opening: '',
        added: '',
        closing: '',
      }],
      reconciliation: {
        cashFloat: { expected: 100000, actual: 72500, notes: 'Independently counted' },
      },
    };
    for (const [staffId, staffName] of [[secondUserId, 'Second Staff'], [thirdUserId, 'Third Staff']]) {
      const staffToken = signToken({
        id: staffId,
        name: staffName,
        role: db.prepare('SELECT role FROM users WHERE id = ?').get(staffId).role,
      });
      if (staffId === thirdUserId) {
        const thirdStaffHandover = await fetch(handoverUrl, {
          headers: { Authorization: `Bearer ${staffToken}` },
        });
        const thirdStaffHandoverData = await thirdStaffHandover.json();
        assert.equal(thirdStaffHandoverData.reconciliation.cashFloat.staffCount, 2);
        assert.equal(thirdStaffHandoverData.reconciliation.cashFloat.canSubmitCount, true);
      }
      const staffSaveResponse = await fetch(`${baseUrl}/business/shift-handover`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${staffToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(staffHandoverBody),
      });
      assert.equal(staffSaveResponse.status, 200);
    }

    const multiStaffHandover = await (await fetch(handoverUrl, { headers })).json();
    assert.equal(multiStaffHandover.reconciliation.cashFloat.staffCount, 3);
    assert.equal(multiStaffHandover.reconciliation.cashFloat.countStatus, 'matched');
    assert.equal(multiStaffHandover.reconciliation.cashFloat.countEntries.length, 3);
    assert.equal(
      db.prepare(`SELECT COUNT(*) AS count FROM shift_payment_reconciliation_counts
        WHERE shift_date = ? AND shift = 'morning' AND channel = 'cashFloat'`)
        .get(date).count,
      3
    );
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    db?.close();
    if (previousPath === undefined) delete process.env.DB_PATH;
    else process.env.DB_PATH = previousPath;
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
    rmSync(directory, { recursive: true, force: true });
  }
});
