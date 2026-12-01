import { Router } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { readFileSync } from 'fs';
import { readFile } from 'fs/promises';
import { createRequire } from 'module';
import PDFDocument from 'pdfkit';
import ExcelJS from 'exceljs';
import { Document, HeadingLevel, ImageRun, Packer, Paragraph, Table, TableCell, TableRow, TextRun } from 'docx';
const require = createRequire(import.meta.url);
const PptxGenJS = require('pptxgenjs');
import db from '../db/database.js';
import { authMiddleware, requireRole } from '../middleware/auth.js';
import { calculateDailyStockSummary } from '../utils/dailyStockReport.js';
import { getOrders } from '../utils/orders.js';
import { restaurantDateBounds, restaurantTime } from '../utils/localTime.js';
import { settledSalesFilter } from '../utils/settledSales.js';
import { generateOfflineAgentReply, generateOperationsReport, generateStaffAssistantReply } from '../utils/gemini.js';
import { aiProvider, recordAiActivity } from '../utils/aiActivity.js';
import { broadcast } from '../ws.js';
import { getStockUnitConversionFactor } from '../../src/utils/stockUnits.js';

const router = Router();
const logoPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../public/wrap-roll-logo-lockup-transparent.png');

function parseJson(value, fallback) {
  try { return JSON.parse(value || ''); } catch { return fallback; }
}

router.get('/sales', authMiddleware, (req, res) => {
  res.json(getSeriesForRange('month'));
});

router.get('/recent-orders', authMiddleware, (req, res) => {
  const orders = db.prepare(`SELECT id, customer_name, order_type, dine_in_tab_id, payment_method, payment_status, status, total, created_at
    FROM orders
    WHERE ${settledSalesFilter()}
    ORDER BY created_at DESC LIMIT 5`).all();
  if (!orders.length) return res.json([]);

  const orderIds = orders.map((order) => order.id);
  const placeholders = orderIds.map(() => '?').join(', ');
  const items = db.prepare(`SELECT order_id, name, qty FROM order_items
    WHERE order_id IN (${placeholders}) ORDER BY rowid`).all(...orderIds);
  const payments = db.prepare(`SELECT DISTINCT order_id, payment_method FROM payments
    WHERE order_id IN (${placeholders}) AND status IN ('paid', 'completed')
      AND payment_method IS NOT NULL AND trim(payment_method) != ''
    ORDER BY order_id, payment_method`).all(...orderIds);
  const itemsByOrder = new Map(orderIds.map((id) => [id, []]));
  const paymentMethodsByOrder = new Map(orderIds.map((id) => [id, []]));
  for (const item of items) itemsByOrder.get(item.order_id).push({ name: item.name, qty: item.qty });
  for (const payment of payments) paymentMethodsByOrder.get(payment.order_id).push(payment.payment_method);

  res.json(orders.map((order) => ({
    id: order.id,
    customerName: order.customer_name,
    type: order.order_type === 'dine-in-postpay' || order.dine_in_tab_id ? 'dine-in' : order.order_type,
    paymentMethod: order.payment_method,
    paymentMethods: paymentMethodsByOrder.get(order.id),
    paymentStatus: order.payment_status,
    status: order.status,
    total: Number(order.total || 0),
    createdAt: order.created_at,
    items: itemsByOrder.get(order.id),
  })));
});

router.get('/customer-locations', authMiddleware, requireRole('admin', 'executive', 'manager'), (_req, res) => {
  const settings = Object.fromEntries(db.prepare(`SELECT key, value FROM settings
    WHERE key IN ('branch_location', 'roadside_pickup_latitude', 'roadside_pickup_longitude')`)
    .all().map(({ key, value }) => [key, value]));
  const restaurantLatitude = settings.roadside_pickup_latitude?.trim() ? Number(settings.roadside_pickup_latitude) : NaN;
  const restaurantLongitude = settings.roadside_pickup_longitude?.trim() ? Number(settings.roadside_pickup_longitude) : NaN;
  const restaurant = {
    label: settings.branch_location || 'Wrap & Roll restaurant',
    latitude: Number.isFinite(restaurantLatitude) && restaurantLatitude >= -90 && restaurantLatitude <= 90 ? restaurantLatitude : -6.7594617,
    longitude: Number.isFinite(restaurantLongitude) && restaurantLongitude >= -180 && restaurantLongitude <= 180 ? restaurantLongitude : 39.2517226,
  };
  const classifiedOrders = `WITH classified_orders AS (
    SELECT orders.id, orders.customer_id, orders.delivery_latitude, orders.delivery_longitude,
      CASE
        WHEN lower(orders.order_type) IN ('dine-in', 'dine-in-postpay') OR orders.dine_in_tab_id IS NOT NULL THEN 'dine-in'
        WHEN lower(orders.order_type) IN ('takeout', 'takeaway', 'pickup', 'pick-up', 'curbside')
          OR orders.fulfillment_mode = 'roadside_handoff' THEN 'takeout'
        ELSE 'delivery'
      END AS location_type,
      CASE WHEN orders.customer_id IS NOT NULL THEN 'customer:' || orders.customer_id ELSE 'order:' || orders.id END AS customer_key
    FROM orders
    WHERE ${settledSalesFilter()}
  )`;
  const totals = db.prepare(`${classifiedOrders}
    SELECT COUNT(*) AS orders,
      COUNT(DISTINCT customer_key) AS customers,
      SUM(CASE WHEN location_type = 'delivery' THEN 1 ELSE 0 END) AS deliveryOrders,
      COUNT(DISTINCT CASE WHEN location_type = 'delivery' THEN customer_key END) AS deliveryCustomers,
      SUM(CASE WHEN location_type = 'dine-in' THEN 1 ELSE 0 END) AS dineInOrders,
      COUNT(DISTINCT CASE WHEN location_type = 'dine-in' THEN customer_key END) AS dineInCustomers,
      SUM(CASE WHEN location_type = 'takeout' THEN 1 ELSE 0 END) AS takeoutOrders,
      COUNT(DISTINCT CASE WHEN location_type = 'takeout' THEN customer_key END) AS takeoutCustomers,
      SUM(CASE WHEN location_type = 'delivery' AND
        (delivery_latitude IS NULL OR delivery_longitude IS NULL
          OR delivery_latitude NOT BETWEEN -90 AND 90 OR delivery_longitude NOT BETWEEN -180 AND 180)
        THEN 1 ELSE 0 END) AS unmappedDeliveryOrders
    FROM classified_orders`).get();
  const locations = db.prepare(`${classifiedOrders}
    SELECT ROUND(delivery_latitude, 4) AS latitude, ROUND(delivery_longitude, 4) AS longitude,
      COUNT(*) AS orders, COUNT(DISTINCT customer_key) AS customers, 'delivery' AS type
    FROM classified_orders
    WHERE location_type = 'delivery'
      AND delivery_latitude BETWEEN -90 AND 90
      AND delivery_longitude BETWEEN -180 AND 180
    GROUP BY ROUND(delivery_latitude, 4), ROUND(delivery_longitude, 4)`).all();

  res.json({
    restaurant,
    totals: Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, Number(value || 0)])),
    locations,
  });
});

function buildRangeSeries(rows, formatLabel) {
  return rows.map((row) => ({
    label: formatLabel(row.label),
    revenue: Number(row.revenue ?? 0),
    orders: Number(row.orders ?? 0),
    profit: Number(row.profit ?? 0),
  }));
}

