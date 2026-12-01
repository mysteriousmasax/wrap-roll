import { Router } from 'express';
import db from '../db/database.js';
import { authMiddleware, requireRole } from '../middleware/auth.js';
import { hashPin } from '../utils/pins.js';
import { broadcast } from '../ws.js';
import { restaurantTime } from '../utils/localTime.js';
import { attendanceMetrics, getShiftSchedule, getShiftScheduleForTime, lateMinutesAt, overtimeMinutesAt, timeMinutes } from '../utils/shiftTime.js';
import { defaultFullDaySchedule, fullDayScheduleForDate, normalizeFullDaySchedule, parseFullDaySchedule } from '../utils/fullDaySchedule.js';
import { getCustomRoleEntries, getRolePageAccess, normalizeCustomRole, normalizePageAccess, normalizeRoleName } from '../utils/roles.js';
import { normalizeTanzanianPhone } from '../../shared/phone.js';

const router = Router();
const fullDayScheduleSettingKey = 'full_day_schedule';

function storedFullDaySchedule() {
  const value = db.prepare('SELECT value FROM settings WHERE key = ?').get(fullDayScheduleSettingKey)?.value;
  return value ? parseFullDaySchedule(value) : defaultFullDaySchedule();
}

function isFullDayStaff(staff) {
  return /(?:full|all|whole)[ -]*day/i.test(String(staff.shift || ''));
}

function scheduleForStaffDate(staff, date, time = '') {
  if (isFullDayStaff(staff)) {
    const weeklySchedule = storedFullDaySchedule();
    if (weeklySchedule.enabled) return fullDayScheduleForDate(weeklySchedule, date);
  }
  return time ? getShiftScheduleForTime(staff, time) : getShiftSchedule(staff);
}

function mapStaff(row) {
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    shift: row.shift,
    status: row.status,
    clockIn: row.clock_in,
    avatar: row.avatar,
    phone: normalizeTanzanianPhone(row.phone),
    userId: row.user_id,
    username: row.username,
    email: row.email,
    pageAccess: normalizePageAccess(row.page_access || []),
    morningStartTime: row.morning_start_time || '',
    morningEndTime: row.morning_end_time || '',
    eveningStartTime: row.evening_start_time || '',
    eveningEndTime: row.evening_end_time || '',
  };
}

function today() { return restaurantTime().date; }

function recordedClockTime(value, timestamp) {
  if (value) return value;
  if (!timestamp) return null;
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? null : restaurantTime(date).time;
}

function applyClockAction(staff, action, latitude, longitude, shiftOverride = '') {
  if (!['in', 'out'].includes(action)) throw new Error('Choose clock in or clock out.');
  const now = new Date();
  const local = restaurantTime(now);
  const hasLocation = Number.isFinite(Number(latitude)) && Number.isFinite(Number(longitude));
  const location = hasLocation ? { latitude: Number(latitude), longitude: Number(longitude) } : { latitude: null, longitude: null };
  if (action === 'in') {
    const alreadyActive = db.prepare("SELECT id FROM shift_logs WHERE staff_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1").get(staff.id);
    if (alreadyActive) throw new Error('You are already clocked in.');
    const isFullDay = shiftOverride === 'full_day' || (!shiftOverride && isFullDayStaff(staff));
    const schedule = isFullDay
      ? scheduleForStaffDate(staff, local.date)
      : shiftOverride ? getShiftSchedule(staff, shiftOverride) : getShiftScheduleForTime(staff, local.time);
    const shiftSchedule = schedule || { label: 'full_day', start: null, end: null };
    const late = lateMinutesAt(local.time, shiftSchedule.start);
    db.transaction(() => {
      db.prepare('UPDATE staff SET status = ?, clock_in = ? WHERE id = ?').run('on-clock', local.time, staff.id);
      db.prepare(`INSERT INTO shift_logs
        (staff_id, staff_name, shift_date, start_time, status, notes, clock_in_latitude, clock_in_longitude, started_at,
          scheduled_start_time, scheduled_end_time, late_minutes, overtime_minutes, attendance_source)
        VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, 0, 'clock')`)
        .run(staff.id, staff.name, local.date, local.time, shiftSchedule.label, location.latitude, location.longitude, now.toISOString(), shiftSchedule.start || null, shiftSchedule.end || null, late);
    })();
    return { action: 'clock_in', lateMinutes: late, schedule: shiftSchedule };
  }

  const openShift = db.prepare("SELECT * FROM shift_logs WHERE staff_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1").get(staff.id);
  if (!openShift) throw new Error('No active shift was found to clock out.');
  const startedAt = openShift.started_at ? new Date(openShift.started_at) : null;
  const hours = startedAt && !Number.isNaN(startedAt.getTime()) ? Math.max(0, (now.getTime() - startedAt.getTime()) / 3600000) : 0;
  const overtime = overtimeMinutesAt(local.time, openShift.scheduled_start_time, openShift.scheduled_end_time);
  db.transaction(() => {
    db.prepare('UPDATE staff SET status = ?, clock_in = NULL WHERE id = ?').run('off-clock', staff.id);
    db.prepare(`UPDATE shift_logs SET end_time = ?, hours_worked = ?, status = 'completed',
      clock_out_latitude = ?, clock_out_longitude = ?, ended_at = ?, overtime_minutes = ? WHERE id = ?`)
      .run(local.time, hours, location.latitude, location.longitude, now.toISOString(), overtime, openShift.id);
  })();
  return { action: 'clock_out', overtimeMinutes: overtime, schedule: { start: openShift.scheduled_start_time, end: openShift.scheduled_end_time } };
}

