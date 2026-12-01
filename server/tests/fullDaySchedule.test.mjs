import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import test from 'node:test';
import {
  defaultFullDaySchedule,
  fullDayScheduleForDate,
  normalizeFullDaySchedule,
} from '../utils/fullDaySchedule.js';

const dayForDate = (date) => ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][
  new Date(`${date}T12:00:00Z`).getUTCDay()
];

test('weekly Full Day hours validate times, preserve closed weekdays, and resolve by local business date', () => {
  const schedule = defaultFullDaySchedule();
  schedule.enabled = true;
  schedule.weekdays.monday = { enabled: true, start: '22:00', end: '06:00' };
  const normalized = normalizeFullDaySchedule(schedule);

  assert.deepEqual(normalized.weekdays.monday, { enabled: true, start: '22:00', end: '06:00' });
  assert.deepEqual(fullDayScheduleForDate(normalized, '2026-11-30'), {
    label: 'full_day',
    start: '22:00',
    end: '06:00',
  });
  assert.deepEqual(fullDayScheduleForDate(normalized, '2026-12-01'), {
    label: 'full_day',
    start: null,
    end: null,
  });
  assert.equal(dayForDate('2026-11-30'), 'monday');
  assert.throws(() => normalizeFullDaySchedule({
    enabled: true,
    weekdays: { monday: { enabled: true, start: '09:00', end: '09:00' } },
  }), /valid, different start and end times/);
  assert.throws(() => normalizeFullDaySchedule({
    enabled: true,
    weekdays: { funday: { enabled: false } },
  }), /unknown weekday/);
  assert.equal(fullDayScheduleForDate(normalized, '2026-02-30'), null);
});

test('managers can save recurring hours and Full Day clock-ins use the current weekday schedule', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'wrap-roll-full-day-schedule-'));
  const previousPath = process.env.DB_PATH;
  const previousSecret = process.env.JWT_SECRET;
  let setupDb;
  let db;
  let server;

  try {
    process.env.DB_PATH = path.join(directory, 'full-day-schedule.db');
    process.env.JWT_SECRET = 'test-only-full-day-schedule-secret';
    const database = await import(`../db/database.js?full-day-schedule=${Date.now()}`);
    setupDb = database.default;
    await database.ensureDatabase();
    db = (await import('../db/database.js')).default;
    const { restaurantTime } = await import('../utils/localTime.js');
    const today = restaurantTime().date;
    const weekday = dayForDate(today);
    const managerId = db.prepare('INSERT INTO users (name, role, pin, username) VALUES (?, ?, ?, ?)')
      .run('Schedule Manager', 'manager', 'test-pin', 'schedule.manager').lastInsertRowid;
    const staffUserId = db.prepare('INSERT INTO users (name, role, pin, username) VALUES (?, ?, ?, ?)')
      .run('Full Day Employee', 'foh', 'test-pin', 'full.day.employee').lastInsertRowid;
    db.prepare(`INSERT INTO staff
      (user_id, name, role, shift, status, morning_start_time, morning_end_time, evening_end_time)
      VALUES (?, 'Full Day Employee', 'FOH', 'Full Day', 'off-clock', '07:00', '12:00', '22:00')`)
      .run(staffUserId);

    const { default: staffRouter } = await import(`../routes/staff.js?full-day-schedule=${Date.now()}`);
    const { signToken } = await import('../middleware/auth.js');
    const app = express();
    app.use(express.json());
    app.use('/api/staff', staffRouter);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}/api/staff`;
    const headersFor = (id, role) => ({
      Authorization: `Bearer ${signToken({ id, role })}`,
      'Content-Type': 'application/json',
    });
    const managerHeaders = headersFor(managerId, 'manager');
    const staffHeaders = headersFor(staffUserId, 'foh');

    const initialResponse = await fetch(`${base}/full-day-schedule`, { headers: managerHeaders });
    assert.equal(initialResponse.status, 200);
    assert.equal((await initialResponse.json()).enabled, false);

    const schedule = defaultFullDaySchedule();
    schedule.enabled = true;
    schedule.weekdays[weekday] = { enabled: true, start: '08:15', end: '17:45' };
    const deniedSave = await fetch(`${base}/full-day-schedule`, {
      method: 'PUT',
      headers: staffHeaders,
      body: JSON.stringify(schedule),
    });
    assert.equal(deniedSave.status, 403);

    const invalidSchedule = structuredClone(schedule);
    invalidSchedule.weekdays[weekday].end = '08:15';
    const invalidResponse = await fetch(`${base}/full-day-schedule`, {
      method: 'PUT',
      headers: managerHeaders,
      body: JSON.stringify(invalidSchedule),
    });
    assert.equal(invalidResponse.status, 400);

    const saveResponse = await fetch(`${base}/full-day-schedule`, {
      method: 'PUT',
      headers: managerHeaders,
      body: JSON.stringify(schedule),
    });
    assert.equal(saveResponse.status, 200);
    assert.equal((await saveResponse.json()).weekdays[weekday].start, '08:15');

    const clockResponse = await fetch(`${base}/me/clock`, {
      method: 'PATCH',
      headers: staffHeaders,
      body: JSON.stringify({ action: 'in' }),
    });
    assert.equal(clockResponse.status, 200);
    const clockLog = db.prepare("SELECT notes, scheduled_start_time, scheduled_end_time FROM shift_logs WHERE staff_id = (SELECT id FROM staff WHERE user_id = ?) AND status = 'active'")
      .get(staffUserId);
    assert.deepEqual(clockLog, { notes: 'full_day', scheduled_start_time: '08:15', scheduled_end_time: '17:45' });
  } finally {
    if (server) {
      server.close();
      await once(server, 'close');
    }
    db?.close();
    setupDb?.close();
    if (previousPath === undefined) delete process.env.DB_PATH;
    else process.env.DB_PATH = previousPath;
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
    rmSync(directory, { recursive: true, force: true });
  }
});
