import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import db from '../db/database.js';
import { authMiddleware, requireRole } from '../middleware/auth.js';
import { broadcast } from '../ws.js';
import { deletionViewer, requireAdilaDeletion, recordDeletion } from '../utils/deletionPolicy.js';
import { restaurantDateBounds, restaurantTime } from '../utils/localTime.js';
import { inventoryStorageColumns } from '../utils/inventoryStorage.js';
import { getStockUnitConversionFactor } from '../../src/utils/stockUnits.js';
import { recordInventoryStockAlerts } from '../utils/inventoryStockAlerts.js';
import { recordInventoryMovement } from '../utils/inventoryMovements.js';
import { normalizeReceiptImage } from '../utils/receiptImage.js';

const router = Router();

const operationalChecklists = [
  {
    id: 'morning-kitchen', time: '07:00-09:30', title: 'Kitchen prep & sanitation', lead: 'Head Chef', tasks: [
      ['temperatures', 'Calibrate warmers and refrigerators; record temperature checks.'],
      ['bread-prep', 'Bake fresh White and Cheese & Herbs bread batches.'],
      ['ingredient-prep', 'Slice vegetables and prepare Chicken Tandoori, Steak, and Tuna fillings.'],
    ],
  },
  {
    id: 'foh-digital', time: '09:00-10:00', title: 'FOH & digital setup', lead: 'Shift Supervisor', tasks: [
      ['pos-float', 'Turn on POS and sync the register float.'],
      ['channels-nfc', 'Enable WhatsApp Business replies and test the NFC reader.'],
      ['counter-stock', 'Restock Jute Pouches and Seed Paper Coasters at the counter.'],
    ],
  },
  {
    id: 'lunch-rush', time: '11:30-14:30', title: 'Peak lunch rush', lead: 'Expeditor / Cashier', tasks: [
      ['wrap-quality', 'Check rapid wrap/roll assembly and tight foil wrapping.'],
      ['bread-upsell', 'Ask each customer for bread choice and offer Make It a Meal.'],
      ['delivery-dispatch', 'Dispatch Bolt drivers and log order completion in POS.'],
    ],
  },
  {
    id: 'midday-handover', time: '15:00-16:00', title: 'Mid-day handover', lead: 'Managers out / in', tasks: [
      ['stock-count', 'Count bread and meat stock.'],
      ['cash-reconcile', 'Reconcile cash float and mobile money transactions.'],
      ['handover-brief', 'Complete the handover sheet and brief the incoming team.'],
    ],
  },
  {
    id: 'evening-close', time: '17:00-22:00', title: 'Evening rush & close', lead: 'Closing Supervisor', tasks: [
      ['hourly-temperature', 'Manage the rush and complete hourly temperature checks.'],
      ['clean-assembly', 'Turn off ovens, deep clean assembly lines, and sanitize surfaces.'],
      ['final-reconcile', 'Reconcile cash/NFC and lock the premises securely.'],
    ],
  },
];

const checklistSettingsKey = 'operational_checklists';
const paymentCountChannels = ['cashFloat', 'cashSales', 'mobileMoney', 'nfc', 'card', 'bankTransfer', 'other'];
const shiftStorageCountColumns = [...inventoryStorageColumns, 'unassigned'];

function getOperationalChecklists() {
  const saved = db.prepare('SELECT value FROM settings WHERE key = ?').get(checklistSettingsKey)?.value;
  let source = operationalChecklists;
  try {
    const parsed = saved ? JSON.parse(saved) : null;
    if (Array.isArray(parsed)) source = parsed;
  } catch {
    source = operationalChecklists;
  }
  return source.map((phase) => ({
    ...phase,
    tasks: Array.isArray(phase.tasks)
      ? phase.tasks.map((task) => Array.isArray(task) ? { key: task[0], label: task[1] } : task)
        .filter((task) => typeof task?.key === 'string' && typeof task?.label === 'string')
      : [],
  }));
}

function saveOperationalChecklists(checklists) {
  db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(checklistSettingsKey, JSON.stringify(checklists));
}

function businessDate(value) {
  const date = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) return '';
  return date;
}

function parseJson(value, fallback) {
  try { return JSON.parse(value || ''); } catch { return fallback; }
}

const DEFAULT_HANDOVER_COUNTS = [
  { item: 'White Bread Rolls', unit: 'loaves', opening: '', added: '', closing: '', status: 'ok' },
  { item: 'Cheese & Herbs Rolls', unit: 'loaves', opening: '', added: '', closing: '', status: 'ok' },
  { item: 'Chicken Tandoori Prep', unit: 'kg', opening: '', added: '', closing: '', status: 'ok' },
  { item: 'House Steak Prep', unit: 'kg', opening: '', added: '', closing: '', status: 'ok' },
  { item: 'Jute Pouches & Coasters', unit: 'units', opening: '', added: '', closing: '', status: 'ok' },
  { item: 'NFC Loyalty Tags / Cards', unit: 'cards', opening: '', added: '', closing: '', status: 'ok' },
];

function inventoryCountStatus(staffCounts = []) {
  const counted = staffCounts.filter((count) => ['opening', 'closing'].some((field) => count[field] !== '' && count[field] != null));
  if (!counted.length) return 'not-counted';
  const comparable = counted.some((count) => ['opening', 'closing'].some((field) => {
    const expected = field === 'opening'
      ? count.openingExpectedQuantity ?? count.expectedQuantity
      : count.closingExpectedQuantity ?? count.expectedQuantity;
    return expected != null && count[field] !== '' && count[field] != null;
  }));
  if (!comparable) return 'unverified';
  const hasVariance = counted.some((count) => ['opening', 'closing'].some((field) => {
    if (count[field] === '' || count[field] == null) return false;
    const expected = field === 'opening'
      ? count.openingExpectedQuantity ?? count.expectedQuantity
      : count.closingExpectedQuantity ?? count.expectedQuantity;
    return expected != null && Math.abs(Number(count[field]) - Number(expected)) >= 1e-9;
  }));
  return hasVariance ? 'variance' : 'matches';
}