function getSeriesForRange(range) {
  const groups = new Map();
  const orders = getLiveOrders();
  const expenses = db.prepare("SELECT expense_date, amount FROM business_expenses WHERE status NOT IN ('rejected', 'deleted')").all();
  const payroll = db.prepare("SELECT pay_period, net_pay FROM payroll_records").all();

  const periodKey = (dateValue) => {
    const businessDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateValue))
      ? String(dateValue)
      : restaurantTime(new Date(dateValue)).date;
    const date = new Date(`${businessDate}T00:00:00Z`);
    if (range === 'day') return businessDate;
    if (range === 'week') {
      const start = new Date(date);
      const diff = (start.getUTCDay() + 6) % 7;
      start.setUTCDate(start.getUTCDate() - diff);
      return start.toISOString().slice(0, 10);
    }
    return businessDate.slice(0, 7);
  };

  for (const order of orders) {
    const key = periodKey(order.created_at);

    const current = groups.get(key) || { revenue: 0, orders: 0, profit: 0 };
    const revenue = Number(order.total || 0);
    current.revenue += revenue;
    current.orders += 1;
    groups.set(key, current);
  }

  for (const expense of expenses) {
    const key = periodKey(expense.expense_date);
    const current = groups.get(key) || { revenue: 0, orders: 0, profit: 0 };
    current.profit -= Number(expense.amount || 0);
    groups.set(key, current);
  }

  for (const salary of payroll) {
    const key = periodKey(`${salary.pay_period}-01`);
    const current = groups.get(key) || { revenue: 0, orders: 0, profit: 0 };
    current.profit -= Number(salary.net_pay || 0);
    groups.set(key, current);
  }

  for (const current of groups.values()) current.profit += current.revenue;

  const rows = [...groups.entries()].map(([label, data]) => ({ label, revenue: data.revenue, orders: data.orders, profit: data.profit }));
  rows.sort((a, b) => a.label.localeCompare(b.label));

  if (range === 'day') {
    return buildRangeSeries(rows.slice(-7), (label) => new Date(`${label}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }));
  }
  if (range === 'week') {
    return buildRangeSeries(rows.slice(-8), (label) => new Date(`${label}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }));
  }
  return buildRangeSeries(rows.slice(-12), (label) => new Date(`${label}-01T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', year: '2-digit' }));
}

function getLiveOrders() {
  return db.prepare(`SELECT created_at, total,
      CASE WHEN order_type = 'dine-in-postpay' OR dine_in_tab_id IS NOT NULL THEN 'dine-in' ELSE order_type END AS order_type,
      status
    FROM orders WHERE created_at IS NOT NULL AND ${settledSalesFilter()}`).all();
}

function getRecordedPaymentMethods(orderId, fallbackMethod, paymentStatus) {
  const methods = db.prepare(`SELECT DISTINCT payment_method FROM payments
    WHERE order_id = ? AND status IN ('paid', 'completed') AND payment_method IS NOT NULL AND trim(payment_method) != ''
    ORDER BY payment_method`).all(orderId).map((row) => row.payment_method);
  const paymentLabels = {
    cash: 'Cash',
    lipa_namba: 'Mobile money',
    mobile_money: 'Mobile money',
    mpesa: 'Mobile money',
    'm-pesa': 'Mobile money',
    card: 'Card',
    bank_transfer: 'Bank transfer',
    other: 'Other',
  };
  const formatMethod = (method) => paymentLabels[String(method).toLowerCase()] || String(method).replaceAll('_', ' ');
  if (methods.length) return methods.map(formatMethod).join(', ');
  if (fallbackMethod && String(fallbackMethod).toLowerCase() !== 'tab') return formatMethod(fallbackMethod);
  return ['paid', 'completed', 'partially_paid'].includes(String(paymentStatus || '').toLowerCase()) ? 'Payment recorded' : 'Unpaid';
}

function getCurrentPeriodRevenue(start, end) {
  return db.prepare(`SELECT COALESCE(SUM(total), 0) AS revenue, COUNT(*) AS orders FROM orders
    WHERE created_at >= ? AND created_at < ? AND ${settledSalesFilter()}`).get(start, end);
}

function addBusinessDays(date, offset) {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + offset)).toISOString().slice(0, 10);
}

function addBusinessMonths(date, offset) {
  const [year, month] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1 + offset, 1)).toISOString().slice(0, 10);
}

function getIngredientUsage(reportDate) {
  const fulfilledItems = db.prepare(`
    SELECT oi.name AS menuItem, oi.qty, oi.ingredients, o.order_type
    FROM order_items oi
    INNER JOIN orders o ON o.id = oi.order_id
    WHERE substr(o.fulfillment_effects_applied_at, 1, 10) = ?
  `).all(reportDate);
  const usage = new Map();
  const usageWarnings = new Map();

  for (const orderItem of fulfilledItems) {
    for (const ingredient of parseJson(orderItem.ingredients, [])) {
      if (!ingredient || typeof ingredient !== 'object') continue;
      if (ingredient.takeoutOnly && !['takeout', 'delivery'].includes(orderItem.order_type)) continue;
      const inventoryId = Number(ingredient.inventoryId ?? ingredient.inventory_id ?? ingredient.id ?? 0);
      const name = String(ingredient.inventoryName || ingredient.inventory_name || ingredient.name || ingredient.item || '').trim();
      const amount = Number(ingredient.quantity ?? ingredient.amount ?? 0) * Number(orderItem.qty || 0);
      if (!Number.isFinite(amount) || amount <= 0) continue;

      let inventoryItem = inventoryId ? db.prepare('SELECT id, name, unit FROM inventory WHERE id = ?').get(inventoryId) : null;
      if (!inventoryItem && name) {
        inventoryItem = db.prepare('SELECT id, name, unit FROM inventory WHERE lower(trim(name)) = lower(trim(?)) ORDER BY id DESC LIMIT 1').get(name);
      }
      if (!inventoryItem) continue;
      const conversionFactor = getStockUnitConversionFactor(ingredient.unit || inventoryItem.unit, inventoryItem.unit);
      if (conversionFactor === null) {
        const warningKey = `${inventoryItem.id}:${ingredient.unit || ''}:${inventoryItem.unit || ''}`;
        usageWarnings.set(warningKey, {
          inventoryId: inventoryItem.id,
          ingredient: inventoryItem.name,
          menuItem: orderItem.menuItem,
          recipeUnit: ingredient.unit || '',
          stockUnit: inventoryItem.unit || '',
        });
        continue;
      }
      const row = usage.get(inventoryItem.id) || { inventoryId: inventoryItem.id, ingredient: inventoryItem.name, unit: inventoryItem.unit || ingredient.unit || '', quantity: 0 };
      row.quantity += amount * conversionFactor;
      usage.set(inventoryItem.id, row);
    }
  }

  return {
    rows: [...usage.values()].sort((left, right) => left.ingredient.localeCompare(right.ingredient)),
    warnings: [...usageWarnings.values()].sort((left, right) => left.ingredient.localeCompare(right.ingredient)),
  };
}

function getOperationalSummaries(requestedDate = '') {
  const latestOrder = db.prepare(`SELECT created_at FROM orders
    WHERE created_at IS NOT NULL AND ${settledSalesFilter()}
    ORDER BY created_at DESC LIMIT 1`).get();
  const latestOrderDay = latestOrder ? restaurantTime(new Date(latestOrder.created_at)).date : '';
  const reportDate = /^\d{4}-\d{2}-\d{2}$/.test(requestedDate) ? requestedDate : (latestOrderDay || restaurantTime().date);
  const reportDateValue = new Date(`${reportDate}T00:00:00Z`);
  const { start: reportStart, end: reportEnd } = restaurantDateBounds(reportDate);
  const weekStart = new Date(reportDateValue);
  weekStart.setUTCDate(weekStart.getUTCDate() - 6);
  const weekStartValue = weekStart.toISOString().slice(0, 10);
  const pettyCash = db.prepare(`
    SELECT id, description AS item, amount AS total, payment_method AS paymentMethod, expense_date AS date, supplier AS remarks, created_by
    FROM business_expenses
    WHERE expense_date >= ? AND status NOT IN ('rejected', 'deleted')
      AND (LOWER(category) LIKE '%petty%' OR LOWER(payment_method) = 'cash')
    ORDER BY expense_date DESC, id DESC LIMIT 7
  `).all(weekStartValue);
  const dailySales = db.prepare(`
    SELECT oi.name AS item, oi.modifiers, SUM(oi.qty) AS quantity, SUM(oi.qty * oi.price) AS total,
      oi.price AS price, COALESCE(i.quantity, 0) AS closingStock,
      COALESCE(i.quantity, 0) + SUM(oi.qty) AS openingStock,
      GROUP_CONCAT(DISTINCT COALESCE(u.name, CASE WHEN o.order_source = 'website' THEN 'Website customer' ELSE 'POS till' END)) AS checkedBy
    FROM order_items oi
    INNER JOIN orders o ON o.id = oi.order_id
    LEFT JOIN users u ON u.id = o.staff_id
    LEFT JOIN inventory i ON LOWER(TRIM(i.name)) = LOWER(TRIM(oi.name))
    WHERE o.created_at >= ? AND o.created_at < ? AND ${settledSalesFilter('o.')}
    GROUP BY oi.name, oi.price, oi.modifiers, i.quantity
    ORDER BY total DESC
  `).all(reportStart, reportEnd);
  const savedPetty = db.prepare("SELECT payload, checked_by_name, approved_by_name FROM operational_summaries WHERE summary_type = 'petty_cash' AND report_date = ?").get(reportDate);
  const savedDaily = db.prepare("SELECT payload, checked_by_name, approved_by_name FROM operational_summaries WHERE summary_type = 'daily_sales' AND report_date = ?").get(reportDate);
  const savedStock = db.prepare("SELECT payload, checked_by_name, approved_by_name, checked_at, approved_at FROM operational_summaries WHERE summary_type = 'daily_stock' AND report_date = ?").get(reportDate);
  const parseSaved = (record) => { try { return record ? JSON.parse(record.payload || '{}') : null; } catch { return null; } };
  const pettyRows = parseSaved(savedPetty)?.rows;
  const stockRows = db.prepare("SELECT inventory_counts_json FROM shift_handover_records WHERE shift_date = ?").all(reportDate).flatMap((row) => parseJson(row.inventory_counts_json, []));
  const stockSummary = parseSaved(savedStock) || calculateDailyStockSummary(stockRows, { inventory: db.prepare('SELECT name, unit_cost FROM inventory WHERE deleted_at IS NULL').all() });
  const ingredientUsage = getIngredientUsage(reportDate);
  const liveDailyRows = dailySales.map((row, index) => {
    const modifiers = parseJson(row.modifiers, []).map((modifier) => typeof modifier === 'string' ? modifier : modifier.name).filter(Boolean);
    return {
      id: `${reportDate}-${index}`,
      date: reportDate,
      item: modifiers.length ? `${row.item} (${modifiers.join(', ')})` : row.item,
      quantity: Number(row.quantity || 0),
      openingStock: Number(row.openingStock || 0),
      closingStock: Number(row.closingStock || 0),
      price: Number(row.price || 0),
      difference: Number(row.openingStock || 0) - Number(row.closingStock || 0),
      total: Number(row.total || 0),
      checkedBy: row.checkedBy || 'System',
      remarks: 'Live order activity',
    };
  });
  const dailySalesGrossTotal = liveDailyRows.reduce((sum, row) => sum + Number(row.total || 0), 0);
  const dailySalesTotal = Number(getCurrentPeriodRevenue(reportStart, reportEnd).revenue || 0);
  const dailySalesAdjustmentsTotal = Number((dailySalesTotal - dailySalesGrossTotal).toFixed(2));
  const dailySalesRows = [...liveDailyRows];
  if (dailySalesAdjustmentsTotal !== 0) {
    dailySalesRows.push({
      id: `${reportDate}-order-adjustments`,
      date: reportDate,
      item: 'Order-level adjustments',
      quantity: 0,
      openingStock: 0,
      closingStock: 0,
      price: 0,
      difference: 0,
      total: dailySalesAdjustmentsTotal,
      checkedBy: 'System',
      remarks: 'Settled order totals less gross item-line sales',
    });
  }
  return {
    pettyCash: pettyRows || pettyCash.map((row, index) => ({ id: row.id, item: row.item, rate: Number(row.total || 0), quantity: 1, total: Number(row.total || 0), date: row.date, remarks: row.remarks || row.paymentMethod || 'Cash expense', checkedBy: row.created_by || 'System', rowNumber: index + 1 })),
    dailySales: dailySalesRows,
    ingredientUsage: ingredientUsage.rows,
    ingredientUsageWarnings: ingredientUsage.warnings,
    dailyStock: stockSummary,
    pettyCashTotal: (pettyRows || pettyCash).reduce((sum, row) => sum + (Number(row.total) || (Number(row.rate) || 0) * (Number(row.quantity) || 0)), 0),
    dailySalesTotal,
    dailySalesGrossTotal,
    dailySalesAdjustmentsTotal,
    reportDate,
    dailySalesSavedAt: savedDaily?.updated_at || null,
    dailySalesSavedBy: savedDaily?.checked_by_name || null,
    dailyStockSavedAt: savedStock?.checked_at || savedStock?.approved_at || null,
    dailyStockSavedBy: savedStock?.checked_by_name || null,
    dailyStockApprovedBy: savedStock?.approved_by_name || null,
    generatedAt: new Date().toISOString(),
  };
}

router.get('/operational-summary/:type/:date', authMiddleware, (req, res) => {
  if (!['petty_cash', 'daily_sales', 'daily_stock'].includes(req.params.type)) {
    return res.status(400).json({ error: 'Invalid summary type.' });
  }

  const row = db.prepare('SELECT * FROM operational_summaries WHERE summary_type = ? AND report_date = ?').get(req.params.type, req.params.date);
  const payload = row ? (() => { try { return JSON.parse(row.payload || '{}'); } catch { return {}; } })() : {};

  res.json({
    summaryType: req.params.type,
    reportDate: req.params.date,
    payload,
    checkedBy: row?.checked_by_name || null,
    checkedAt: row?.checked_at || null,
    approvedBy: row?.approved_by_name || null,
    approvedAt: row?.approved_at || null,
    updatedAt: row?.updated_at || null,
  });
});

router.put('/operational-summary/:type/:date', authMiddleware, (req, res) => {
  if (!['petty_cash', 'daily_sales', 'daily_stock'].includes(req.params.type)) return res.status(400).json({ error: 'Invalid summary type' });
  const payload = JSON.stringify(req.body?.payload || {});
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO operational_summaries (summary_type, report_date, payload, checked_by_id, checked_by_name, checked_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(summary_type, report_date) DO UPDATE SET payload = excluded.payload, checked_by_id = excluded.checked_by_id, checked_by_name = excluded.checked_by_name, checked_at = excluded.checked_at, updated_at = excluded.updated_at`)
    .run(req.params.type, req.params.date, payload, req.user.id, req.user.name, now, now);
  broadcast('business:updated', { type: 'operational_summary_saved', summaryType: req.params.type, reportDate: req.params.date });
  res.json({ ok: true, summaryType: req.params.type, reportDate: req.params.date, checkedBy: req.user.name, checkedAt: now });
});