function getLinkedStaff(userId) {
  return db.prepare('SELECT * FROM staff WHERE user_id = ? AND status != \'removed\' LIMIT 1').get(Number(userId));
}

function buildShiftWorkspace(staff) {
  const date = today();
  const attendance = db.prepare("SELECT * FROM shift_logs WHERE staff_id = ? AND shift_date = ? AND attendance_source = 'clock' ORDER BY id DESC").all(staff.id, date);
  const history = db.prepare("SELECT * FROM shift_logs WHERE staff_id = ? AND shift_date >= date(?, '-30 days') AND attendance_source = 'clock' ORDER BY shift_date DESC, id DESC").all(staff.id, date);
  const completed = history.filter((row) => row.status === 'completed');
  const active = db.prepare("SELECT * FROM shift_logs WHERE staff_id = ? AND status = 'active' AND attendance_source = 'clock' ORDER BY id DESC LIMIT 1").get(staff.id) || null;
  const now = restaurantTime();
  const activeStartedAt = active?.started_at ? new Date(active.started_at) : null;
  const activeHours = activeStartedAt && !Number.isNaN(activeStartedAt.getTime())
    ? Math.max(0, (Date.now() - activeStartedAt.getTime()) / 3600000)
    : 0;
  const activeOvertime = active
    ? overtimeMinutesAt(now.time, active.scheduled_start_time, active.scheduled_end_time)
    : 0;
  const metrics = {
    shifts: completed.length,
    hours: Number((completed.reduce((sum, row) => sum + Number(row.hours_worked || 0), 0) + activeHours).toFixed(2)),
    lateShifts: completed.filter((row) => Number(row.late_minutes || 0) > 0).length,
    lateMinutes: completed.reduce((sum, row) => sum + Number(row.late_minutes || 0), 0),
    overtimeMinutes: completed.reduce((sum, row) => sum + Number(row.overtime_minutes || 0), 0) + activeOvertime,
    punctuality: completed.length ? Math.round((completed.filter((row) => !Number(row.late_minutes || 0)).length / completed.length) * 100) : null,
  };
  const tasks = db.prepare(`SELECT id, title, description, category, priority, task_type, status, due_date
    FROM staff_tasks WHERE staff_id = ? AND task_type IN ('task', 'kanban')
      AND status NOT IN ('completed', 'approved', 'rejected') ORDER BY due_date IS NULL, due_date ASC, id DESC`).all(staff.id);
  return {
    staff: mapStaff(staff),
    date,
    shift: active
      ? { label: active.notes || 'morning', start: active.scheduled_start_time || '', end: active.scheduled_end_time || '' }
      : scheduleForStaffDate(staff, now.date, now.time),
    active,
    attendance: attendance.map((row) => ({ ...row, late_minutes: Number(row.late_minutes || 0), overtime_minutes: Number(row.overtime_minutes || 0) })),
    history: history.map((row) => ({ ...row, late_minutes: Number(row.late_minutes || 0), overtime_minutes: Number(row.overtime_minutes || 0) })),
    metrics,
    tasks,
  };
}