function normalizeShiftStorageCounts(storageCounts, conversionFactor = 1) {
  if (!storageCounts || typeof storageCounts !== 'object' || Array.isArray(storageCounts)) return null;
  const hasAnyCount = shiftStorageCountColumns.some((column) => storageCounts[column] != null && String(storageCounts[column]).trim() !== '');
  if (!hasAnyCount) return null;
  if (shiftStorageCountColumns.some((column) => storageCounts[column] == null || String(storageCounts[column]).trim() === '')) {
    throw new Error('Count every storage location, including Unassigned, or leave all storage counts blank.');
  }
  const normalized = {};
  for (const column of shiftStorageCountColumns) {
    const value = Number(storageCounts[column]) * conversionFactor;
    if (!Number.isFinite(value) || value < 0) throw new Error('Storage counts need valid non-negative quantities.');
    normalized[column] = value;
  }
  return normalized;
}

function decorateInventoryCounts(counts, userId) {
  return counts.map((row) => {
    const staffCounts = Array.isArray(row.staffCounts) ? row.staffCounts : [];
    const latestCount = [...staffCounts].sort((left, right) => String(left.countedAt || '').localeCompare(String(right.countedAt || ''))).at(-1);
    const latestCountField = latestCount?.closing !== '' && latestCount?.closing != null ? 'closing' : 'opening';
    const latestExpectedQuantity = latestCountField === 'closing'
      ? latestCount?.closingExpectedQuantity ?? latestCount?.expectedQuantity
      : latestCount?.openingExpectedQuantity ?? latestCount?.expectedQuantity;
    return {
      ...row,
      staffCounts,
      currentStaffCount: staffCounts.find((count) => String(count.userId) === String(userId)) || null,
      expectedQuantity: latestExpectedQuantity ?? null,
      variance: latestExpectedQuantity == null || latestCount?.[latestCountField] === '' || latestCount?.[latestCountField] == null
        ? null
        : Number(latestCount[latestCountField]) - Number(latestExpectedQuantity),
      confirmationStatus: inventoryCountStatus(staffCounts),
    };
  });
}

function sameInventoryCountItem(left, right) {
  if (left.inventoryId && right.inventoryId) return Number(left.inventoryId) === Number(right.inventoryId);
  return String(left.item || '').trim().toLowerCase() === String(right.item || '').trim().toLowerCase()
    && String(left.unit || 'units').trim().toLowerCase() === String(right.unit || 'units').trim().toLowerCase();
}

function getShiftTransactionTotals(date, shift) {
  const { start, end } = restaurantDateBounds(date);
  const staffUsers = shift === 'full_day'
    ? db.prepare(`SELECT user_id FROM staff
      WHERE user_id IS NOT NULL AND status != 'removed'
        AND (lower(shift) LIKE '%full%day%' OR lower(shift) LIKE '%all%day%' OR lower(shift) LIKE '%whole%day%')`).all().map((row) => row.user_id)
    : db.prepare(`SELECT user_id FROM staff
      WHERE user_id IS NOT NULL AND status != 'removed' AND lower(shift) LIKE ?`)
      .all(shift === 'evening' ? '%evening%' : '%morning%').map((row) => row.user_id);
  const totals = { cashSales: 0, mobileMoney: 0, nfc: 0, card: 0, bankTransfer: 0, other: 0 };
  if (!staffUsers.length) return totals;
  const placeholders = staffUsers.map(() => '?').join(',');
  const tenderRows = db.prepare(`SELECT lower(p.payment_method) AS method, SUM(p.amount) AS amount
    FROM payments p
    JOIN orders o ON o.id = p.order_id
    WHERE COALESCE(p.paid_at, p.created_at) >= ? AND COALESCE(p.paid_at, p.created_at) < ?
      AND p.status IN ('paid', 'completed') AND o.status != 'cancelled'
      AND COALESCE(o.staff_id, p.received_by_user_id) IN (${placeholders})
    GROUP BY lower(p.payment_method)
    UNION ALL
    SELECT lower(o.payment_method) AS method, SUM(o.total) AS amount
    FROM orders o
    WHERE COALESCE(o.paid_at, o.created_at) >= ? AND COALESCE(o.paid_at, o.created_at) < ?
      AND o.status != 'cancelled' AND o.payment_status IN ('paid', 'completed')
      AND o.staff_id IN (${placeholders})
      AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id)
    GROUP BY lower(o.payment_method)`)
    .all(start, end, ...staffUsers, start, end, ...staffUsers);
  for (const row of tenderRows) {
    const method = String(row.method || '').trim().toLowerCase();
    const key = method === 'cash' || method.startsWith('cash_')
      ? 'cashSales'
      : method === 'nfc'
        ? 'nfc'
        : /^(lipa_namba(?:_\d+)?|mobile|mobile_money|mpesa|m-pesa|mixx|tigopesa|airtel_money|halopesa)$/.test(method)
          ? 'mobileMoney'
          : method === 'card'
            ? 'card'
            : /^(bank|bank_transfer|banktransfer)$/.test(method)
              ? 'bankTransfer'
              : 'other';
    totals[key] += Number(row.amount || 0);
  }
  return totals;
}

function mergeTransactionExpectations(reconciliation, totals) {
  const merged = { ...reconciliation };
  for (const [key, expected] of Object.entries(totals)) {
    const row = { ...(merged[key] || { actual: '', notes: '' }) };
    row.expected = expected;
    row.expectedSource = 'transactions';
    merged[key] = row;
  }
  return merged;
}