router.patch('/operational-summary/:type/:date/approve', authMiddleware, requireRole('admin', 'executive', 'manager'), (req, res) => {
  const now = new Date().toISOString();
  const result = db.prepare('UPDATE operational_summaries SET approved_by_id = ?, approved_by_name = ?, approved_at = ?, updated_at = ? WHERE summary_type = ? AND report_date = ?').run(req.user.id, req.user.name, now, now, req.params.type, req.params.date);
  if (!result.changes) return res.status(404).json({ error: 'Save the summary before approving it.' });
  broadcast('business:updated', { type: 'operational_summary_approved', summaryType: req.params.type, reportDate: req.params.date });
  res.json({ ok: true, approvedBy: req.user.name, approvedAt: now });
});

router.get('/summary', authMiddleware, (req, res) => {
  const now = new Date();
  const businessDate = restaurantTime(now).date;
  const [year, month] = businessDate.split('-');
  const monthStartDate = `${year}-${month}-01`;
  const nextMonthStartDate = addBusinessMonths(monthStartDate, 1);
  const previousMonthStartDate = addBusinessMonths(monthStartDate, -1);
  const { start: todayStart, end: tomorrowStart } = restaurantDateBounds(businessDate);
  const { start: monthStart } = restaurantDateBounds(monthStartDate);
  const { start: nextMonthStart } = restaurantDateBounds(nextMonthStartDate);
  const { start: previousMonthStart } = restaurantDateBounds(previousMonthStartDate);
  const todayTotals = getCurrentPeriodRevenue(todayStart, tomorrowStart);
  const monthTotals = getCurrentPeriodRevenue(monthStart, nextMonthStart);
  const monthExpenses = Number(db.prepare("SELECT COALESCE(SUM(amount), 0) AS amount FROM business_expenses WHERE status NOT IN ('rejected', 'deleted') AND expense_date >= ? AND expense_date < ?").get(monthStartDate, nextMonthStartDate).amount || 0);
  const monthPayroll = Number(db.prepare("SELECT COALESCE(SUM(net_pay), 0) AS amount FROM payroll_records WHERE substr(pay_period, 1, 7) = ?").get(monthStartDate.slice(0, 7)).amount || 0);
  const activeOrders = getOrders({ status: 'pending,preparing,ready' });
  const todayOrders = getOrders({}).filter((o) => o.createdAt >= todayStart && o.createdAt < tomorrowStart);
  const summaryRanges = {
    day: getSeriesForRange('day'),
    week: getSeriesForRange('week'),
    month: getSeriesForRange('month'),
  };

  const todayRevenue = Number(todayTotals.revenue || 0);
  const avgOrder = todayOrders.length ? todayRevenue / todayOrders.length : 0;
  const yesterdayStart = restaurantDateBounds(addBusinessDays(businessDate, -1)).start;
  const yesterdayTotals = getCurrentPeriodRevenue(yesterdayStart, todayStart);
  const percentChange = (current, previous) => previous ? Number((((current - previous) / previous) * 100).toFixed(1)) : null;
  const allOrders = getLiveOrders();
  const channelMix = allOrders.reduce((mix, order) => {
    mix[order.order_type] = (mix[order.order_type] || 0) + 1;
    return mix;
  }, {});
  const channelTotal = Object.values(channelMix).reduce((sum, count) => sum + count, 0);
  const channelPercentages = Object.fromEntries(
    Object.entries(channelMix).map(([channel, count]) => [channel, channelTotal ? Math.round((count / channelTotal) * 100) : 0])
  );

  res.json({
    monthlyRevenue: Number(monthTotals.revenue || 0),
    monthlyProfit: Number(monthTotals.revenue || 0) - monthExpenses - monthPayroll,
    monthlyOrders: Number(monthTotals.orders || 0),
    todayRevenue: Number(todayTotals.revenue || 0),
    todayOrders: Number(todayTotals.orders || 0),
    avgOrderValue: avgOrder,
    activeKitchenOrders: activeOrders.length,
    pendingOrders: activeOrders.filter((o) => o.status === 'pending').length,
    preparingOrders: activeOrders.filter((o) => o.status === 'preparing').length,
    readyOrders: activeOrders.filter((o) => o.status === 'ready').length,
    channelMix,
    channelPercentages,
    changes: {
      todayRevenue: percentChange(todayRevenue, Number(yesterdayTotals.revenue || 0)),
      avgOrderValue: percentChange(avgOrder, yesterdayTotals.orders ? Number(yesterdayTotals.revenue || 0) / yesterdayTotals.orders : 0),
      monthlyRevenue: percentChange(Number(monthTotals.revenue || 0), Number(getCurrentPeriodRevenue(previousMonthStart, monthStart).revenue || 0)),
      activeKitchenOrders: null,
    },
    operational: getOperationalSummaries(req.query.date),
    ranges: summaryRanges,
  });
});

