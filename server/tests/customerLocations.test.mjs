import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import test from 'node:test';

test('customer location analytics aggregates settled orders without exposing customer identities', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'wrap-roll-customer-locations-'));
  const previousPath = process.env.DB_PATH;
  let setupDb;
  let db;
  let server;

  try {
    process.env.DB_PATH = path.join(directory, 'customer-locations.db');
    const database = await import(`../db/database.js?customer-locations=${Date.now()}`);
    setupDb = database.default;
    await database.ensureDatabase();
    db = (await import('../db/database.js')).default;
    db.prepare(`INSERT INTO settings (key, value) VALUES
      ('branch_location', 'Test restaurant'),
      ('roadside_pickup_latitude', '-6.8'),
      ('roadside_pickup_longitude', '39.2')
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run();

    const addOrder = db.prepare(`INSERT INTO orders
      (id, customer_id, customer_name, order_type, dine_in_tab_id, fulfillment_mode,
       delivery_latitude, delivery_longitude, subtotal, tax, total, payment_status,
       status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 100, 8, 108, ?, ?, ?, ?)`);
    const addSettledOrder = (id, customerId, type, tabId = null, fulfillment = 'standard', latitude = null, longitude = null) => {
      const timestamp = '2026-03-09T10:00:00.000Z';
      addOrder.run(id, customerId, `Private Customer ${id}`, type, tabId, fulfillment, latitude, longitude, 'paid', 'completed', timestamp, timestamp);
    };

    addSettledOrder('delivery-a', 1, 'delivery', null, 'standard', -6.812345, 39.212345);
    addSettledOrder('delivery-b', 2, 'delivery', null, 'standard', -6.812346, 39.212346);
    addSettledOrder('delivery-unmapped', 3, 'delivery');
    addSettledOrder('dine-in', 4, 'dine-in-postpay', 'tab-1');
    addSettledOrder('takeaway', 1, 'takeaway');
    const timestamp = '2026-03-09T11:00:00.000Z';
    addOrder.run('unpaid-delivery', 9, 'Unpaid Customer', 'delivery', null, 'standard', -6.8, 39.2, 'pending', 'pending', timestamp, timestamp);

    const { default: analyticsRouter } = await import(`../routes/analytics.js?customer-locations=${Date.now()}`);
    const { signToken } = await import('../middleware/auth.js');
    const userId = db.prepare('INSERT INTO users (name, role, pin) VALUES (?, ?, ?)').run('Analytics Manager', 'manager', 'customer-locations-test-pin').lastInsertRowid;
    const app = express();
    app.use('/api/analytics', analyticsRouter);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}/api/analytics/customer-locations`;
    const unauthorized = await fetch(base);
    assert.equal(unauthorized.status, 401);

    const authHeaders = { Authorization: `Bearer ${signToken({ id: userId, name: 'Analytics Manager', role: 'manager' })}` };
    const response = await fetch(base, { headers: authHeaders });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.deepEqual(result.restaurant, { label: 'Test restaurant', latitude: -6.8, longitude: 39.2 });
    assert.deepEqual(result.totals, {
      orders: 5,
      customers: 4,
      deliveryOrders: 3,
      deliveryCustomers: 3,
      dineInOrders: 1,
      dineInCustomers: 1,
      takeoutOrders: 1,
      takeoutCustomers: 1,
      unmappedDeliveryOrders: 1,
    });
    assert.deepEqual(result.locations, [{
      latitude: -6.8123,
      longitude: 39.2123,
      type: 'delivery',
      orders: 2,
      customers: 2,
    }]);
    assert.doesNotMatch(JSON.stringify(result), /Private Customer|Unpaid Customer|customer_name|customer_phone|customer_email/);

    const staffId = db.prepare('INSERT INTO users (name, role, pin) VALUES (?, ?, ?)').run('Front of House', 'foh', 'customer-locations-foh-pin').lastInsertRowid;
    const forbidden = await fetch(base, { headers: { Authorization: `Bearer ${signToken({ id: staffId, name: 'Front of House', role: 'foh' })}` } });
    assert.equal(forbidden.status, 403);
  } finally {
    if (server) {
      server.close();
      await once(server, 'close');
    }
    db?.close();
    setupDb?.close();
    if (previousPath === undefined) delete process.env.DB_PATH;
    else process.env.DB_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  }
});