function customRoles() {
  const value = db.prepare("SELECT value FROM settings WHERE key = 'custom_staff_roles'").get()?.value;
  return getCustomRoleEntries(value);
}

function resolveRole(role) {
  const builtIn = ['admin', 'foh', 'kitchen', 'manager', 'executive'];
  const normalized = normalizeRoleName(role);
  if (builtIn.includes(normalized)) return { label: normalized, baseRole: normalized };
  const custom = customRoles().find((item) => item.name.toLowerCase() === String(role ?? '').trim().toLowerCase());
  if (custom) return { label: custom.name, baseRole: custom.baseRole || 'foh' };
  const normalizedCustom = normalizeCustomRole({ name: role, baseRole: 'foh' });
  if (normalizedCustom) return { label: normalizedCustom.name, baseRole: normalizedCustom.baseRole };
  return { label: 'foh', baseRole: 'foh' };
}

function activityForStaff(staffId, userId) {
  const orderActivity = db.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(total), 0) AS value FROM orders WHERE staff_id = ? AND date(created_at) = date('now')").get(userId || -1);
  const taskActivity = db.prepare("SELECT COUNT(*) AS count FROM staff_tasks WHERE staff_id = ? AND status != 'completed'").get(staffId);
  return {
    orders: Number(orderActivity.count || 0),
    orderValue: Number(orderActivity.value || 0),
    openTasks: Number(taskActivity.count || 0),
  };
}

function mapTrackingStaff(row) {
  const mapped = mapStaff(row);
  const currentDate = today();
  const plannedSchedule = isFullDayStaff(row) ? scheduleForStaffDate(row, currentDate) : null;
  if (plannedSchedule && storedFullDaySchedule().enabled) {
    mapped.morningStartTime = plannedSchedule.start || '';
    mapped.eveningEndTime = plannedSchedule.end || '';
  }
  const shift = db.prepare(`SELECT * FROM shift_logs
    WHERE staff_id = ? AND attendance_source = 'clock' AND (shift_date = ? OR status = 'active')
    ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, id DESC LIMIT 1`).get(row.id, today());
  return {
    ...mapped,
    attendance: shift ? {
      id: shift.id,
      shift: shift.notes || row.shift,
      date: shift.shift_date,
      login: recordedClockTime(shift.start_time, shift.started_at),
      logout: recordedClockTime(shift.end_time, shift.ended_at),
      hours: shift.hours_worked,
      status: shift.status,
      scheduledStart: shift.scheduled_start_time || '',
      scheduledEnd: shift.scheduled_end_time || '',
      lateMinutes: Number(shift.late_minutes || 0),
      overtimeMinutes: Number(shift.overtime_minutes || 0),
    } : null,
    activity: activityForStaff(row.id, row.user_id),
  };
}

router.get('/', authMiddleware, (req, res) => {
  res.json(db.prepare("SELECT staff.*, users.username, users.email, users.page_access FROM staff LEFT JOIN users ON users.id = staff.user_id WHERE staff.status != 'removed' ORDER BY staff.name").all().map(mapStaff));
});

router.get('/roles', authMiddleware, requireRole('admin'), (_req, res) => {
  res.json(customRoles());
});

router.get('/full-day-schedule', authMiddleware, requireRole('admin', 'manager'), (_req, res) => {
  res.json(storedFullDaySchedule());
});