router.get('/categories', authMiddleware, (req, res) => {
  const rows = db.prepare(`
    SELECT mi.category, SUM(oi.price * oi.qty) as revenue
    FROM order_items oi
    INNER JOIN orders o ON o.id = oi.order_id AND ${settledSalesFilter('o.')}
    LEFT JOIN menu_items mi ON mi.id = oi.menu_item_id
    GROUP BY mi.category
    ORDER BY revenue DESC
  `).all();
  const total = rows.reduce((sum, row) => sum + row.revenue, 0);
  const labels = { wraps: 'Signature Wraps', rolls: 'Classic Rolls', sides: 'Sides', drinks: 'Drinks' };
  res.json(rows.map((row) => ({
    name: labels[row.category] || row.category || 'Other',
    value: total ? Math.round((row.revenue / total) * 100) : 0,
    revenue: row.revenue,
  })));
});

router.get('/reports', authMiddleware, (req, res) => {
  const salesData = getSeriesForRange('month');
  const totalRevenue = salesData.reduce((s, r) => s + r.revenue, 0);
  const daySeries = getSeriesForRange('day');
  const weekSeries = getSeriesForRange('week');
  const monthSeries = getSeriesForRange('month');
  const categoryRows = db.prepare(`
    SELECT mi.category, COALESCE(SUM(oi.price * oi.qty), 0) AS amount
    FROM order_items oi
    INNER JOIN orders o ON o.id = oi.order_id AND ${settledSalesFilter('o.')}
    LEFT JOIN menu_items mi ON mi.id = oi.menu_item_id
    GROUP BY mi.category
  `).all();
  const paymentRows = getSettledPaymentTotals();
  const expenseRows = db.prepare(`
    SELECT category, COALESCE(SUM(amount), 0) AS amount
    FROM business_expenses
    WHERE status NOT IN ('rejected', 'deleted')
    GROUP BY category
  `).all();
  const payrollTotal = Number(db.prepare('SELECT COALESCE(SUM(net_pay), 0) AS amount FROM payroll_records').get().amount || 0);
  const foodSales = categoryRows
    .filter((row) => !['drinks', 'beverages', 'coffee'].includes(String(row.category || '').toLowerCase()))
    .reduce((sum, row) => sum + Number(row.amount || 0), 0);
  const beverageSales = categoryRows
    .filter((row) => ['drinks', 'beverages', 'coffee'].includes(String(row.category || '').toLowerCase()))
    .reduce((sum, row) => sum + Number(row.amount || 0), 0);
  const costOfGoods = expenseRows
    .filter((row) => ['food supplies', 'inventory', 'cost of goods'].includes(String(row.category || '').toLowerCase()))
    .reduce((sum, row) => sum + Number(row.amount || 0), 0);
  const operatingExpenses = expenseRows
    .filter((row) => !['food supplies', 'inventory', 'cost of goods'].includes(String(row.category || '').toLowerCase()))
    .reduce((sum, row) => sum + Number(row.amount || 0), 0);
  const paymentTotal = paymentRows.reduce((sum, row) => sum + Number(row.amount || 0), 0);
  const totalExpenses = expenseRows.reduce((sum, row) => sum + Number(row.amount || 0), 0);
  const totalProfit = totalRevenue - totalExpenses - payrollTotal;
  const vatRate = Number(db.prepare("SELECT value FROM settings WHERE key = 'vat_rate'").get()?.value || 0);
  const taxLiability = totalRevenue * (vatRate / 100);
  const now = new Date();
  const currentMonth = now.toISOString().slice(0, 7);
  const previousMonthDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const previousMonth = previousMonthDate.toISOString().slice(0, 7);
  const periodRevenue = (month) => Number(db.prepare(`SELECT COALESCE(SUM(total), 0) AS amount FROM orders WHERE ${settledSalesFilter()} AND substr(created_at, 1, 7) = ?`).get(month).amount || 0);
  const periodExpenses = (month) => Number(db.prepare("SELECT COALESCE(SUM(amount), 0) AS amount FROM business_expenses WHERE status != 'rejected' AND substr(expense_date, 1, 7) = ?").get(month).amount || 0);
  const periodPayroll = (month) => Number(db.prepare("SELECT COALESCE(SUM(net_pay), 0) AS amount FROM payroll_records WHERE substr(pay_period, 1, 7) = ?").get(month).amount || 0);
  const currentPeriodRevenue = periodRevenue(currentMonth);
  const previousPeriodRevenue = periodRevenue(previousMonth);
  const discountTotals = db.prepare(`SELECT COALESCE(SUM(subtotal), 0) AS gross_sales,
      COALESCE(SUM(manual_discount_amount), 0) AS manual_discounts,
      COALESCE(SUM(offer_discount_amount), 0) AS offer_discounts
    FROM orders WHERE ${settledSalesFilter()}
      AND substr(created_at, 1, 7) = ?`).get(currentMonth);
  const refundsTotal = Number(db.prepare(`SELECT COALESCE(SUM(r.amount), 0) AS amount FROM refunds r
    JOIN orders o ON o.id = r.order_id WHERE r.status = 'processed'
      AND substr(r.processed_at, 1, 7) = ?`).get(currentMonth).amount || 0);
  const financialAdjustments = {
    period: currentMonth,
    grossSales: Number(discountTotals.gross_sales || 0),
    offerDiscounts: Number(discountTotals.offer_discounts || 0),
    manualDiscounts: Number(discountTotals.manual_discounts || 0),
    refunds: refundsTotal,
    netSales: currentPeriodRevenue - refundsTotal,
  };
  const currentPeriodProfit = currentPeriodRevenue - periodExpenses(currentMonth) - periodPayroll(currentMonth);
  const previousPeriodProfit = previousPeriodRevenue - periodExpenses(previousMonth) - periodPayroll(previousMonth);
  const changePercent = (current, previous) => previous ? Number((((current - previous) / previous) * 100).toFixed(1)) : null;
  const percentage = (amount, total = totalRevenue) => total ? `${((amount / total) * 100).toFixed(1)}%` : '0.0%';

  res.json({
    reportTypes: [
      { id: 'sales', label: 'Sales summary' },
      { id: 'pnl', label: 'Profit and loss' },
      { id: 'payments', label: 'Payment reconciliation' },
      { id: 'tax', label: 'VAT / tax summary' },
      { id: 'expenses', label: 'Operating expenses' },
      { id: 'payroll', label: 'Payroll and labor' },
      { id: 'inventory', label: 'Inventory valuation' },
      { id: 'orders', label: 'Order performance' },
      { id: 'discounts', label: 'Offer and manager discounts' },
      { id: 'refunds', label: 'Refunds and reversals' },
    ],
    exportFormats: [
      { id: 'csv', label: 'CSV' },
      { id: 'json', label: 'JSON' },
      { id: 'html', label: 'HTML / Print' },
      { id: 'pdf', label: 'PDF' },
      { id: 'xlsx', label: 'Excel' },
      { id: 'docx', label: 'Word' },
      { id: 'pptx', label: 'PowerPoint' },
    ],
    salesData,
    totalRevenue,
    financialAdjustments,
    totalProfit,
    profitMargin: totalRevenue ? ((totalProfit / totalRevenue) * 100).toFixed(1) : 0,
    taxRate: vatRate,
    taxLiability,
    financialChanges: { revenue: changePercent(currentPeriodRevenue, previousPeriodRevenue), profit: changePercent(currentPeriodProfit, previousPeriodProfit), margin: changePercent(currentPeriodRevenue ? (currentPeriodProfit / currentPeriodRevenue) * 100 : 0, previousPeriodRevenue ? (previousPeriodProfit / previousPeriodRevenue) * 100 : 0) },
    ranges: {
      day: daySeries,
      week: weekSeries,
      month: monthSeries,
    },
    paymentMethods: paymentRows.map((row) => ({
      method: row.method,
      amount: Number(row.amount || 0),
      pct: paymentTotal ? Math.round((Number(row.amount || 0) / paymentTotal) * 100) : 0,
    })),
    plRows: [
      { cat: 'Food Sales', amt: foodSales, pct: percentage(foodSales) },
      { cat: 'Beverage Sales', amt: beverageSales, pct: percentage(beverageSales) },
      { cat: 'Cost of Goods', amt: -costOfGoods, pct: percentage(costOfGoods) },
      { cat: 'Labor Costs', amt: -payrollTotal, pct: percentage(payrollTotal) },
      { cat: 'Operating Expenses', amt: -operatingExpenses, pct: percentage(operatingExpenses) },
    ],
  });
});