function getShiftPaymentReconciliation(date, shift, reconciliation, totals, userId, includeStaffCounts = false) {
  const merged = mergeTransactionExpectations(reconciliation, totals);
  for (const channel of paymentCountChannels) {
    const row = { ...(merged[channel] || { expected: 0, actual: '', notes: '' }) };
    const entries = db.prepare(`SELECT c.user_id AS userId, u.name AS staffName,
        c.actual_amount AS actual, c.notes, c.submitted_at AS submittedAt
      FROM shift_payment_reconciliation_counts c
      LEFT JOIN users u ON u.id = c.user_id
      WHERE c.shift_date = ? AND c.shift = ? AND c.channel = ?
      ORDER BY c.submitted_at, c.user_id`).all(date, shift, channel);
    const ownEntry = entries.find((entry) => Number(entry.userId) === Number(userId));
    const allMatch = entries.length >= 2 && entries.every((entry) => Number(entry.actual) === Number(entries[0].actual));
    merged[channel] = {
      ...row,
      actual: ownEntry ? String(ownEntry.actual) : '',
      notes: ownEntry?.notes || '',
      staffCount: entries.length,
      countStatus: entries.length >= 2 ? (allMatch ? 'matched' : 'pending-discrepancy')
        : entries.length === 1 ? 'awaiting-second-staff' : 'awaiting-count',
      canSubmitCount: !ownEntry && entries.length < 2,
      countEntries: entries.length >= 2 || includeStaffCounts ? entries : [],
    };
  }
  return merged;
}

function monthBounds() {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
  return { start, end, period: start.slice(0, 7) };
}

router.get('/overview', authMiddleware, (_req, res) => {
  const { start, end, period } = monthBounds();
  const sales = db.prepare("SELECT COALESCE(SUM(total), 0) AS revenue, COUNT(*) AS orders FROM orders WHERE created_at >= ? AND created_at < ? AND status = 'completed' AND payment_status IN ('paid', 'completed')").get(start, end);
  const expenses = db.prepare("SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count FROM business_expenses WHERE expense_date >= ? AND expense_date < ? AND status NOT IN ('rejected', 'deleted')").get(start.slice(0, 10), end.slice(0, 10));
  const payroll = db.prepare('SELECT COALESCE(SUM(net_pay), 0) AS total FROM payroll_records WHERE pay_period = ?').get(period);
  const tax = db.prepare("SELECT COALESCE(SUM(tax), 0) AS total FROM orders WHERE created_at >= ? AND created_at < ? AND status = 'completed' AND payment_status IN ('paid', 'completed')").get(start, end);
  const lowStock = db.prepare('SELECT id, name, quantity, unit, threshold, supplier FROM inventory WHERE quantity <= threshold ORDER BY quantity ASC LIMIT 8').all();
  const cash = db.prepare("SELECT payment_method AS method, COALESCE(SUM(total), 0) AS amount, COUNT(*) AS count FROM orders WHERE created_at >= ? AND created_at < ? AND status = 'completed' AND payment_status IN ('paid', 'completed') AND payment_method IS NOT NULL GROUP BY payment_method ORDER BY amount DESC").all(start, end);
  const pendingExpenses = db.prepare("SELECT COUNT(*) AS count FROM business_expenses WHERE status = 'pending'").get();

  res.json({
    period,
    revenue: Number(sales.revenue || 0),
    orders: Number(sales.orders || 0),
    expenses: Number(expenses.total || 0),
    expenseCount: Number(expenses.count || 0),
    payroll: Number(payroll.total || 0),
    tax: Number(tax.total || 0),
    operatingProfit: Number(sales.revenue || 0) - Number(expenses.total || 0) - Number(payroll.total || 0),
    pendingExpenses: Number(pendingExpenses.count || 0),
    lowStock,
    cash,
  });
});

router.get('/checklists', authMiddleware, (req, res) => {
  const date = businessDate(req.query.date) || restaurantTime().date;
  const userId = Number(req.user.id);
  const checklists = getOperationalChecklists();
  const completedRows = db.prepare('SELECT * FROM operational_checklist_user_entries WHERE business_date = ? AND user_id = ?').all(date, userId);
  const completed = new Map(completedRows.map((row) => [`${row.phase}:${row.task_key}`, row]));
  const legacyRows = db.prepare(`SELECT * FROM operational_checklist_entries
    WHERE business_date = ? AND completed = 1 AND LOWER(TRIM(completed_by)) = LOWER(TRIM(?))`).all(date, req.user.name || req.user.username || '');
  legacyRows.forEach((row) => {
    const key = `${row.phase}:${row.task_key}`;
    if (!completed.has(key)) completed.set(key, row);
  });
  const activeTaskKeys = checklists.flatMap((phase) => phase.tasks.map((task) => task.key));
  const taskFilter = activeTaskKeys.length
    ? `AND entries.task_key IN (${activeTaskKeys.map(() => '?').join(', ')})`
    : 'AND 0';
  const teamProgress = ['admin', 'manager', 'executive'].includes(req.user.role)
    ? db.prepare(`SELECT users.id AS userId, staff.id AS staffId,
        COALESCE(users.role, staff.role) AS role, staff.name AS name,
        COALESCE(SUM(entries.completed), 0) AS completedTasks,
        COUNT(entries.id) AS touchedTasks,
        MAX(entries.updated_at) AS lastUpdated
      FROM staff
      LEFT JOIN users ON users.id = staff.user_id
      LEFT JOIN operational_checklist_user_entries entries
        ON entries.user_id = users.id AND entries.business_date = ? ${taskFilter}
      WHERE staff.status != 'removed'
      GROUP BY staff.id
      ORDER BY staff.name`).all(date, ...activeTaskKeys)
    : [];
  res.json({
    date,
    totalTasks: checklists.reduce((count, phase) => count + phase.tasks.length, 0),
    teamProgress,
    phases: checklists.map((phase) => ({
      id: phase.id,
      time: phase.time,
      title: phase.title,
      lead: phase.lead,
      tasks: phase.tasks.map(({ key, label }) => {
        const row = completed.get(`${phase.id}:${key}`);
        return { key, label, completed: Boolean(row?.completed), completedBy: row?.completed_by || '', completedAt: row?.completed_at || null };
      }),
    })),
  });
});