router.put('/full-day-schedule', authMiddleware, requireRole('admin', 'manager'), (req, res) => {
  let schedule;
  try {
    schedule = normalizeFullDaySchedule(req.body);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(fullDayScheduleSettingKey, JSON.stringify(schedule));
  broadcast('settings:updated', { [fullDayScheduleSettingKey]: JSON.stringify(schedule) });
  broadcast('staff:updated', { action: 'full_day_schedule_updated' });
  res.json(schedule);
});

router.get('/tracking', authMiddleware, (req, res) => {
  const currentTime = restaurantTime();
  const staff = db.prepare("SELECT staff.*, users.username, users.email FROM staff LEFT JOIN users ON users.id = staff.user_id WHERE staff.status != 'removed' ORDER BY CASE WHEN lower(staff.shift) LIKE '%morning%' THEN 0 ELSE 1 END, staff.name").all();
  const attendance = db.prepare("SELECT shift_logs.*, staff.shift AS assigned_shift FROM shift_logs INNER JOIN staff ON staff.id = shift_logs.staff_id WHERE shift_logs.shift_date >= date('now', '-14 days') AND shift_logs.attendance_source = 'clock' ORDER BY shift_logs.shift_date DESC, shift_logs.start_time DESC").all();
  res.json({
    serverDate: currentTime.date,
    serverMinuteOfDay: timeMinutes(currentTime.time),
    staff: staff.map(mapTrackingStaff),
    attendance: attendance.map((row) => ({
      id: row.id,
      staffId: row.staff_id,
      staffName: row.staff_name,
      assignedShift: row.assigned_shift,
      date: row.shift_date,
      login: recordedClockTime(row.start_time, row.started_at),
      logout: recordedClockTime(row.end_time, row.ended_at),
      hours: row.hours_worked,
      status: row.status,
      scheduledStart: row.scheduled_start_time,
      scheduledEnd: row.scheduled_end_time,
      lateMinutes: Number(row.late_minutes || 0),
      overtimeMinutes: Number(row.overtime_minutes || 0),
      clockInLocation: row.clock_in_latitude != null ? { latitude: row.clock_in_latitude, longitude: row.clock_in_longitude } : null,
      clockOutLocation: row.clock_out_latitude != null ? { latitude: row.clock_out_latitude, longitude: row.clock_out_longitude } : null,
    })),
    tasks: db.prepare("SELECT staff_tasks.*, staff.name AS staff_name FROM staff_tasks INNER JOIN staff ON staff.id = staff_tasks.staff_id WHERE staff_tasks.status NOT IN ('completed', 'approved', 'rejected') ORDER BY due_date IS NULL, due_date ASC").all().map((row) => ({ id: row.id, staffId: row.staff_id, staffName: row.staff_name, title: row.title, type: row.task_type || 'task', payload: JSON.parse(row.task_payload || '{}'), status: row.status, dueDate: row.due_date })),
  });
});

router.get('/me/workspace', authMiddleware, (req, res) => {
  const staff = getLinkedStaff(req.user.id);
  if (!staff) return res.status(404).json({ error: 'Your login is not linked to an active staff profile.' });
  res.json(buildShiftWorkspace(staff));
});

router.patch('/me/clock', authMiddleware, (req, res) => {
  const staff = getLinkedStaff(req.user.id);
  if (!staff) return res.status(404).json({ error: 'Your login is not linked to an active staff profile.' });
  try {
    const shiftOverride = ['morning', 'evening'].includes(req.body?.shift) ? req.body.shift : '';
    const result = applyClockAction(staff, req.body?.action, req.body?.latitude, req.body?.longitude, shiftOverride);
    const updated = db.prepare('SELECT * FROM staff WHERE id = ?').get(staff.id);
    const now = new Date().toISOString();
    db.prepare('INSERT INTO notifications (type, title, message, read, created_at, audience_role) VALUES (?, ?, ?, 0, ?, ?)')
      .run('info', result.action === 'clock_in' ? 'Staff clocked in' : 'Staff clocked out', `${staff.name} ${result.action === 'clock_in' ? 'clocked in' : 'clocked out'}.`, now, 'manager');
    broadcast('staff:updated', { staffId: staff.id, action: result.action, staff: mapStaff(updated) });
    res.json({ ...buildShiftWorkspace(updated), clockEvent: result });
  } catch (error) {
    res.status(400).json({ error: error.message || 'Unable to update attendance.' });
  }
});

router.patch('/me/tasks/:id', authMiddleware, (req, res) => {
  const staff = getLinkedStaff(req.user.id);
  if (!staff) return res.status(404).json({ error: 'Your login is not linked to an active staff profile.' });
  const task = db.prepare('SELECT id, task_type FROM staff_tasks WHERE id = ? AND staff_id = ?').get(req.params.id, staff.id);
  if (!task) return res.status(404).json({ error: 'Assigned task not found.' });
  const status = String(req.body?.status || '');
  const allowedStatuses = task.task_type === 'kanban' ? ['open', 'in_progress', 'blocked', 'completed'] : ['open', 'completed'];
  if (!allowedStatuses.includes(status)) return res.status(400).json({ error: 'That task status is not valid.' });
  const now = new Date().toISOString();
  db.prepare('UPDATE staff_tasks SET status = ?, completed_at = ?, updated_at = ? WHERE id = ?')
    .run(status, status === 'completed' ? now : null, now, task.id);
  broadcast('staff:updated', { staffId: staff.id, action: `self_task_${status}`, taskId: task.id });
  res.json({ ok: true, status });
});

router.patch('/attendance/:id', authMiddleware, requireRole('admin', 'manager'), (req, res) => {
  const entry = db.prepare("SELECT * FROM shift_logs WHERE id = ? AND attendance_source = 'clock'").get(req.params.id);
  if (!entry) return res.status(404).json({ error: 'Attendance entry not found.' });
  const startMinutes = timeMinutes(req.body?.startTime);
  const endMinutes = timeMinutes(req.body?.endTime);
  if (startMinutes == null || endMinutes == null) return res.status(400).json({ error: 'Enter valid clock-in and clock-out times.' });
  const startTime = `${String(Math.floor(startMinutes / 60)).padStart(2, '0')}:${String(startMinutes % 60).padStart(2, '0')}`;
  const endTime = `${String(Math.floor(endMinutes / 60)).padStart(2, '0')}:${String(endMinutes % 60).padStart(2, '0')}`;
  const metrics = attendanceMetrics(startTime, endTime, entry.scheduled_start_time, entry.scheduled_end_time);
  db.prepare(`UPDATE shift_logs SET start_time = ?, end_time = ?, hours_worked = ?, late_minutes = ?, overtime_minutes = ?, status = 'completed' WHERE id = ?`)
    .run(startTime, endTime, metrics.hours, metrics.late, metrics.overtime, entry.id);
  broadcast('staff:updated', { staffId: entry.staff_id, action: 'attendance_corrected', shiftLogId: entry.id });
  res.json({ ok: true, hours: metrics.hours, lateMinutes: metrics.late, overtimeMinutes: metrics.overtime });
});

router.get('/kanban', authMiddleware, requireRole('admin', 'executive', 'manager'), (req, res) => {
  const rows = db.prepare(`SELECT staff_tasks.*, staff.name AS staff_name, creator.name AS creator_name
    FROM staff_tasks
    INNER JOIN staff ON staff.id = staff_tasks.staff_id
    LEFT JOIN users creator ON creator.id = staff_tasks.created_by
    ORDER BY CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, due_date IS NULL, due_date ASC, staff_tasks.created_at DESC`).all();
  res.json(rows.map((row) => ({
    id: row.id, staffId: row.staff_id, staffName: row.staff_name, title: row.title,
    description: row.description || '', category: row.category || 'General', priority: row.priority || 'medium',
    status: row.status || 'open', dueDate: row.due_date, createdBy: row.creator_name || 'System',
    createdAt: row.created_at, updatedAt: row.updated_at || row.created_at,
  })));
});

router.post('/kanban', authMiddleware, requireRole('admin', 'executive', 'manager'), (req, res) => {
  const { staffId, title, description = '', category = 'General', priority = 'medium', dueDate = null } = req.body || {};
  const staff = db.prepare('SELECT id, name, user_id FROM staff WHERE id = ? AND status != ?').get(Number(staffId), 'removed');
  if (!staff || !String(title || '').trim()) return res.status(400).json({ error: 'Assignee and task title are required.' });
  const allowedPriorities = ['low', 'medium', 'high', 'urgent'];
  const resolvedPriority = allowedPriorities.includes(priority) ? priority : 'medium';
  const now = new Date().toISOString();
  const result = db.prepare(`INSERT INTO staff_tasks (staff_id, title, description, category, priority, task_type, task_payload, status, due_date, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'kanban', '{}', 'open', ?, ?, ?, ?)`).run(staff.id, String(title).trim(), String(description || '').trim(), String(category || 'General').trim(), resolvedPriority, dueDate || null, req.user.id, now, now);
  broadcast('staff:updated', { staffId: staff.id, action: 'kanban_created', taskId: result.lastInsertRowid });
  res.status(201).json({ id: result.lastInsertRowid });
});

router.patch('/kanban/:id', authMiddleware, requireRole('admin', 'executive', 'manager'), (req, res) => {
  const task = db.prepare('SELECT * FROM staff_tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found.' });
  const allowedStatuses = ['open', 'in_progress', 'blocked', 'completed'];
  const status = allowedStatuses.includes(req.body?.status) ? req.body.status : task.status;
  const priority = ['low', 'medium', 'high', 'urgent'].includes(req.body?.priority) ? req.body.priority : task.priority || 'medium';
  const now = new Date().toISOString();
  db.prepare(`UPDATE staff_tasks SET status = ?, priority = ?, title = COALESCE(?, title), description = COALESCE(?, description), category = COALESCE(?, category), due_date = ?, updated_at = ?, completed_at = ? WHERE id = ?`)
    .run(status, priority, req.body?.title || null, req.body?.description ?? null, req.body?.category || null, req.body?.dueDate ?? task.due_date, now, status === 'completed' ? now : null, req.params.id);
  broadcast('staff:updated', { staffId: task.staff_id, action: `kanban_${status}`, taskId: Number(req.params.id) });
  res.json({ ok: true, status });
});