function getFinancialReport(type) {
  const sales = getSeriesForRange('month');
  const orders = db.prepare(`SELECT id, created_at, status, order_type, order_source, payment_method, payment_status, total FROM orders WHERE ${settledSalesFilter()} ORDER BY created_at DESC`).all();
  const revenue = orders.reduce((sum, order) => sum + Number(order.total || 0), 0);
  const vatRate = Number(db.prepare("SELECT value FROM settings WHERE key = 'vat_rate'").get()?.value || 0);
  const tax = revenue * (vatRate / 100);
  const expenses = db.prepare("SELECT expense_date, category, description, supplier, amount, payment_method, status FROM business_expenses WHERE status NOT IN ('rejected', 'deleted') ORDER BY expense_date DESC").all();
  const payroll = db.prepare('SELECT pay_period, staff_name, basic_pay, overtime, allowances, deductions, net_pay, status FROM payroll_records ORDER BY pay_period DESC').all();
  const inventory = db.prepare('SELECT name, sku, category, quantity, unit, unit_cost, quantity * unit_cost AS value, supplier, expiry_date FROM inventory ORDER BY value DESC').all();
  const payments = getSettledPaymentTotals();
  const orderPerformance = db.prepare(`SELECT status,
      CASE WHEN order_type = 'dine-in-postpay' OR dine_in_tab_id IS NOT NULL THEN 'dine-in' ELSE order_type END AS order_type,
      order_source, COUNT(*) AS orders, COALESCE(SUM(total), 0) AS revenue
    FROM orders GROUP BY status,
      CASE WHEN order_type = 'dine-in-postpay' OR dine_in_tab_id IS NOT NULL THEN 'dine-in' ELSE order_type END,
      order_source ORDER BY revenue DESC`).all();
  const expenseTotal = expenses.reduce((sum, item) => sum + Number(item.amount || 0), 0);
  const payrollTotal = payroll.reduce((sum, item) => sum + Number(item.net_pay || 0), 0);

  const reports = {
    sales: { title: 'Sales Summary', columns: ['period', 'revenue', 'orders', 'profit'], rows: sales.map((row) => ({ period: row.label, revenue: row.revenue, orders: row.orders, profit: row.profit })) },
    pnl: { title: 'Profit and Loss', columns: ['category', 'amount', 'percentage'], rows: [
      { category: 'Revenue', amount: revenue, percentage: 100 },
      { category: 'Operating expenses', amount: -expenseTotal, percentage: revenue ? (-expenseTotal / revenue) * 100 : 0 },
      { category: 'Payroll', amount: -payrollTotal, percentage: revenue ? (-payrollTotal / revenue) * 100 : 0 },
      { category: 'Net profit', amount: revenue - expenseTotal - payrollTotal, percentage: revenue ? ((revenue - expenseTotal - payrollTotal) / revenue) * 100 : 0 },
    ] },
    payments: { title: 'Payment Reconciliation', columns: ['method', 'orders', 'paid_orders', 'amount'], rows: payments },
    tax: { title: 'VAT and Tax Summary', columns: ['metric', 'amount'], rows: [
      { metric: 'Gross revenue', amount: revenue },
      { metric: 'VAT rate', amount: vatRate },
      { metric: 'VAT liability', amount: tax },
      { metric: 'Revenue excluding VAT', amount: revenue - tax },
    ] },
    expenses: { title: 'Operating Expenses', columns: ['expense_date', 'category', 'description', 'supplier', 'amount', 'payment_method', 'status'], rows: expenses },
    payroll: { title: 'Payroll and Labor', columns: ['pay_period', 'staff_name', 'basic_pay', 'overtime', 'allowances', 'deductions', 'net_pay', 'status'], rows: payroll },
    inventory: { title: 'Inventory Valuation', columns: ['name', 'sku', 'category', 'quantity', 'unit', 'unit_cost', 'value', 'supplier', 'expiry_date'], rows: inventory },
    orders: { title: 'Order Performance', columns: ['status', 'order_type', 'order_source', 'orders', 'revenue'], rows: orderPerformance },
    discounts: {
      title: 'Offer and Manager Discounts',
      columns: ['date', 'order', 'customer', 'subtotal', 'manual_discount', 'offer_discount', 'total_discount'],
      rows: db.prepare(`SELECT created_at AS date, COALESCE(order_number, id) AS 'order',
          COALESCE(customer_name, 'Walk-in guest') AS customer, subtotal,
          manual_discount_amount AS manual_discount, offer_discount_amount AS offer_discount,
          manual_discount_amount + offer_discount_amount AS total_discount
        FROM orders
        WHERE ${settledSalesFilter()}
          AND (manual_discount_amount > 0 OR offer_discount_amount > 0)
        ORDER BY created_at DESC`).all(),
    },
    refunds: {
      title: 'Refunds and Reversals',
      columns: ['requested_at', 'order', 'payment_reference', 'amount', 'reason', 'status', 'payout_method', 'payout_reference', 'processed_at'],
      rows: db.prepare(`SELECT r.requested_at, COALESCE(o.order_number, r.order_id) AS 'order',
          p.payment_reference, r.amount, r.reason, r.status, r.payout_method, r.payout_reference, r.processed_at
        FROM refunds r
        LEFT JOIN orders o ON o.id = r.order_id
        LEFT JOIN payments p ON p.id = r.payment_id
        ORDER BY r.requested_at DESC`).all(),
    },
  };
  return reports[type] || reports.sales;
}

function getSettledPaymentTotals() {
  return db.prepare(`
    WITH settled_tenders AS (
      SELECT p.order_id,
        CASE
          WHEN lower(p.payment_method) = 'cash' OR lower(p.payment_method) LIKE 'cash_%' THEN 'cash'
          WHEN lower(p.payment_method) LIKE 'lipa_namba%' OR lower(p.payment_method) IN
            ('mobile', 'mobile_money', 'mpesa', 'm-pesa', 'mixx', 'tigopesa', 'airtel_money', 'halopesa')
            THEN 'lipa_namba'
          ELSE lower(p.payment_method)
        END AS method,
        p.amount
      FROM payments p
      JOIN orders o ON o.id = p.order_id
      WHERE p.status IN ('paid', 'completed') AND o.status != 'cancelled'

      UNION ALL

      SELECT o.id AS order_id,
        CASE
          WHEN lower(o.payment_method) = 'cash' OR lower(o.payment_method) LIKE 'cash_%' THEN 'cash'
          WHEN lower(o.payment_method) LIKE 'lipa_namba%' OR lower(o.payment_method) IN
            ('mobile', 'mobile_money', 'mpesa', 'm-pesa', 'mixx', 'tigopesa', 'airtel_money', 'halopesa')
            THEN 'lipa_namba'
          ELSE lower(o.payment_method)
        END AS method,
        o.total AS amount
      FROM orders o
      WHERE o.status != 'cancelled'
        AND o.payment_status IN ('paid', 'completed')
        AND o.payment_method IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id)
    )
    SELECT method, COUNT(DISTINCT order_id) AS orders,
      COUNT(DISTINCT order_id) AS paid_orders, COALESCE(SUM(amount), 0) AS amount
    FROM settled_tenders
    WHERE method IS NOT NULL AND method != ''
    GROUP BY method
    ORDER BY amount DESC
  `).all();
}

router.get('/reports/data', authMiddleware, (req, res) => {
  const type = String(req.query.type || 'sales');
  const allowedTypes = ['sales', 'pnl', 'payments', 'tax', 'expenses', 'payroll', 'inventory', 'orders', 'discounts', 'refunds'];
  if (!allowedTypes.includes(type)) return res.status(400).json({ error: 'Unknown financial report type' });
  res.json(getFinancialReport(type));
});