router.post('/checklists/tasks', authMiddleware, requireRole('admin', 'manager', 'executive'), (req, res) => {
  const phaseId = String(req.body?.phaseId || '');
  const label = String(req.body?.label || '').trim();
  const checklists = getOperationalChecklists();
  const phase = checklists.find((item) => item.id === phaseId);
  if (!phase) return res.status(404).json({ error: 'Checklist phase not found.' });
  if (!label || label.length > 240) return res.status(400).json({ error: 'Enter a checklist item under 240 characters.' });

  const task = { key: `custom-${randomUUID()}`, label };
  phase.tasks.push(task);
  saveOperationalChecklists(checklists);
  broadcast('business:updated', { type: 'checklist_definition_updated', phase: phase.id });
  res.status(201).json({ phaseId: phase.id, task });
});

router.put('/checklists/tasks/:taskKey', authMiddleware, requireRole('admin', 'manager', 'executive'), (req, res) => {
  const label = String(req.body?.label || '').trim();
  if (!label || label.length > 240) return res.status(400).json({ error: 'Enter a checklist item under 240 characters.' });
  const checklists = getOperationalChecklists();
  const phase = checklists.find((item) => item.tasks.some((task) => task.key === req.params.taskKey));
  if (!phase) return res.status(404).json({ error: 'Checklist item not found.' });
  const task = phase.tasks.find((item) => item.key === req.params.taskKey);
  task.label = label;
  saveOperationalChecklists(checklists);
  broadcast('business:updated', { type: 'checklist_definition_updated', phase: phase.id });
  res.json({ phaseId: phase.id, task });
});

router.delete('/checklists/tasks/:taskKey', authMiddleware, requireRole('admin', 'manager', 'executive'), (req, res) => {
  const checklists = getOperationalChecklists();
  const phase = checklists.find((item) => item.tasks.some((task) => task.key === req.params.taskKey));
  if (!phase) return res.status(404).json({ error: 'Checklist item not found.' });
  phase.tasks = phase.tasks.filter((task) => task.key !== req.params.taskKey);
  saveOperationalChecklists(checklists);
  broadcast('business:updated', { type: 'checklist_definition_updated', phase: phase.id });
  res.json({ ok: true });
});