router.delete('/kanban/:id', authMiddleware, requireRole('admin', 'executive', 'manager'), (req, res) => {
  const result = db.prepare("DELETE FROM staff_tasks WHERE id = ? AND task_type = 'kanban'").run(req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'Kanban task not found.' });
  broadcast('staff:updated', { action: 'kanban_deleted', taskId: Number(req.params.id) });
  res.json({ ok: true });
});

router.post('/tasks', authMiddleware, requireRole('admin', 'manager'), (req, res) => {
  const { staffId, title, dueDate } = req.body || {};
  const staff = db.prepare('SELECT id FROM staff WHERE id = ?').get(Number(staffId));
  if (!staff || !String(title || '').trim()) return res.status(400).json({ error: 'Staff member and task title are required.' });
  const createdAt = new Date().toISOString();
  const result = db.prepare("INSERT INTO staff_tasks (staff_id, title, task_type, task_payload, due_date, created_by, created_at) VALUES (?, ?, 'task', '{}', ?, ?, ?)").run(staff.id, String(title).trim(), dueDate || null, req.user.id, createdAt);
  const assignee = db.prepare('SELECT user_id FROM staff WHERE id = ?').get(staff.id);
  const notification = { type: 'info', title: 'New task assigned', message: `${String(title).trim()} was assigned to ${staff.name}.`, audienceUserId: assignee?.user_id || null };
  db.prepare('INSERT INTO notifications (type, title, message, read, created_at, audience_user_id) VALUES (?, ?, ?, 0, ?, ?)').run(notification.type, notification.title, notification.message, createdAt, notification.audienceUserId);
  broadcast('notification:created', notification);
  broadcast('staff:updated', { staffId: staff.id, action: 'task_assigned' });
  res.status(201).json(db.prepare('SELECT staff_tasks.*, staff.name AS staff_name FROM staff_tasks INNER JOIN staff ON staff.id = staff_tasks.staff_id WHERE staff_tasks.id = ?').get(result.lastInsertRowid));
});