router.get('/reports/compliance/data', authMiddleware, (req, res) => {
  const today = restaurantTime().date;
  const [currentYear, currentMonth] = today.split('-');
  const year = String(req.query.year || currentYear);
  const month = String(req.query.month || currentMonth);
  if (!/^\d{4}$/.test(year) || Number(year) < 2000 || Number(year) > 9998 || !/^(0[1-9]|1[0-2])$/.test(month)) {
    return res.status(400).json({ error: 'A valid report year and month are required.' });
  }

  const settledOrders = (start, end) => db.prepare(`
    SELECT orders.id, orders.order_number, orders.customer_name, orders.created_at, orders.total, orders.tax,
           orders.payment_method, orders.payment_status,
           (SELECT COALESCE(SUM(order_items.qty), 0) FROM order_items WHERE order_items.order_id = orders.id) AS item_count
    FROM orders
    WHERE orders.status = 'completed'
      AND orders.payment_status IN ('paid', 'completed')
      AND orders.created_at >= ? AND orders.created_at < ?
    ORDER BY orders.created_at DESC
  `).all(start, end);

  const dailySummary = (date, orders) => {
    const matching = orders.filter((order) => restaurantTime(new Date(order.created_at)).date === date);
    return {
      date,
      receipts: matching.length,
      gross: matching.reduce((sum, order) => sum + Number(order.total || 0), 0),
      orderTax: matching.reduce((sum, order) => sum + Number(order.tax || 0), 0),
    };
  };
  const summarize = (orders) => ({
    receipts: orders.length,
    gross: orders.reduce((sum, order) => sum + Number(order.total || 0), 0),
    orderTax: orders.reduce((sum, order) => sum + Number(order.tax || 0), 0),
  });

  const monthStartDate = `${year}-${month}-01`;
  const monthStart = restaurantDateBounds(monthStartDate).start;
  const nextMonthDate = new Date(Date.UTC(Number(year), Number(month), 1)).toISOString().slice(0, 10);
  const monthEnd = restaurantDateBounds(nextMonthDate).start;
  const monthOrders = settledOrders(monthStart, monthEnd);
  const monthLastDay = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
  const monthDays = year === currentYear && month === currentMonth
    ? new Date(`${today}T12:00:00Z`).getUTCDate()
    : monthLastDay;
  const monthRows = Array.from({ length: monthDays }, (_, index) => {
    const date = `${year}-${month}-${String(index + 1).padStart(2, '0')}`;
    return dailySummary(date, monthOrders);
  });

  const yearStart = restaurantDateBounds(`${year}-01-01`).start;
  const nextYearStart = restaurantDateBounds(`${String(Number(year) + 1).padStart(4, '0')}-01-01`).start;
  const yearOrders = settledOrders(yearStart, nextYearStart);
  const yearRows = Array.from({ length: 12 }, (_, index) => {
    const monthValue = String(index + 1).padStart(2, '0');
    const matching = yearOrders.filter((order) => restaurantTime(new Date(order.created_at)).date.startsWith(`${year}-${monthValue}-`));
    const distinctDays = new Set(matching.map((order) => restaurantTime(new Date(order.created_at)).date));
    return {
      month: `${year}-${monthValue}`,
      ...summarize(matching),
      daysWithSales: distinctDays.size,
    };
  });

  const dailyDates = Array.from({ length: 14 }, (_, index) => {
    const date = new Date(`${today}T12:00:00Z`);
    date.setUTCDate(date.getUTCDate() - (13 - index));
    return date.toISOString().slice(0, 10);
  });
  const dailyStart = restaurantDateBounds(dailyDates[0]).start;
  const dailyEnd = restaurantDateBounds(new Date(`${today}T12:00:00Z`).toISOString().slice(0, 10)).end;
  const dailyOrders = settledOrders(dailyStart, dailyEnd);

  const receipts = monthOrders.slice(0, 200).map((order) => ({
    id: order.order_number || order.id,
    orderId: order.id,
    customer: order.customer_name || '',
    date: order.created_at,
    items: Number(order.item_count || 0),
    gross: Number(order.total || 0),
    orderTax: Number(order.tax || 0),
    payment: order.payment_method || 'Not recorded',
    paymentStatus: order.payment_status || 'Not recorded',
    efdStatus: 'Not tracked',
  }));
  const auditRows = [
    ...db.prepare(`SELECT 'order:' || order_events.id AS id, event_type AS action, status AS result, occurred_at AS time,
                          COALESCE(users.name, 'System') AS user, COALESCE(users.role, 'system') AS userRole
                   FROM order_events LEFT JOIN users ON users.id = order_events.actor_user_id
                   ORDER BY order_events.occurred_at DESC LIMIT 100`).all(),
    ...db.prepare(`SELECT 'inventory:' || id AS id, 'Inventory ' || action AS action, action AS result, created_at AS time,
                          changed_by_name AS user, COALESCE(changed_by_role, 'unknown') AS userRole
                   FROM inventory_audit ORDER BY created_at DESC LIMIT 100`).all(),
    ...db.prepare(`SELECT 'deletion:' || deletion_audit.id AS id,
                          'Deleted ' || deletion_audit.resource_type AS action, 'Recorded' AS result,
                          deletion_audit.deleted_at AS time, deletion_audit.executed_by_name AS user,
                          COALESCE(users.role, 'unknown') AS userRole
                   FROM deletion_audit LEFT JOIN users ON users.id = deletion_audit.executed_by_id
                   ORDER BY deletion_audit.deleted_at DESC LIMIT 100`).all(),
  ].sort((left, right) => String(right.time).localeCompare(String(left.time))).slice(0, 100);
  res.json({
    today,
    month: `${year}-${month}`,
    year,
    todaySummary: dailySummary(today, dailyOrders),
    dailyRows: dailyDates.map((date) => dailySummary(date, dailyOrders)),
    monthSummary: summarize(monthOrders),
    monthRows,
    yearSummary: summarize(yearOrders),
    yearRows,
    receipts,
    auditRows,
    vatTracked: false,
    efdTracked: false,
  });
});