router.put('/checklists/:date/:phase/:taskKey', authMiddleware, (req, res) => {
  const date = businessDate(req.params.date);
  const phase = getOperationalChecklists().find((item) => item.id === req.params.phase);
  if (!date || !phase || !phase.tasks.some((task) => task.key === req.params.taskKey)) return res.status(404).json({ error: 'Checklist task not found.' });
  if (typeof req.body?.completed !== 'boolean') return res.status(400).json({ error: 'A completion state is required.' });

  const completed = req.body.completed;
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO operational_checklist_user_entries (business_date, user_id, phase, task_key, completed, completed_by, completed_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(business_date, user_id, phase, task_key) DO UPDATE SET
      completed = excluded.completed, completed_by = excluded.completed_by, completed_at = excluded.completed_at, updated_at = excluded.updated_at`)
    .run(date, Number(req.user.id), phase.id, req.params.taskKey, completed ? 1 : 0, completed ? (req.user?.name || req.user?.username || 'Staff') : '', completed ? now : null, now);
  broadcast('business:updated', { type: 'checklist_updated', date, phase: phase.id });
  res.json({ date, phase: phase.id, taskKey: req.params.taskKey, completed, completedBy: completed ? (req.user?.name || req.user?.username || 'Staff') : '', completedAt: completed ? now : null });
});

router.get('/shift-handover', authMiddleware, (req, res) => {
  const date = businessDate(req.query.date) || restaurantTime().date;
  const shift = ['morning', 'evening', 'full_day'].includes(req.query.shift) ? req.query.shift : 'morning';
  const row = db.prepare('SELECT * FROM shift_handover_records WHERE shift_date = ? AND shift = ?').get(date, shift);
  const handover = row ? {
    ...row,
    reconciliation: parseJson(row.reconciliation_json, {}),
    inventoryCounts: parseJson(row.inventory_counts_json, []),
  } : {
    shift_date: date,
    shift,
    manager_out: '',
    manager_in: '',
    reconciliation: {
      cashFloat: { expected: 100000, actual: '' },
      cashSales: { expected: '', actual: '' },
      mobileMoney: { expected: '', actual: '' },
      nfc: { expected: '', actual: '' },
    },
    inventoryCounts: DEFAULT_HANDOVER_COUNTS.map((item) => ({ ...item })),
    notes: '',
  };
  const shiftTotals = getShiftTransactionTotals(date, shift);
  handover.reconciliation = getShiftPaymentReconciliation(
    date, shift, handover.reconciliation, shiftTotals, req.user.id,
    ['admin', 'executive', 'manager'].includes(String(req.user.role || '').toLowerCase())
  );
  handover.inventoryCounts = decorateInventoryCounts(handover.inventoryCounts, req.user.id);
  res.json(handover);
});

router.put('/shift-handover', authMiddleware, (req, res) => {
  const date = businessDate(req.body?.date);
  const shift = String(req.body?.shift || '').toLowerCase();
  if (!date || !['morning', 'evening', 'full_day'].includes(shift)) return res.status(400).json({ error: 'A valid date and shift are required.' });
  if (!req.body?.reconciliation || typeof req.body.reconciliation !== 'object' || !Array.isArray(req.body.inventoryCounts)) {
    return res.status(400).json({ error: 'Payment reconciliation and inventory counts are required.' });
  }

  const now = new Date().toISOString();
  const managerOut = String(req.body?.managerOut || '').trim();
  const managerIn = String(req.body?.managerIn || '').trim();
  const shiftTotals = getShiftTransactionTotals(date, shift);
  const submittedReconciliation = mergeTransactionExpectations(req.body.reconciliation, shiftTotals);
  const reconciliationData = { ...submittedReconciliation };
  const paymentCounts = [];
  for (const channel of paymentCountChannels) {
    const row = submittedReconciliation[channel] || {};
    const rawAmount = row.actual;
    if (rawAmount == null || String(rawAmount).trim() === '') {
      reconciliationData[channel] = { expected: row.expected ?? 0, expectedSource: row.expectedSource, actual: '', notes: '' };
      continue;
    }
    const amount = Number(rawAmount);
    if (!Number.isSafeInteger(amount) || amount < 0) {
      return res.status(400).json({ error: `Enter a valid non-negative whole TZS count for ${channel}.` });
    }
    paymentCounts.push({
      channel,
      amount,
      notes: String(row.notes || '').trim().slice(0, 500),
    });
    reconciliationData[channel] = { expected: row.expected ?? 0, expectedSource: row.expectedSource, actual: '', notes: '' };
  }
  const reconciliation = JSON.stringify(reconciliationData);
  const normalizedCounts = req.body.inventoryCounts.map((row) => {
    const normalizeQuantity = (value) => value === '' || value == null ? '' : Number(value);
    return {
      item: String(row?.item || '').trim(),
      unit: String(row?.unit || 'units').trim(),
      inventoryId: row?.inventoryId ? Number(row.inventoryId) : null,
      opening: normalizeQuantity(row?.opening),
      added: normalizeQuantity(row?.added),
      closing: normalizeQuantity(row?.closing),
      status: ['ok', 'restock', 'prep'].includes(row?.status) ? row.status : 'ok',
      storageCounts: row?.storageCounts && typeof row.storageCounts === 'object' && !Array.isArray(row.storageCounts)
        ? row.storageCounts
        : null,
      openingReason: String(row?.openingReason || '').trim().slice(0, 500),
      closingReason: String(row?.closingReason || '').trim().slice(0, 500),
    };
  });
  if (normalizedCounts.some((row) => [row.opening, row.added, row.closing].some((value) => value !== '' && (!Number.isFinite(value) || value < 0)))) {
    return res.status(400).json({ error: 'Stock counts need valid non-negative quantities.' });
  }
  const notes = String(req.body?.notes || '').trim();
  const updatedInventoryIds = [];
  const stockNotifications = [];
  try {
    const saveHandover = db.transaction(() => {
      const submittedAt = now;
      const insertPaymentCount = db.prepare(`INSERT INTO shift_payment_reconciliation_counts
        (shift_date, shift, channel, user_id, actual_amount, notes, submitted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`);
      paymentCounts.forEach((entry) => {
        const existingCount = db.prepare(`SELECT COUNT(*) AS count FROM shift_payment_reconciliation_counts
          WHERE shift_date = ? AND shift = ? AND channel = ?`).get(date, shift, entry.channel).count;
        const ownCount = db.prepare(`SELECT actual_amount AS actualAmount, notes FROM shift_payment_reconciliation_counts
          WHERE shift_date = ? AND shift = ? AND channel = ? AND user_id = ?`).get(date, shift, entry.channel, req.user.id);
        if (ownCount) {
          if (Number(ownCount.actualAmount) !== entry.amount || String(ownCount.notes || '') !== entry.notes) {
            throw Object.assign(new Error(`Your ${entry.channel} count has already been submitted and cannot be changed.`), { status: 409 });
          }
          return;
        }
        if (existingCount >= 2) {
          throw Object.assign(new Error(`Two staff members have already submitted the ${entry.channel} count.`), { status: 409 });
        }
        insertPaymentCount.run(date, shift, entry.channel, req.user.id, entry.amount, entry.notes, submittedAt);
      });
      const savedRecord = db.prepare('SELECT inventory_counts_json FROM shift_handover_records WHERE shift_date = ? AND shift = ?').get(date, shift);
      const existingCounts = savedRecord ? parseJson(savedRecord.inventory_counts_json, DEFAULT_HANDOVER_COUNTS) : DEFAULT_HANDOVER_COUNTS;
      const existingFor = (row) => existingCounts.find((existing) => sameInventoryCountItem(row, existing));
      const resolveInventoryItem = (row) => row.inventoryId
        ? db.prepare("SELECT * FROM inventory WHERE id = ? AND COALESCE(deleted_at, '') = ''").get(row.inventoryId)
        : db.prepare(`SELECT * FROM inventory WHERE lower(trim(name)) = lower(?) AND lower(trim(unit)) = lower(?)
          AND COALESCE(deleted_at, '') = '' ORDER BY id LIMIT 1`).get(row.item, row.unit);
      if (!['admin', 'manager', 'executive'].includes(req.user?.role)) {
        const keepsSubmittedCounts = existingCounts.every((existing) => {
          const remainsInShift = normalizedCounts.some((row) => sameInventoryCountItem(row, existing));
          return remainsInShift || !existing.staffCounts?.length;
        });
        const additionsAreInInventory = normalizedCounts.every((row) => existingFor(row) || resolveInventoryItem(row));
        if (!keepsSubmittedCounts || !additionsAreInInventory) {
          throw Object.assign(new Error('You can remove uncounted shift items, but cannot remove items with submitted staff counts.'), { status: 403 });
        }
      }
      const seenInventoryIds = new Set();
      for (const [index, row] of normalizedCounts.entries()) {
        const existing = existingFor(row);
        const item = resolveInventoryItem(row);
        if (!item && !existing && row.closing !== '') throw new Error(`Add “${row.item}” to inventory before reconciling its closing count.`);
        if (!item && !existing) throw Object.assign(new Error(`Select “${row.item}” from inventory before adding it to this shift.`), { status: 403 });
        if (!item) {
          const storageCounts = normalizeShiftStorageCounts(row.storageCounts);
          if (storageCounts) {
            const storageTotal = shiftStorageCountColumns.reduce((sum, column) => sum + storageCounts[column], 0);
            if (row.closing === '') row.closing = storageTotal;
            else if (Math.abs(row.closing - storageTotal) > 1e-9) {
              throw new Error(`${row.item} closing stock must equal the total of its storage location counts.`);
            }
          }
          const staffCounts = Array.isArray(existing.staffCounts) ? [...existing.staffCounts] : [];
          const staffCountIndex = staffCounts.findIndex((count) => String(count.userId) === String(req.user.id));
          const previousStaffCount = staffCountIndex >= 0 ? staffCounts[staffCountIndex] : null;
          const addedQuantity = row.added === '' ? Number(previousStaffCount?.appliedAdded || 0) : Number(row.added);
          const currentStaffCount = {
            userId: Number(req.user.id),
            staffName: req.user?.name || req.user?.username || 'Staff',
            opening: row.opening,
            openingExpectedQuantity: null,
            openingReason: row.openingReason,
            added: addedQuantity,
            appliedAdded: addedQuantity,
            closing: row.closing,
            closingExpectedQuantity: null,
            closingReason: row.closingReason,
            expectedQuantity: null,
            status: row.status,
            storageCounts,
            countedAt: now,
          };
          const hasCount = [row.opening, row.added, row.closing].some((value) => value !== '') || storageCounts !== null;
          if (hasCount) {
            if (staffCountIndex >= 0) staffCounts[staffCountIndex] = currentStaffCount;
            else staffCounts.push(currentStaffCount);
          }
          normalizedCounts[index] = {
            ...existing,
            ...row,
            inventoryId: null,
            expectedQuantity: null,
            added: addedQuantity,
            storageCounts,
            staffCounts,
          };
          continue;
        }
        const unitFactor = getStockUnitConversionFactor(row.unit, item.unit || row.unit);
        if (unitFactor === null) throw new Error(`${row.item} was counted in ${row.unit}, but inventory is measured in ${item.unit}. Use a compatible unit.`);
        for (const field of ['opening', 'added', 'closing']) {
          if (row[field] !== '') row[field] *= unitFactor;
        }
        row.storageCounts = normalizeShiftStorageCounts(row.storageCounts, unitFactor);
        if (row.storageCounts) {
          const storageTotal = shiftStorageCountColumns.reduce((sum, column) => sum + row.storageCounts[column], 0);
          if (row.closing === '') row.closing = storageTotal;
          else if (Math.abs(row.closing - storageTotal) > 1e-9) {
            throw new Error(`${row.item} closing stock must equal the total of its storage location counts.`);
          }
        }
        row.unit = item.unit || row.unit;
        if (seenInventoryIds.has(item.id)) throw new Error(`${row.item} appears more than once in this handover.`);
        seenInventoryIds.add(item.id);
        const savedItem = existing || {};
        const staffCounts = Array.isArray(savedItem.staffCounts) ? [...savedItem.staffCounts] : [];
        const staffCountIndex = staffCounts.findIndex((count) => String(count.userId) === String(req.user.id));
        const previousStaffCount = staffCountIndex >= 0 ? staffCounts[staffCountIndex] : null;
        const currentQuantity = Number(item.quantity || 0);
        const previousAppliedAdded = Number(previousStaffCount?.appliedAdded || 0);
        const addedQuantity = row.added === '' ? previousAppliedAdded : Number(row.added);
        const prepDelta = addedQuantity - previousAppliedAdded;
        const quantityAfterPrep = currentQuantity + prepDelta;
        const sameCount = (value, previousValue) => value !== '' && previousValue !== '' && Number(value) === Number(previousValue);
        const openingExpectedQuantity = row.opening === ''
          ? null
          : previousStaffCount && sameCount(row.opening, previousStaffCount.opening)
            ? previousStaffCount.openingExpectedQuantity ?? previousStaffCount.expectedQuantity ?? currentQuantity
            : currentQuantity;
        const closingExpectedQuantity = row.closing === ''
          ? null
          : previousStaffCount
            && sameCount(row.closing, previousStaffCount.closing)
            && sameCount(addedQuantity, Number(previousStaffCount.added || 0))
            ? previousStaffCount.closingExpectedQuantity ?? previousStaffCount.expectedQuantity ?? quantityAfterPrep
            : quantityAfterPrep;
        const openingVariance = openingExpectedQuantity == null ? 0 : Number(row.opening) - openingExpectedQuantity;
        const closingVariance = closingExpectedQuantity == null ? 0 : Number(row.closing) - closingExpectedQuantity;
        if (Math.abs(openingVariance) >= 1e-9 && !row.openingReason) {
          throw Object.assign(new Error(`Explain why ${row.item} opening count differs from live stock.`), { status: 400 });
        }
        if (Math.abs(closingVariance) >= 1e-9 && !row.closingReason) {
          throw Object.assign(new Error(`Explain why ${row.item} closing count differs from live stock.`), { status: 400 });
        }
        const expectedQuantity = closingExpectedQuantity ?? openingExpectedQuantity ?? currentQuantity;
        const currentStaffCount = {
          userId: Number(req.user.id),
          staffName: req.user?.name || req.user?.username || 'Staff',
          opening: row.opening,
          openingExpectedQuantity,
          openingReason: row.openingReason,
          added: addedQuantity,
          appliedAdded: addedQuantity,
          closing: row.closing,
          closingExpectedQuantity,
          closingReason: row.closingReason,
          expectedQuantity,
          status: row.status,
          storageCounts: row.storageCounts,
          countedAt: now,
        };
        const hasCount = [row.opening, row.added, row.closing].some((value) => value !== '') || row.storageCounts !== null;
        if (hasCount) {
          if (staffCountIndex >= 0) staffCounts[staffCountIndex] = currentStaffCount;
          else staffCounts.push(currentStaffCount);
        }
        const confirmationStatus = inventoryCountStatus(staffCounts);
        const notifyCountVariance = (title, message) => {
          for (const audience of [
            { audienceUserId: req.user.id, audienceRole: null },
            { audienceUserId: null, audienceRole: 'manager' },
          ]) {
            const alreadyNotified = db.prepare(`SELECT id FROM notifications
              WHERE title = ? AND message = ? AND read = 0 AND audience_user_id IS ?
                AND audience_role IS ? LIMIT 1`)
              .get(title, message, audience.audienceUserId, audience.audienceRole);
            if (alreadyNotified) continue;
            const result = db.prepare(`INSERT INTO notifications
              (type, title, message, read, created_at, audience_user_id, audience_role)
              VALUES ('warning', ?, ?, 0, ?, ?, ?)`)
              .run(title, message, now, audience.audienceUserId, audience.audienceRole);
            stockNotifications.push(db.prepare('SELECT * FROM notifications WHERE id = ?').get(result.lastInsertRowid));
          }
        };
        if (hasCount && Math.abs(openingVariance) >= 1e-9) {
          notifyCountVariance(
            `Opening stock variance: ${item.name}`,
            `${date} ${shift} shift: ${currentStaffCount.staffName} counted ${row.opening} ${item.unit}; live stock was ${openingExpectedQuantity} ${item.unit}. Reason: ${row.openingReason}`
          );
        }
        if (hasCount && Math.abs(closingVariance) >= 1e-9) {
          notifyCountVariance(
            `Closing stock variance: ${item.name}`,
            `${date} ${shift} shift: ${currentStaffCount.staffName} counted ${row.closing} ${item.unit}; live stock after prep was ${closingExpectedQuantity} ${item.unit}. Reason: ${row.closingReason}`
          );
        }
        const updatedRow = {
          ...savedItem,
          item: item.name,
          unit: item.unit || row.unit,
          inventoryId: item.id,
          expectedQuantity,
          staffCounts,
          opening: row.opening,
          added: addedQuantity,
          closing: row.closing,
          storageCounts: row.storageCounts,
          status: row.status,
        };
        if (Math.abs(prepDelta) >= 1e-9) {
          db.prepare('UPDATE inventory SET quantity = ? WHERE id = ?').run(quantityAfterPrep, item.id);
          updatedInventoryIds.push(item.id);
          recordInventoryMovement(db, {
            inventoryId: item.id,
            itemName: item.name,
            movementType: 'shift_prep_added',
            quantityBefore: currentQuantity,
            quantityAfter: quantityAfterPrep,
            unitBefore: item.unit,
            referenceType: 'shift_handover',
            referenceId: `${date}:${shift}:${req.user.id}`,
            note: `${shift} shift prep entry ${prepDelta > 0 ? 'added' : 'corrected by'} ${prepDelta > 0 ? '+' : ''}${prepDelta} ${item.unit}`,
            actor: req.user,
            createdAt: now,
          });
          stockNotifications.push(...recordInventoryStockAlerts(
            item,
            { ...item, quantity: quantityAfterPrep },
            `after the ${shift} shift prep entry`,
            now
          ));
        }
        if (hasCount) {
          const summarizeCount = (count) => count
            ? `opening ${count.opening === '' ? '—' : count.opening} (system ${count.openingExpectedQuantity ?? count.expectedQuantity ?? '—'}), prep ${count.added || 0}, closing ${count.closing === '' ? '—' : count.closing} (system ${count.closingExpectedQuantity ?? count.expectedQuantity ?? '—'}) ${item.unit || row.unit}; reasons: opening "${count.openingReason || ''}", closing "${count.closingReason || ''}"${count.storageCounts ? `, storage ${shiftStorageCountColumns.map((column) => `${column} ${count.storageCounts[column]}`).join(', ')}` : ''}`
            : 'not recorded';
          const changes = {
            shiftCount: {
              from: summarizeCount(previousStaffCount),
              to: `${date} ${shift}: ${summarizeCount(currentStaffCount)} (${confirmationStatus})`,
            },
          };
          if (Math.abs(prepDelta) >= 1e-9) {
            changes.quantity = { from: currentQuantity, to: quantityAfterPrep };
            changes.reason = {
              from: previousAppliedAdded,
              to: `${addedQuantity} prep added (${prepDelta > 0 ? '+' : ''}${prepDelta} ${item.unit})`,
            };
          }
          if (Math.abs(openingVariance) >= 1e-9) {
            changes.openingVariance = { expected: openingExpectedQuantity, counted: row.opening, reason: row.openingReason };
          }
          if (Math.abs(closingVariance) >= 1e-9) {
            changes.closingVariance = { expected: closingExpectedQuantity, counted: row.closing, reason: row.closingReason };
          }
          db.prepare(`INSERT INTO inventory_audit
            (inventory_id, action, changed_by_id, changed_by_name, changed_by_role, changes, created_at)
            VALUES (?, 'updated', ?, ?, ?, ?, ?)`).run(
            item.id,
            req.user?.id ?? null,
            currentStaffCount.staffName,
            req.user?.role || 'staff',
            JSON.stringify(changes),
            now
          );
        }
        normalizedCounts[index] = updatedRow;
      }
      db.prepare(`INSERT INTO shift_handover_records
        (shift_date, shift, manager_out, manager_in, reconciliation_json, inventory_counts_json, notes, created_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(shift_date, shift) DO UPDATE SET
          manager_out = excluded.manager_out, manager_in = excluded.manager_in,
          reconciliation_json = excluded.reconciliation_json, inventory_counts_json = excluded.inventory_counts_json,
          notes = excluded.notes, created_by = excluded.created_by, updated_at = excluded.updated_at`)
        .run(date, shift, managerOut, managerIn, reconciliation, JSON.stringify(normalizedCounts), notes, req.user?.name || req.user?.username || 'Staff', now, now);
    });
    saveHandover();
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message || 'Shift handover could not be saved.' });
  }
  broadcast('business:updated', { type: 'shift_handover_saved', date, shift });
  if (updatedInventoryIds.length) broadcast('inventory:updated', { action: 'shift-prep-added', items: updatedInventoryIds });
  stockNotifications.forEach((notification) => broadcast('notification:created', notification));
  const reconciledCounts = getShiftPaymentReconciliation(date, shift, reconciliationData, shiftTotals, req.user.id);
  res.json({ date, shift, managerOut, managerIn, reconciliation: reconciledCounts, inventoryCounts: decorateInventoryCounts(normalizedCounts, req.user.id), notes, updatedAt: now, updatedInventoryItems: updatedInventoryIds.length });
});

router.get('/expenses', authMiddleware, (_req, res) => {
  res.json(db.prepare(`SELECT id, expense_date, category, description, supplier, amount, payment_method, status, receipt_ref,
    receipt_image IS NOT NULL AND receipt_image <> '' AS has_receipt_image, created_by, created_at
    FROM business_expenses ORDER BY expense_date DESC, id DESC LIMIT 100`).all());
});

router.get('/expenses/:id/receipt-image', authMiddleware, (req, res) => {
  const expense = db.prepare('SELECT receipt_image FROM business_expenses WHERE id = ?').get(req.params.id);
  if (!expense) return res.status(404).json({ error: 'Expense not found.' });
  if (!expense.receipt_image) return res.status(404).json({ error: 'No receipt photo is attached to this expense.' });
  res.set('Cache-Control', 'private, no-store');
  res.json({ receiptImage: expense.receipt_image });
});

router.get('/deletion-audit', authMiddleware, deletionViewer, (req, res) => {
  const rows = db.prepare('SELECT * FROM deletion_audit ORDER BY deleted_at DESC LIMIT 500').all();
  res.json(rows.map((row) => ({ ...row, deletedSnapshot: JSON.parse(row.deleted_snapshot || '{}') })));
});

router.post('/expenses', authMiddleware, (req, res) => {
  const { expenseDate, category, description, supplier, amount, paymentMethod, receiptRef, receiptImage } = req.body || {};
  if (!expenseDate || !category || !description || !Number(amount) || Number(amount) < 0) {
    return res.status(400).json({ error: 'Date, category, description, and a positive amount are required.' });
  }
  let normalizedReceiptImage;
  try {
    normalizedReceiptImage = normalizeReceiptImage(receiptImage);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  const result = db.prepare(`INSERT INTO business_expenses
    (expense_date, category, description, supplier, amount, payment_method, status, receipt_ref, receipt_image, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`).run(
    expenseDate, category, description, supplier || null, Number(amount), paymentMethod || 'bank', receiptRef || null,
    normalizedReceiptImage, req.user?.name || 'Admin', new Date().toISOString()
  );
  const expense = db.prepare(`SELECT id, expense_date, category, description, supplier, amount, payment_method, status, receipt_ref,
    receipt_image IS NOT NULL AND receipt_image <> '' AS has_receipt_image, created_by, created_at
    FROM business_expenses WHERE id = ?`).get(result.lastInsertRowid);
  broadcast('business:updated', { type: 'expense_created' });
  res.status(201).json(expense);
});

router.put('/expenses/:id', authMiddleware, requireRole('admin', 'manager', 'executive'), (req, res) => {
  const { expenseDate, category, description, supplier, amount, paymentMethod, receiptRef, receiptImage } = req.body || {};
  if (!expenseDate || !category || !description || !Number(amount) || Number(amount) < 0) {
    return res.status(400).json({ error: 'Date, category, description, and a positive amount are required.' });
  }
  let normalizedReceiptImage;
  try {
    normalizedReceiptImage = normalizeReceiptImage(receiptImage);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  const result = db.prepare(`UPDATE business_expenses
    SET expense_date = ?, category = ?, description = ?, supplier = ?, amount = ?, payment_method = ?, receipt_ref = ?,
      status = CASE WHEN status = 'rejected' THEN 'pending' ELSE status END,
      receipt_image = CASE WHEN ? THEN ? ELSE receipt_image END
    WHERE id = ?`).run(
    expenseDate, category, description, supplier || null, Number(amount), paymentMethod || 'bank', receiptRef || null,
    receiptImage !== undefined ? 1 : 0, normalizedReceiptImage, req.params.id
  );
  if (!result.changes) return res.status(404).json({ error: 'Expense not found.' });
  broadcast('business:updated', { type: 'expense_updated' });
  res.json(db.prepare(`SELECT id, expense_date, category, description, supplier, amount, payment_method, status, receipt_ref,
    receipt_image IS NOT NULL AND receipt_image <> '' AS has_receipt_image, created_by, created_at
    FROM business_expenses WHERE id = ?`).get(req.params.id));
});

router.delete('/expenses/:id', authMiddleware, deletionViewer, requireAdilaDeletion, (req, res) => {
  const existing = db.prepare('SELECT * FROM business_expenses WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Expense not found.' });
  recordDeletion({ resourceType: 'business_expense', resourceId: existing.id, snapshot: existing, reason: req.body?.reason, user: req.user });
  db.prepare('DELETE FROM business_expenses WHERE id = ?').run(existing.id);
  broadcast('business:updated', { type: 'expense_deleted' });
  res.json({ ok: true, deleted: true, id: existing.id });
});

router.patch('/expenses/:id/status', authMiddleware, (req, res) => {
  const { status } = req.body || {};
  if (!['approved', 'rejected', 'pending'].includes(status)) return res.status(400).json({ error: 'Invalid expense status.' });
  db.prepare('UPDATE business_expenses SET status = ? WHERE id = ?').run(status, req.params.id);
  broadcast('business:updated', { type: 'expense_status' });
  res.json(db.prepare('SELECT * FROM business_expenses WHERE id = ?').get(req.params.id));
});

export default router;