router.patch('/tasks/:id', authMiddleware, requireRole('admin', 'manager'), (req, res) => {
  const task = db.prepare('SELECT id, staff_id, title, status FROM staff_tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found.' });
  const nextStatus = req.body?.status;
  const allowedStatus = ['open', 'completed', 'approved', 'rejected'];
  const resolvedStatus = allowedStatus.includes(nextStatus) ? nextStatus : 'open';
  const completedAt = ['completed', 'approved', 'rejected'].includes(resolvedStatus) ? new Date().toISOString() : null;
  db.prepare('UPDATE staff_tasks SET status = ?, completed_at = ? WHERE id = ?').run(resolvedStatus, completedAt, req.params.id);

  if (resolvedStatus === 'approved' || resolvedStatus === 'rejected') {
    const prefix = resolvedStatus === 'approved' ? 'approved' : 'rejected';
    const createdAt = new Date().toISOString();
    const notification = { type: 'info', title: `CRM action ${prefix}`, message: `${task.title} was ${prefix}.`, audienceRole: 'manager' };
    db.prepare('INSERT INTO notifications (type, title, message, read, created_at, audience_role) VALUES (?, ?, ?, 0, ?, ?)')
      .run(notification.type, notification.title, notification.message, createdAt, notification.audienceRole);
    broadcast('notification:created', notification);
  }

  broadcast('staff:updated', { staffId: task.staff_id, action: `task_${resolvedStatus}` });

  res.json({ ok: true, status: resolvedStatus });
});