function csvValue(value) {
  const text = String(value ?? '');
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function reportHtml(report) {
  const logoData = readFileSync(logoPath).toString('base64');
  const headers = report.columns.map((column) => `<th>${column}</th>`).join('');
  const rows = report.rows.map((row) => `<tr>${report.columns.map((column) => `<td>${String(row[column] ?? '').replace(/[&<>]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[character]))}</td>`).join('')}</tr>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>${report.title}</title><style>body{font-family:Arial,sans-serif;padding:32px;color:#292522;background:#fffaf5}.brand{border-bottom:3px solid #b0003a;padding-bottom:18px;margin-bottom:24px}.brand img{width:190px;height:auto}h1{font-size:22px;margin:18px 0 6px}p{color:#777;font-size:12px}table{border-collapse:collapse;width:100%;background:#fff}th,td{border:1px solid #ead8d0;padding:8px;text-align:left;font-size:12px}th{background:#f8ece8;text-transform:uppercase;letter-spacing:.06em}</style></head><body><div class="brand"><img src="data:image/png;base64,${logoData}" alt="Wrap & Roll"><h1>${report.title}</h1><p>Generated ${new Date().toISOString()}</p></div><table><thead><tr>${headers}</tr></thead><tbody>${rows}</tbody></table></body></html>`;
}

function pdfBuffer(report) {
  return new Promise((resolve) => {
    const document = new PDFDocument({ margin: 40 });
    const chunks = [];
    document.on('data', (chunk) => chunks.push(chunk));
    document.on('end', () => resolve(Buffer.concat(chunks)));
    document.image(logoPath, 40, 35, { fit: [180, 50] });
    document.fontSize(20).text(report.title, 40, 105);
    document.fontSize(9).fillColor('#666666').text(`Generated ${new Date().toISOString()}`, 40, 130);
    let y = 165;
    document.fontSize(8).fillColor('#292522');
    const columnWidth = (document.page.width - 80) / Math.max(report.columns.length, 1);
    report.columns.forEach((column, index) => document.text(column, 40 + index * columnWidth, y, { width: columnWidth - 4 }));
    y += 18;
    report.rows.forEach((row) => {
      if (y > 750) { document.addPage(); y = 45; }
      report.columns.forEach((column, index) => document.text(String(row[column] ?? ''), 40 + index * columnWidth, y, { width: columnWidth - 4, ellipsis: true }));
      y += 16;
    });
    document.end();
  });
}

async function xlsxBuffer(report) {
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet('Report');
  const logoId = workbook.addImage({ filename: logoPath, extension: 'png' });
  worksheet.addImage(logoId, 'A1:C4');
  worksheet.getCell('A6').value = report.title;
  worksheet.getCell('A7').value = `Generated ${new Date().toISOString()}`;
  worksheet.addRow([]);
  worksheet.addRow(report.columns);
  report.rows.forEach((row) => worksheet.addRow(report.columns.map((column) => row[column] ?? '')));
  worksheet.getRow(9).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  worksheet.getRow(9).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFB0003A' } };
  worksheet.columns.forEach((column) => { column.width = 20; });
  return workbook.xlsx.writeBuffer();
}

async function docxBuffer(report) {
  const logo = await readFile(logoPath);
  const rows = [
    new TableRow({ children: report.columns.map((column) => new TableCell({ children: [new Paragraph({ children: [new TextRun({ text: column, bold: true })] })] })) }),
    ...report.rows.map((row) => new TableRow({ children: report.columns.map((column) => new TableCell({ children: [new Paragraph(String(row[column] ?? ''))] })) })),
  ];
  const document = new Document({ sections: [{ children: [
    new Paragraph({ children: [new ImageRun({ data: logo, transformation: { width: 180, height: 50 } })] }),
    new Paragraph({ text: report.title, heading: HeadingLevel.HEADING_1 }),
    new Paragraph(`Generated ${new Date().toISOString()}`),
    new Table({ rows }),
  ] }] });
  return Packer.toBuffer(document);
}

async function pptxBuffer(report) {
  const presentation = new PptxGenJS();
  presentation.layout = 'LAYOUT_WIDE';
  presentation.author = 'Wrap & Roll';
  const slide = presentation.addSlide();
  slide.background = { color: 'FFF9F4' };
  slide.addImage({ path: logoPath, x: 0.4, y: 0.25, w: 2.1, h: 0.55 });
  slide.addText(report.title, { x: 0.4, y: 1.05, w: 12, h: 0.4, fontFace: 'Arial', fontSize: 22, bold: true, color: '292522' });
  slide.addText(`Generated ${new Date().toISOString()}`, { x: 0.4, y: 1.48, w: 12, h: 0.2, fontFace: 'Arial', fontSize: 8, color: '777777' });
  const rows = [report.columns, ...report.rows.map((row) => report.columns.map((column) => String(row[column] ?? '')))];
  slide.addTable(rows, { x: 0.4, y: 1.9, w: 12.2, h: 4.8, fontFace: 'Arial', fontSize: 8, color: '292522', border: { type: 'solid', color: 'E4BDBD', pt: 0.5 }, fill: 'FFFFFF', bold: false, autoFit: false, rowH: 0.3 });
  return presentation.write({ outputType: 'nodebuffer' });
}

router.get('/reports/export', authMiddleware, async (req, res) => {
  const type = String(req.query.type || 'sales');
  const format = String(req.query.format || 'csv').toLowerCase();
  const allowedTypes = ['sales', 'pnl', 'payments', 'tax', 'expenses', 'payroll', 'inventory', 'orders', 'discounts', 'refunds'];
  const allowedFormats = ['csv', 'json', 'html', 'pdf', 'xlsx', 'docx', 'pptx'];
  if (!allowedTypes.includes(type)) return res.status(400).json({ error: 'Unknown financial report type' });
  if (!allowedFormats.includes(format)) return res.status(400).json({ error: 'Unsupported export format' });
  try {
    const report = getFinancialReport(type);
    const filename = `wrap-roll-${type}-report.${format}`;
    if (format === 'pdf' || format === 'xlsx' || format === 'docx' || format === 'pptx') {
      const generators = { pdf: pdfBuffer, xlsx: xlsxBuffer, docx: docxBuffer, pptx: pptxBuffer };
      const contentTypes = { pdf: 'application/pdf', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' };
      const content = await generators[format](report);
      res.type(contentTypes[format]).set('Content-Disposition', `attachment; filename="${filename}"`).send(content);
      return;
    }
    if (format === 'json') {
      res.type('application/json').set('Content-Disposition', `attachment; filename="${filename}"`).send(JSON.stringify(report, null, 2));
      return;
    }
    if (format === 'html') {
      res.type('text/html').set('Content-Disposition', `attachment; filename="${filename}"`).send(reportHtml(report));
      return;
    }
    const csv = [report.columns.join(','), ...report.rows.map((row) => report.columns.map((column) => csvValue(row[column])).join(','))].join('\n');
    res.type('text/csv').set('Content-Disposition', `attachment; filename="${filename}"`).send(csv);
  } catch (error) {
    console.error(`Financial report export failed (${type}/${format}):`, error);
    res.status(500).json({ error: 'Unable to create the financial report export.' });
  }
});

// Range-parameterized analytics export: day / week / month revenue, orders, and profit.
// Supports an exact `date` (YYYY-MM-DD) for daily detail and Excel/Word/PDF output.
router.get('/export', authMiddleware, async (req, res) => {
  const range = ['day', 'week', 'month'].includes(String(req.query.range)) ? String(req.query.range) : 'month';
  const format = ['csv', 'json', 'xlsx', 'docx', 'pdf'].includes(String(req.query.format).toLowerCase()) ? String(req.query.format).toLowerCase() : 'csv';
  const requestedDate = String(req.query.date || '');
  if (requestedDate && (!/^\d{4}-\d{2}-\d{2}$/.test(requestedDate) || !Number.isFinite(Date.parse(`${requestedDate}T00:00:00Z`)) || new Date(`${requestedDate}T00:00:00Z`).toISOString().slice(0, 10) !== requestedDate)) {
    return res.status(400).json({ error: 'Choose a valid report date.' });
  }

  try {
    const report = buildAnalyticsExport(range, requestedDate);
    const dateSuffix = requestedDate ? `-${requestedDate}` : '';
    const filename = `wrap-roll-analytics-${range}${dateSuffix}.${format}`;

    if (format === 'xlsx' || format === 'docx' || format === 'pdf') {
      const generators = { xlsx: xlsxBuffer, docx: docxBuffer, pdf: pdfBuffer };
      const contentTypes = { xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', pdf: 'application/pdf' };
      const content = await generators[format](report);
      res.type(contentTypes[format]).set('Content-Disposition', `attachment; filename="${filename}"`).send(content);
      return;
    }
    if (format === 'json') {
      res.type('application/json').set('Content-Disposition', `attachment; filename="${filename}"`).send(JSON.stringify(report, null, 2));
      return;
    }
    const csv = [report.columns.join(','), ...report.rows.map((row) => report.columns.map((column) => csvValue(row[column])).join(','))].join('\n');
    res.type('text/csv').set('Content-Disposition', `attachment; filename="${filename}"`).send(csv);
  } catch (error) {
    console.error(`Analytics export failed (${range}/${format}):`, error);
    res.status(500).json({ error: 'Unable to create the analytics export.' });
  }
});

router.get('/export/preview', authMiddleware, (req, res) => {
  const range = String(req.query.range || 'day');
  if (!['day', 'week', 'month'].includes(range)) return res.status(400).json({ error: 'Choose day, week, or month for the report range.' });
  const requestedDate = String(req.query.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(requestedDate) || !Number.isFinite(Date.parse(`${requestedDate}T00:00:00Z`)) || new Date(`${requestedDate}T00:00:00Z`).toISOString().slice(0, 10) !== requestedDate) {
    return res.status(400).json({ error: 'Choose a valid report date.' });
  }
  res.json(buildAnalyticsExport(range, requestedDate));
});

// Build a { title, columns, rows } report for a range, optionally drilling into one
// specific day to list every order placed that day (with ordering time).
function buildAnalyticsExport(range, requestedDate) {
  if (requestedDate) {
    let startDate = requestedDate;
    let endDate = addBusinessDays(requestedDate, 1);
    if (range === 'week') {
      const selected = new Date(`${requestedDate}T00:00:00Z`);
      selected.setUTCDate(selected.getUTCDate() - ((selected.getUTCDay() + 6) % 7));
      startDate = selected.toISOString().slice(0, 10);
      endDate = addBusinessDays(startDate, 7);
    } else if (range === 'month') {
      startDate = `${requestedDate.slice(0, 7)}-01`;
      endDate = addBusinessMonths(startDate, 1);
    }
    const bounds = {
      start: restaurantDateBounds(startDate).start,
      end: restaurantDateBounds(endDate).start,
    };
    const orders = db.prepare(`
      SELECT id, order_number, created_at, customer_name, order_type, dine_in_tab_id, order_source, payment_method, payment_status, total, tax
      FROM orders
      WHERE ${settledSalesFilter()} AND created_at >= ? AND created_at < ?
      ORDER BY created_at ASC
    `).all(bounds.start, bounds.end);

    if (range === 'day') {
    const rows = orders.map((order) => ({
      order: order.order_number || order.id,
      orderId: order.id,
      time: restaurantTime(new Date(order.created_at)).time,
      customer: order.customer_name || 'Walk-in guest',
      type: order.order_type === 'dine-in-postpay' || order.dine_in_tab_id ? 'dine-in' : order.order_type || '',
      source: order.order_source || '',
      payment: getRecordedPaymentMethods(order.id, order.payment_method, order.payment_status),
      total: Number(order.total || 0),
      orderTax: Number(order.tax || 0),
    }));
    const totalRevenue = rows.reduce((sum, row) => sum + row.total, 0);
      rows.push({ order: 'TOTAL', orderId: '', time: '', customer: '', type: '', source: '', payment: `${rows.length} orders`, total: totalRevenue, orderTax: rows.reduce((sum, row) => sum + row.orderTax, 0) });
      return { title: `Paid orders for ${requestedDate}`, columns: ['order', 'time', 'customer', 'type', 'source', 'payment', 'total', 'orderTax'], rows };
    }

    const grouped = new Map();
    for (const order of orders) {
      const day = restaurantTime(new Date(order.created_at)).date;
      const row = grouped.get(day) || { period: day, revenue: 0, orders: 0, orderTax: 0 };
      row.revenue += Number(order.total || 0);
      row.orders += 1;
      row.orderTax += Number(order.tax || 0);
      grouped.set(day, row);
    }
    const rows = [];
    for (let date = startDate; date < endDate; date = addBusinessDays(date, 1)) {
      rows.push(grouped.get(date) || { period: date, revenue: 0, orders: 0, orderTax: 0 });
    }
    rows.push({
      period: 'TOTAL',
      revenue: rows.reduce((sum, row) => sum + row.revenue, 0),
      orders: rows.reduce((sum, row) => sum + row.orders, 0),
      orderTax: rows.reduce((sum, row) => sum + row.orderTax, 0),
    });
    return {
      title: `${range === 'week' ? 'Weekly' : 'Monthly'} paid sales · ${startDate} to ${addBusinessDays(endDate, -1)}`,
      columns: ['period', 'revenue', 'orders', 'orderTax'],
      rows,
    };
  }

  const series = getSeriesForRange(range);
  const totalRevenue = series.reduce((sum, row) => sum + Number(row.revenue || 0), 0);
  const totalOrders = series.reduce((sum, row) => sum + Number(row.orders || 0), 0);
  const totalProfit = series.reduce((sum, row) => sum + Number(row.profit || 0), 0);
  const rows = series.map((row) => ({ period: row.label, revenue: row.revenue, orders: row.orders, profit: row.profit }));
  rows.push({ period: 'TOTAL', revenue: totalRevenue, orders: totalOrders, profit: totalProfit });
  const title = range === 'day' ? 'Daily revenue · last 7 days' : range === 'week' ? 'Weekly revenue · last 8 weeks' : 'Monthly revenue · last 12 months';
  return { title, columns: ['period', 'revenue', 'orders', 'profit'], rows };
}

// JSON list of completed orders for one specific day (powers the day drill-down preview).
router.get('/orders-by-day', authMiddleware, (req, res) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? String(req.query.date) : restaurantTime().date;
  const bounds = restaurantDateBounds(date);
  const orders = db.prepare(`
    SELECT id, created_at, order_type, dine_in_tab_id, order_source, payment_method, payment_status, total, table_number, customer_name
    FROM orders
    WHERE ${settledSalesFilter()} AND created_at >= ? AND created_at < ?
    ORDER BY created_at ASC
  `).all(bounds.start, bounds.end);
  res.json({
    date,
    count: orders.length,
    totalRevenue: orders.reduce((sum, order) => sum + Number(order.total || 0), 0),
    orders: orders.map((order) => ({
      id: order.id,
      time: restaurantTime(new Date(order.created_at)).time,
      createdAt: order.created_at,
      type: order.order_type === 'dine-in-postpay' || order.dine_in_tab_id ? 'dine-in' : order.order_type || '',
      source: order.order_source || '',
      payment: getRecordedPaymentMethods(order.id, order.payment_method, order.payment_status),
      total: Number(order.total || 0),
      table: order.table_number,
      customer: order.customer_name || 'Walk-in Guest',
    })),
  });
});

function getAiSnapshot() {
  const now = new Date().toISOString();
  return {
    generatedAt: now,
    sales: {
      recentMonths: getSeriesForRange('month'),
      recentWeeks: getSeriesForRange('week'),
      paymentMethods: db.prepare(`SELECT payment_method AS method, COUNT(*) AS orders, COALESCE(SUM(total), 0) AS amount
        FROM orders WHERE status != 'cancelled' AND payment_method IS NOT NULL GROUP BY payment_method ORDER BY amount DESC`).all(),
    },
    orderHealth: {
      byStatus: db.prepare('SELECT status, COUNT(*) AS count FROM orders GROUP BY status ORDER BY count DESC').all(),
      unpaid: db.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(total), 0) AS amount FROM orders WHERE status != 'cancelled' AND (payment_status IS NULL OR payment_status NOT IN ('paid', 'completed'))").get(),
      cancelled: db.prepare("SELECT COUNT(*) AS count FROM orders WHERE status = 'cancelled'").get().count,
      oldestActive: db.prepare("SELECT id, status, total, created_at FROM orders WHERE status IN ('pending', 'preparing', 'ready') ORDER BY created_at ASC LIMIT 5").all(),
    },
    inventory: {
      lowStock: db.prepare('SELECT name, quantity, unit, threshold, expiry_date, supplier FROM inventory WHERE threshold IS NOT NULL AND quantity <= threshold ORDER BY quantity ASC LIMIT 30').all(),
      expiringOrExpired: db.prepare("SELECT name, quantity, unit, expiry_date FROM inventory WHERE expiry_date IS NOT NULL AND date(expiry_date) <= date('now', '+7 day') ORDER BY expiry_date ASC LIMIT 30").all(),
    },
    workforce: {
      staffByStatus: db.prepare('SELECT status, COUNT(*) AS count FROM staff GROUP BY status').all(),
      openTasks: db.prepare("SELECT COUNT(*) AS count FROM staff_tasks WHERE status != 'completed'").get().count,
      overdueTasks: db.prepare("SELECT COUNT(*) AS count FROM staff_tasks WHERE status != 'completed' AND due_date IS NOT NULL AND date(due_date) < date('now')").get().count,
    },
    finance: {
      pendingExpenses: db.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS amount FROM business_expenses WHERE status = 'pending'").get(),
      recentExpenseCategories: db.prepare("SELECT category, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS amount FROM business_expenses WHERE status != 'rejected' GROUP BY category ORDER BY amount DESC LIMIT 12").all(),
    },
  };
}

router.post('/ai-review', authMiddleware, async (_req, res) => {
  const snapshot = getAiSnapshot();
  const now = snapshot.generatedAt;
  const startedAt = Date.now();

  try {
    const report = await generateOperationsReport(snapshot);
    recordAiActivity({ surface: 'reports', action: 'operations-review', provider: aiProvider(), userId: _req.user?.id, durationMs: Date.now() - startedAt });
    if (!report) return res.status(503).json({ error: 'Gemini is not configured' });
    res.json({ report, generatedAt: now });
  } catch (error) {
    recordAiActivity({ surface: 'reports', action: 'operations-review', provider: 'offline', status: 'failed', userId: _req.user?.id, durationMs: Date.now() - startedAt });
    console.error('Gemini operations review unavailable:', error.message);
    res.status(502).json({ error: 'Unable to generate the operations review right now' });
  }
});

router.post('/ai-assistant', authMiddleware, async (req, res) => {
  const question = String(req.body.question || '').trim();
  if (!question || question.length > 1200) return res.status(400).json({ error: 'Ask a question between 1 and 1200 characters' });
  try {
    const snapshot = getAiSnapshot();
    const startedAt = Date.now();
    let answer;
    try {
      answer = await generateStaffAssistantReply(snapshot, question);
    } catch (error) {
      console.warn('Falling back to built-in offline assistant:', error.message);
      answer = generateOfflineAgentReply(snapshot, question);
    }
    recordAiActivity({ surface: 'assistant', action: 'staff-question', provider: aiProvider(), userId: req.user?.id, durationMs: Date.now() - startedAt, inputLength: question.length });
    if (!answer) return res.status(503).json({ error: 'Gemini is not configured' });
    res.json({ answer, generatedAt: snapshot.generatedAt });
  } catch (error) {
    recordAiActivity({ surface: 'assistant', action: 'staff-question', provider: 'offline', status: 'failed', userId: req.user?.id, inputLength: question.length });
    console.error('Gemini staff assistant unavailable:', error.message);
    const snapshot = getAiSnapshot();
    const offlineAnswer = generateOfflineAgentReply(snapshot, question);
    res.json({ answer: offlineAnswer, generatedAt: snapshot.generatedAt });
  }
});

router.get('/ai-activity', authMiddleware, (req, res) => {
  const activity = db.prepare(`SELECT id, surface, action, provider, status, duration_ms AS durationMs, input_length AS inputLength, created_at AS createdAt
    FROM ai_activity ORDER BY id DESC LIMIT 100`).all();
  res.json({ activity });
});

export default router;