router.post('/', authMiddleware, requireRole('admin'), async (req, res) => {
  const { name, role, shift, phone, avatar, username, email, password, pageAccess, morningStartTime, morningEndTime, eveningStartTime, eveningEndTime } = req.body;
  if (!name) return res.status(400).json({ error: 'Name required' });
  if (!password || String(password).length < 8) return res.status(400).json({ error: 'A password of at least 8 characters is required' });
  const resolvedRole = resolveRole(role);
  const pagePermissions = normalizePageAccess(pageAccess || getRolePageAccess({ role: resolvedRole.baseRole, pageAccess: [] }));
  const initials = avatar || name.split(' ').map((n) => n[0]).join('').slice(0, 2).toUpperCase();
  const accountName = String(username || name.toLowerCase().replace(/[^a-z0-9]+/g, '.').replace(/^\.|\.$/g, ''));
  const normalizedUsername = accountName.toLowerCase();
  const normalizedEmail = email?.trim().toLowerCase() || '';
  const existingUsername = normalizedEmail
    ? db.prepare('SELECT id FROM users WHERE username = ? OR email = ?').get(normalizedUsername, normalizedEmail)
    : db.prepare('SELECT id FROM users WHERE username = ?').get(normalizedUsername);
  if (existingUsername) return res.status(409).json({ error: 'That username or email is already in use' });
  const hashedPassword = await hashPin(password);
  const createRecords = db.transaction(() => {
    const userResult = db.prepare('INSERT INTO users (name, role, pin, avatar, username, email, password, page_access) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(name, resolvedRole.baseRole, '', initials, normalizedUsername, normalizedEmail, hashedPassword, JSON.stringify(pagePermissions));
    const result = db.prepare(`INSERT INTO staff
      (user_id, name, role, shift, status, avatar, phone, morning_start_time, morning_end_time, evening_start_time, evening_end_time)
      VALUES (?, ?, ?, ?, 'off-clock', ?, ?, ?, ?, ?, ?)`)
      .run(userResult.lastInsertRowid, name, resolvedRole.label, shift || 'Morning', initials, normalizeTanzanianPhone(phone), morningStartTime || null, morningEndTime || null, eveningStartTime || null, eveningEndTime || null);
    return { staffId: result.lastInsertRowid, userId: userResult.lastInsertRowid };
  });
  const { staffId } = createRecords();
  res.status(201).json(mapStaff(db.prepare('SELECT staff.*, users.username, users.email FROM staff LEFT JOIN users ON users.id = staff.user_id WHERE staff.id = ?').get(staffId)));
});

router.put('/:id', authMiddleware, requireRole('admin'), (req, res) => {
  const existing = db.prepare('SELECT * FROM staff WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Staff not found' });
  const { name, role, shift, status, clockIn, phone, avatar, pageAccess, morningStartTime, morningEndTime, eveningStartTime, eveningEndTime } = req.body;
  const resolvedRole = role ? resolveRole(role) : resolveRole(existing.role);
  const nextPageAccess = pageAccess !== undefined
    ? normalizePageAccess(pageAccess)
    : getRolePageAccess({ role: resolvedRole.baseRole, pageAccess: [] });
  db.prepare(
    `UPDATE staff SET name = ?, role = ?, shift = ?, status = ?, clock_in = ?, phone = ?, avatar = ?,
      morning_start_time = ?, morning_end_time = ?, evening_start_time = ?, evening_end_time = ? WHERE id = ?`
  ).run(
    name ?? existing.name,
    resolvedRole.label,
    shift ?? existing.shift,
    status ?? existing.status,
    clockIn !== undefined ? clockIn : existing.clock_in,
    normalizeTanzanianPhone(phone ?? existing.phone),
    avatar ?? existing.avatar,
    morningStartTime ?? existing.morning_start_time,
    morningEndTime ?? existing.morning_end_time,
    eveningStartTime ?? existing.evening_start_time,
    eveningEndTime ?? existing.evening_end_time,
    req.params.id
  );
  if (existing.user_id) {
    db.prepare('UPDATE users SET name = ?, role = ?, avatar = ?, page_access = ? WHERE id = ?')
      .run(name ?? existing.name, resolvedRole.baseRole, avatar ?? existing.avatar, JSON.stringify(nextPageAccess), existing.user_id);
  }
  const updatedStaff = mapStaff(db.prepare('SELECT staff.*, users.username, users.email, users.page_access FROM staff LEFT JOIN users ON users.id = staff.user_id WHERE staff.id = ?').get(req.params.id));
  broadcast('staff:updated', { staffId: existing.id, userId: existing.user_id, action: 'staff_updated' });
  res.json(updatedStaff);
});

router.delete('/:id', authMiddleware, requireRole('admin'), (req, res) => {
  const staff = db.prepare('SELECT id, user_id FROM staff WHERE id = ?').get(req.params.id);
  if (!staff) return res.status(404).json({ error: 'Staff not found' });
  db.prepare('DELETE FROM shift_logs WHERE staff_id = ?').run(staff.id);
  db.prepare('DELETE FROM staff_tasks WHERE staff_id = ?').run(staff.id);
  db.prepare('DELETE FROM payroll_records WHERE staff_id = ?').run(staff.id);
  db.prepare('DELETE FROM staff WHERE id = ?').run(staff.id);
  if (staff.user_id) {
    db.prepare('DELETE FROM notifications WHERE audience_user_id = ?').run(staff.user_id);
    db.prepare('DELETE FROM users WHERE id = ?').run(staff.user_id);
  }
  broadcast('staff:updated', { staffId: staff.id, userId: staff.user_id, action: 'staff_removed' });
  res.json({ ok: true });
});

router.patch('/:id/credentials', authMiddleware, requireRole('admin'), async (req, res) => {
  const staff = db.prepare('SELECT user_id, name FROM staff WHERE id = ?').get(req.params.id);
  if (!staff) return res.status(404).json({ error: 'Staff not found' });
  const { username, email, password } = req.body;
  if (password && String(password).length < 8) return res.status(400).json({ error: 'A password of at least 8 characters is required' });
  const user = staff.user_id ? db.prepare('SELECT id FROM users WHERE id = ?').get(staff.user_id) : db.prepare('SELECT id FROM users WHERE name = ?').get(staff.name);
  if (!user) return res.status(404).json({ error: 'Login account not found' });
  const updates = { username: username?.trim().toLowerCase(), email: email?.trim().toLowerCase(), password: password ? await hashPin(password) : undefined };
  db.prepare('UPDATE users SET username = COALESCE(?, username), email = COALESCE(?, email), password = COALESCE(?, password) WHERE id = ?').run(updates.username || null, updates.email || null, updates.password || null, user.id);
  db.prepare('UPDATE staff SET user_id = ? WHERE id = ?').run(user.id, req.params.id);
  res.json({ ok: true });
});

router.patch('/:id/clock', authMiddleware, requireRole('admin', 'manager'), (req, res) => {
  const existing = db.prepare('SELECT * FROM staff WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Staff not found' });
  const { action, latitude, longitude } = req.body;
  let result;
  try { result = applyClockAction(existing, action, latitude, longitude); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  const staffRecord = mapStaff(db.prepare('SELECT staff.*, users.username, users.email FROM staff LEFT JOIN users ON users.id = staff.user_id WHERE staff.id = ?').get(req.params.id));
  const notification = { type: 'info', title: result.action === 'clock_in' ? 'Staff clocked in' : 'Staff clocked out', message: `${staffRecord.name} ${result.action === 'clock_in' ? 'clocked in' : 'clocked out'}.`, audienceRole: 'manager' };
  db.prepare('INSERT INTO notifications (type, title, message, read, created_at, audience_role) VALUES (?, ?, ?, 0, ?, ?)').run(notification.type, notification.title, notification.message, new Date().toISOString(), notification.audienceRole);
  broadcast('notification:created', notification);
  broadcast('staff:updated', { staffId: staffRecord.id, action: result.action, staff: staffRecord });
  res.json({ ...staffRecord, clockEvent: result });
});

export default router;
