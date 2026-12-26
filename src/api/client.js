import { getApiBaseUrl } from '../config/runtime';

const API_BASE = getApiBaseUrl();

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function getToken() {
  return localStorage.getItem('wraproll_token');
}

const RESPONSE_CACHE_PREFIX = 'wraproll_api_cache:';
const MUTATION_QUEUE_KEY = 'wraproll_mutation_queue';

function getCacheKey(path) {
  return `${RESPONSE_CACHE_PREFIX}${path}`;
}

function readCachedResponse(path) {
  try {
    const cached = localStorage.getItem(getCacheKey(path));
    return cached ? JSON.parse(cached) : null;
  } catch {
    return null;
  }
}

function writeCachedResponse(path, data) {
  try {
    localStorage.setItem(getCacheKey(path), JSON.stringify(data));
  } catch {
    // The app can continue when storage is unavailable or full.
  }
}

export function setToken(token) {
  if (token) localStorage.setItem('wraproll_token', token);
  else localStorage.removeItem('wraproll_token');
}

function readMutationQueue() {
  try {
    return JSON.parse(localStorage.getItem(MUTATION_QUEUE_KEY) || '[]');
  } catch {
    return [];
  }
}

function writeMutationQueue(queue) {
  try {
    localStorage.setItem(MUTATION_QUEUE_KEY, JSON.stringify(queue));
  } catch {
    // Mutations remain in memory only when persistent storage is unavailable.
  }
}

async function syncMutationQueue() {
  if (!navigator.onLine) return;
  const queue = readMutationQueue();
  if (!queue.length) return;
  const remaining = [];
  for (const mutation of queue) {
    try {
      const response = await fetch(`${API_BASE}${mutation.path}`, {
        method: mutation.method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: getToken() ? `Bearer ${getToken()}` : '',
        },
        body: mutation.body,
        cache: 'no-store',
      });
      if (!response.ok) remaining.push(mutation);
    } catch {
      remaining.push(mutation);
      break;
    }
  }
  writeMutationQueue(remaining);
  if (queue.length !== remaining.length) {
    window.dispatchEvent(new CustomEvent('offline-mutations-synced', {
      detail: { synced: queue.length - remaining.length, remaining: remaining.length },
    }));
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', syncMutationQueue);
  syncMutationQueue();
}

export async function request(path, options = {}) {
  const token = getToken();
  const headers = { 'Content-Type': 'application/json', ...options.headers };
  if (token) headers.Authorization = `Bearer ${token}`;
  const method = String(options.method || 'GET').toUpperCase();
  const cacheable = method === 'GET';
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 15000);
  const fetchOptions = { cache: 'no-store', ...options, headers, signal: controller.signal };

  let res;
  try {
    res = await fetch(`${API_BASE}${path}`, fetchOptions);
  } catch (error) {
    window.clearTimeout(timeout);
    if (cacheable) {
      const cached = readCachedResponse(path);
      if (cached !== null) return cached;
    }
    if (!cacheable && path !== '/auth/login' && path !== '/auth/logout') {
      const queue = readMutationQueue();
      const queuedMutation = {
        queueId: `mutation-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        path,
        method,
        body: typeof options.body === 'string' ? options.body : null,
        createdAt: new Date().toISOString(),
      };
      queue.push(queuedMutation);
      writeMutationQueue(queue);
      window.dispatchEvent(new CustomEvent('offline-mutations-updated', { detail: { count: queue.length } }));
      return {
        queued: true,
        offline: true,
        queueId: queuedMutation.queueId,
        message: 'Saved offline and queued for server synchronization.',
      };
    }
    throw new ApiError('Offline — server connection unavailable.', 0);
  }
  window.clearTimeout(timeout);

  const data = await res.json().catch(() => ({}));
  if (cacheable && res.status === 401 && path !== '/auth/login' && !navigator.onLine) {
    const cached = readCachedResponse(path);
    if (cached !== null) return cached;
  }
  if (res.status === 401 && path !== '/auth/login' && path !== '/auth/logout' && !path.startsWith('/customers/public/')) {
    setToken(null);
    window.dispatchEvent(new CustomEvent('auth:session-expired'));
  }
  if (!res.ok && [502, 503, 504].includes(res.status) && cacheable) {
    const cached = readCachedResponse(path);
    if (cached !== null) return cached;
  }
  if (!res.ok) throw new ApiError(data.error || res.statusText, res.status);
  if (cacheable) writeCachedResponse(path, data);
  return data;
}

export const api = {
  login: (credentials) => request('/auth/login', { method: 'POST', body: JSON.stringify(credentials) }),
  me: () => request('/auth/me'),
  logout: () => request('/auth/logout', { method: 'POST' }),
  updateProfile: (data) => request('/auth/me', { method: 'PATCH', body: JSON.stringify(data) }),

  getMenu: (all = false) => request(`/menu${all ? '?all=1' : ''}`),
  getMenuCategories: () => request('/menu/categories'),
  createMenuCategory: (data) => request('/menu/categories', { method: 'POST', body: JSON.stringify(data) }),
  updateMenuCategory: (slug, data) => request(`/menu/categories/${encodeURIComponent(slug)}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteMenuCategory: (slug) => request(`/menu/categories/${encodeURIComponent(slug)}`, { method: 'DELETE' }),
  exportMenuBook: async (format) => {
    const token = getToken();
    const response = await fetch(`${API_BASE}/menu/export?format=${encodeURIComponent(format)}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new ApiError(data.error || response.statusText, response.status);
    }
    return { blob: await response.blob(), filename: `wrap-roll-menu-book.${format}` };
  },
  getPublicMenu: () => request('/menu/public'),
  getPublicModifiers: () => request('/menu/modifiers/public'),
  getModifiers: () => request('/menu/modifiers'),
  createModifier: (data) => request('/menu/modifiers', { method: 'POST', body: JSON.stringify(data) }),
  updateModifier: (id, data) => request(`/menu/modifiers/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteModifier: (id) => request(`/menu/modifiers/${id}`, { method: 'DELETE' }),
  createMenuItem: (data) => request('/menu', { method: 'POST', body: JSON.stringify(data) }),
  updateMenuItem: (id, data) => request(`/menu/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteMenuItem: (id) => request(`/menu/${id}`, { method: 'DELETE' }),

  getOrders: (status, paymentStatus) => {
    const params = new URLSearchParams();
    if (status) params.append('status', status);
    if (paymentStatus) params.append('paymentStatus', paymentStatus);
    const qs = params.toString();
    return request(`/orders${qs ? `?${qs}` : ''}`);
  },
  getHeldBills: () => request('/orders/held'),
  createHeldBill: (data) => request('/orders/held', { method: 'POST', body: JSON.stringify(data) }),
  deleteHeldBill: (id) => request(`/orders/held/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getOrder: (id) => request(`/orders/${id}`),
  getOrderShareLink: (id) => request(`/orders/${encodeURIComponent(id)}/share-link`, { method: 'POST' }),
  getCustomerOrderTracking: (id, token) => request(`/orders/tracking/${encodeURIComponent(id)}`, { headers: { 'X-Order-Tracking-Token': token } }),
  updateCustomerOrderTracking: (id, token, data) => request(`/orders/tracking/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'X-Order-Tracking-Token': token }, body: JSON.stringify(data) }),
  getPublicOrder: (idOrRef, phone) => request(`/orders/public/${encodeURIComponent(idOrRef)}${phone ? `?phone=${encodeURIComponent(phone)}` : ''}`),
  createOrder: (data) => request('/orders', { method: 'POST', body: JSON.stringify(data) }),
  getAvailableOffers: () => request('/orders/offers/available'),
  getOffers: () => request('/orders/offers'),
  createOffer: (data) => request('/orders/offers', { method: 'POST', body: JSON.stringify(data) }),
  updateOffer: (id, data) => request(`/orders/offers/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) }),
  requestRefund: (id, data) => request(`/orders/${encodeURIComponent(id)}/refunds`, { method: 'POST', body: JSON.stringify(data) }),
  reviewRefund: (id, refundId, data) => request(`/orders/${encodeURIComponent(id)}/refunds/${encodeURIComponent(refundId)}`, { method: 'PATCH', body: JSON.stringify(data) }),
  createPublicOrder: (data) => request('/orders/public', { method: 'POST', body: JSON.stringify(data) }),
  getReservations: () => request('/orders/reservations'),
  updateReservation: (id, data) => request(`/orders/${encodeURIComponent(id)}/reservation`, { method: 'PATCH', body: JSON.stringify(data) }),
  getCompanyTerms: () => request('/orders/company-terms'),
  updateCompanyTerms: (customerId, data) => request(`/orders/company-terms/${encodeURIComponent(customerId)}`, { method: 'PATCH', body: JSON.stringify(data) }),
  startRoadsideTracking: (orderId, accessToken) => request(`/roadside/${encodeURIComponent(orderId)}/start`, { method: 'POST', headers: { 'X-Roadside-Token': accessToken }, body: JSON.stringify({}) }),
  getCustomerRoadsideOrder: (orderId, accessToken) => request(`/roadside/${encodeURIComponent(orderId)}/customer`, { headers: { 'X-Roadside-Token': accessToken } }),
  getRoadsideShareLink: (orderId) => request(`/roadside/${encodeURIComponent(orderId)}/share-link`, { method: 'POST' }),
  updateRoadsideLocation: (orderId, accessToken, location) => request(`/roadside/${encodeURIComponent(orderId)}/location`, { method: 'POST', headers: { 'X-Roadside-Token': accessToken }, body: JSON.stringify(location) }),
  stopRoadsideTracking: (orderId, accessToken) => request(`/roadside/${encodeURIComponent(orderId)}/stop`, { method: 'POST', headers: { 'X-Roadside-Token': accessToken }, body: JSON.stringify({}) }),
  rateRoadsideHandoff: (orderId, accessToken, data) => request(`/roadside/${encodeURIComponent(orderId)}/rating`, { method: 'POST', headers: { 'X-Roadside-Token': accessToken }, body: JSON.stringify(data) }),
  getRoadsideTrips: () => request('/roadside/active'),
  assignRoadsideRunner: (orderId, runnerUserId) => request(`/roadside/${encodeURIComponent(orderId)}/runner`, { method: 'PATCH', body: JSON.stringify({ runnerUserId }) }),
  releaseRoadsideToKitchen: (orderId) => request(`/roadside/${encodeURIComponent(orderId)}/release-kitchen`, { method: 'POST' }),
  completeRoadsideHandoff: (orderId) => request(`/roadside/${encodeURIComponent(orderId)}/handoff`, { method: 'POST' }),
  updateOrderStatus: (id, status) => request(`/orders/${id}/status`, { method: 'PATCH', body: JSON.stringify({ status }) }),
  updateOrderPaymentStatus: (id, paymentStatus, notes) => request(`/orders/${id}/payment-status`, { method: 'PATCH', body: JSON.stringify({ paymentStatus, notes }) }),
  updateOrderCustomer: (id, data) => request(`/orders/${encodeURIComponent(id)}/customer`, { method: 'PATCH', body: JSON.stringify(data) }),
  sendOrderInvoice: (id, email) => request(`/orders/${encodeURIComponent(id)}/send-invoice`, { method: 'POST', body: JSON.stringify(email ? { email } : {}) }),
  deleteOrder: (id) => request(`/orders/${id}`, { method: 'DELETE' }),
  getDeletionAudit: () => request('/business/deletion-audit'),
  getComplianceReports: (month) => request(`/analytics/reports/compliance/data?month=${encodeURIComponent(month.slice(5, 7))}&year=${encodeURIComponent(month.slice(0, 4))}`),
  printReceipt: (order) => request('/printer/receipt', { method: 'POST', body: JSON.stringify(order) }),
  printTestReceipt: () => request('/printer/test', { method: 'POST' }),
  createPrinterPairingCode: () => request('/printer/agent/pairing-code', { method: 'POST' }),
  getPrinterAgentStatus: () => request('/printer/agent/status'),
  getPrinterDevices: () => request('/printer/devices'),
  configurePrinterSerial: (port) => request('/printer/devices/serial', { method: 'PUT', body: JSON.stringify({ port }) }),
  enrollDesktopPrinterAgent: (data) => request('/desktop/printer-agent/enroll', { method: 'POST', body: JSON.stringify(data) }),
  getDesktopPrinterAgentStatus: () => request('/desktop/printer-agent/status'),

  getPaymentMethods: () => request('/payments/methods'),
  createPaymentIntent: (data) => request('/payments/create-intent', { method: 'POST', body: JSON.stringify(data) }),
  submitManualPayment: (data) => request('/payments/submit-manual', { method: 'POST', body: JSON.stringify(data) }),
  getPaymentStatus: (ref) => request(`/payments/${encodeURIComponent(ref)}/status`),
  getPaymentsList: (filter = {}) => {
    const params = new URLSearchParams();
    if (filter.status) params.append('status', filter.status);
    if (filter.search) params.append('search', filter.search);
    if (filter.limit) params.append('limit', filter.limit);
    if (filter.offset) params.append('offset', filter.offset);
    const qs = params.toString();
    return request(`/payments/list${qs ? `?${qs}` : ''}`);
  },
  verifyManualPayment: (ref, notes) => request(`/payments/${encodeURIComponent(ref)}/verify-manual`, { method: 'POST', body: JSON.stringify({ notes }) }),
  rejectManualPayment: (ref, reason) => request(`/payments/${encodeURIComponent(ref)}/reject-manual`, { method: 'POST', body: JSON.stringify({ reason }) }),

  getTables: () => request('/tables'),
  getPublicTable: (tagId) => request(`/tables/public/${encodeURIComponent(tagId)}`),
  getTableTab: (id) => request(`/tables/${encodeURIComponent(id)}/tab`),
  updateTableTabCustomer: (id, data) => request(`/tables/${encodeURIComponent(id)}/tab/customer`, { method: 'PATCH', body: JSON.stringify(data) }),
  recordTablePayments: (id, payments) => request(`/tables/${encodeURIComponent(id)}/payments`, { method: 'POST', body: JSON.stringify({ payments }) }),
  createTable: (data) => request('/tables', { method: 'POST', body: JSON.stringify(data) }),
  updateTable: (id, data) => request(`/tables/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),

  getCustomers: () => request('/customers'),
  createCustomer: (data) => request('/customers', { method: 'POST', body: JSON.stringify(data) }),
  updateCustomer: (id, data) => request(`/customers/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) }),
  getPublicCustomerPoints: (identifier) => request(`/customers/public/lookup?identifier=${encodeURIComponent(identifier)}`),
  requestCustomerVerification: (identifier) => request('/customers/public/session/request-code', { method: 'POST', body: JSON.stringify({ identifier }) }),
  verifyCustomerCode: (identifier, code) => request('/customers/public/session/verify-code', { method: 'POST', body: JSON.stringify({ identifier, code }) }),
  getPublicCustomerSession: (token) => request('/customers/public/session', { headers: { 'X-Customer-Session': token } }),
  deleteCustomer: (id) => request(`/customers/${id}`, { method: 'DELETE' }),
  getCustomerOrders: (id) => request(`/customers/${id}/orders`),
  getCrmIntelligence: () => request('/crm-intelligence/snapshot'),
  generateCrmSwot: () => request('/crm-intelligence/swot', { method: 'POST' }),
  generateDailyBriefing: () => request('/crm-intelligence/briefing', { method: 'POST' }),
  askCrmAssistant: (question) => request('/crm-intelligence/ask', { method: 'POST', body: JSON.stringify({ question }) }),
  requestCrmAction: (type, payload) => request('/crm-intelligence/actions', { method: 'POST', body: JSON.stringify({ type, payload }) }),
  updateCustomerLoyalty: (id, data) => request(`/customers/${id}/loyalty`, { method: 'PATCH', body: JSON.stringify(data) }),
  createCustomerInvoice: (id, options = {}) => request(`/customers/${id}/invoices`, { method: 'POST', body: JSON.stringify(options) }),
  getLoyaltyItems: () => request('/loyalty'),
  deleteLoyaltyItem: (id) => request(`/loyalty/items/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getCampaignDashboard: () => request('/loyalty/dashboard'),
  dispatchCustomerCampaign: () => request('/loyalty/campaign/dispatch', { method: 'POST' }),
  getEmailMarketingOverview: () => request('/email-marketing/overview'),
  getEmailTeamDigest: (frequency = 'daily') => request(`/email-marketing/team-digest?frequency=${encodeURIComponent(frequency)}`),
  saveEmailTeamDigest: (data) => request('/email-marketing/team-digest', { method: 'PUT', body: JSON.stringify(data) }),
  sendEmailTeamDigest: (frequency) => request('/email-marketing/team-digest/send', { method: 'POST', body: JSON.stringify({ frequency }) }),
  subscribeToEmailMarketing: (data) => request('/email-marketing/subscribe', { method: 'POST', body: JSON.stringify(data) }),
  getEmailSubscribers: (options = {}) => {
    const query = new URLSearchParams(Object.entries(options).filter(([, value]) => value !== undefined && value !== ''));
    return request(`/email-marketing/subscribers${query.size ? `?${query}` : ''}`);
  },
  createEmailSubscriber: (data) => request('/email-marketing/subscribers', { method: 'POST', body: JSON.stringify(data) }),
  getEmailCampaigns: () => request('/email-marketing/campaigns'),
  createEmailCampaign: (data) => request('/email-marketing/campaigns', { method: 'POST', body: JSON.stringify(data) }),
  sendEmailCampaign: (id) => request(`/email-marketing/campaigns/${encodeURIComponent(id)}/send`, { method: 'POST' }),
  testEmailCampaign: (id, email) => request(`/email-marketing/campaigns/${encodeURIComponent(id)}/test`, { method: 'POST', body: JSON.stringify({ email }) }),
  updateEmailCampaign: (id, data) => request(`/email-marketing/campaigns/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteEmailCampaign: (id) => request(`/email-marketing/campaigns/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getEmailCampaignEvents: (id) => request(`/email-marketing/campaigns/${encodeURIComponent(id)}/events`),
  sendCustomerMessage: (id, data) => request(`/customers/${encodeURIComponent(id)}/message`, { method: 'POST', body: JSON.stringify(data) }),
  sendWhatsApp: (data) => request('/customers/whatsapp', { method: 'POST', body: JSON.stringify(data) }),
  updateEmailSubscriber: (id, data) => request(`/email-marketing/subscribers/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) }),
  importEmailSubscribers: (csv) => request('/email-marketing/subscribers/import', { method: 'POST', body: JSON.stringify({ csv }) }),
  importOrderEmailContacts: () => request('/email-marketing/order-contacts/import', { method: 'POST' }),
  downloadEmailSubscribers: async () => {
    const token = localStorage.getItem('wraproll_token');
    const response = await fetch(`${API_BASE}/email-marketing/subscribers/export`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!response.ok) throw new ApiError('Unable to export subscriber list.', response.status);
    return response.blob();
  },
  getEmailSuppressions: () => request('/email-marketing/suppressions'),
  addEmailSuppression: (data) => request('/email-marketing/suppressions', { method: 'POST', body: JSON.stringify(data) }),
  releaseEmailSuppression: (email) => request(`/email-marketing/suppressions/${encodeURIComponent(email)}`, { method: 'DELETE', body: JSON.stringify({ consentConfirmed: true }) }),
  getEmailSmtpStatus: () => request('/email-marketing/smtp/status'),
  getEmailDeliverability: () => request('/email-marketing/deliverability'),
  testEmailSmtp: (email) => request('/email-marketing/smtp/test', { method: 'POST', body: JSON.stringify({ email }) }),
  getEmailTemplates: () => request('/email-marketing/templates'),
  createEmailTemplate: (data) => request('/email-marketing/templates', { method: 'POST', body: JSON.stringify(data) }),
  updateEmailTemplate: (id, data) => request(`/email-marketing/templates/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteEmailTemplate: (id) => request(`/email-marketing/templates/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getEmailAutomations: () => request('/email-marketing/automations'),
  createEmailAutomation: (data) => request('/email-marketing/automations', { method: 'POST', body: JSON.stringify(data) }),
  updateEmailAutomation: (id, data) => request(`/email-marketing/automations/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteEmailAutomation: (id) => request(`/email-marketing/automations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getEmailDeliveries: () => request('/email-marketing/deliveries'),

  getHolidayFeed: () => request('/calendar/feed'),
  syncHolidayFeed: () => request('/calendar/sync', { method: 'POST' }),
  dispatchHolidayNotifications: () => request('/calendar/dispatch', { method: 'POST' }),

  getStaff: () => request('/staff'),
  getStaffRoles: () => request('/staff/roles'),
  deleteStaff: (id) => request(`/staff/${id}`, { method: 'DELETE' }),
  getStaffTracking: () => request('/staff/tracking'),
  getFullDaySchedule: () => request('/staff/full-day-schedule'),
  updateFullDaySchedule: (schedule) => request('/staff/full-day-schedule', { method: 'PUT', body: JSON.stringify(schedule) }),
  getMyShiftWorkspace: () => request('/staff/me/workspace'),
  clockMyShift: (action, location = null) => request('/staff/me/clock', { method: 'PATCH', body: JSON.stringify({ action, ...(location || {}) }) }),
  updateMyStaffTask: (id, status) => request(`/staff/me/tasks/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) }),
  correctStaffAttendance: (id, data) => request(`/staff/attendance/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  createStaff: (data) => request('/staff', { method: 'POST', body: JSON.stringify(data) }),
  updateStaff: (id, data) => request(`/staff/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  updateStaffCredentials: (id, data) => request(`/staff/${id}/credentials`, { method: 'PATCH', body: JSON.stringify(data) }),
  clockStaff: (id, action, location = null) => request(`/staff/${id}/clock`, { method: 'PATCH', body: JSON.stringify({ action, ...(location || {}) }) }),
  createStaffTask: (data) => request('/staff/tasks', { method: 'POST', body: JSON.stringify(data) }),
  updateStaffTask: (id, status) => request(`/staff/tasks/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) }),
  getKanbanTasks: () => request('/staff/kanban'),
  createKanbanTask: (data) => request('/staff/kanban', { method: 'POST', body: JSON.stringify(data) }),
  updateKanbanTask: (id, data) => request(`/staff/kanban/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteKanbanTask: (id) => request(`/staff/kanban/${id}`, { method: 'DELETE' }),

  getInventory: async () => {
    const inventory = await request('/inventory');
    if (!Array.isArray(inventory)) {
      throw new ApiError('Inventory API returned an invalid response. Reload and try again.', 502);
    }
    return inventory;
  },
  getInventoryCategories: () => request('/inventory/categories'),
  createInventoryCategory: (data) => request('/inventory/categories', { method: 'POST', body: JSON.stringify(data) }),
  updateInventoryCategory: (id, data) => request(`/inventory/categories/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteInventoryCategory: (id) => request(`/inventory/categories/${id}`, { method: 'DELETE' }),
  getInventoryStorageLocations: () => request('/inventory/storage-locations'),
  createInventoryStorageLocation: (data) => request('/inventory/storage-locations', { method: 'POST', body: JSON.stringify(data) }),
  updateInventoryStorageLocation: (id, data) => request(`/inventory/storage-locations/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteInventoryStorageLocation: (id) => request(`/inventory/storage-locations/${id}`, { method: 'DELETE' }),
  getInventoryAudit: (id) => request(`/inventory/${id}/audit`),
  getInventoryPurchaseHistory: (id) => request(`/inventory/${id}/purchase-history`),
  getInventoryMovements: (id) => request(`/inventory/${id}/movements`),
  adjustInventory: (id, data) => request(`/inventory/${id}/adjust`, { method: 'POST', body: JSON.stringify(data) }),
  lookupTraReceipt: (url) => request('/inventory/receipt-qr', { method: 'POST', body: JSON.stringify({ url }) }),
  createInventory: (data) => request('/inventory', { method: 'POST', body: JSON.stringify(data) }),
  updateInventory: (id, data) => request(`/inventory/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  receiveInventoryReceipt: (data) => request('/inventory/receive-receipt', { method: 'POST', body: JSON.stringify(data) }),
  deleteInventory: (id) => request(`/inventory/${id}`, { method: 'DELETE' }),

  getSettings: () => request('/settings'),
  getPublicSettings: () => request('/settings/public'),
  getWifiQr: () => request('/settings/wifi-qr'),
  updateSettings: (data) => request('/settings', { method: 'PUT', body: JSON.stringify(data) }),
  getDesktopRelease: () => request('/desktop/release'),
  downloadDesktopInstaller: async () => {
    const token = getToken();
    const response = await fetch(`${API_BASE}/desktop/installer`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!response.ok) throw new ApiError((await response.json().catch(() => ({}))).error || response.statusText, response.status);
    return response.blob();
  },
  getDesktopBranchStatus: () => request('/desktop/branch-status'),
  enrollDesktopBranch: (data) => request('/desktop/branch-enroll', { method: 'POST', body: JSON.stringify(data) }),

  getNotifications: () => request('/notifications'),
  markNotificationRead: (id) => request(`/notifications/${id}/read`, { method: 'PATCH' }),
  markAllNotificationsRead: () => request('/notifications/read-all', { method: 'PATCH' }),

  getSales: () => request('/analytics/sales'),
  getAnalyticsRecentOrders: () => request('/analytics/recent-orders'),
  getAnalyticsCustomerLocations: () => request('/analytics/customer-locations'),
  getAnalyticsSummary: (date) => request(`/analytics/summary${date ? `?date=${encodeURIComponent(date)}` : ''}`),
  exportAnalytics: async (range, format = 'csv', date = '') => {
    const token = getToken();
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    const params = new URLSearchParams({ range, format });
    if (date) params.set('date', date);
    const response = await fetch(`${API_BASE}/analytics/export?${params.toString()}`, { headers });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new ApiError(data.error || response.statusText, response.status);
    }
    const disposition = response.headers.get('Content-Disposition') || '';
    const filename = disposition.match(/filename="?([^";]+)"?/i)?.[1] || `wrap-roll-analytics-${range}.${format}`;
    return { blob: await response.blob(), filename };
  },
  getAnalyticsExportPreview: (range, date) => request(`/analytics/export/preview?range=${encodeURIComponent(range)}&date=${encodeURIComponent(date)}`),
  getOrdersByDay: (date) => request(`/analytics/orders-by-day${date ? `?date=${encodeURIComponent(date)}` : ''}`),
  getOperationalSummary: (type, date) => request(`/analytics/operational-summary/${encodeURIComponent(type)}/${encodeURIComponent(date)}`),
  saveOperationalSummary: (type, date, payload) => request(`/analytics/operational-summary/${encodeURIComponent(type)}/${encodeURIComponent(date)}`, { method: 'PUT', body: JSON.stringify({ payload }) }),
  approveOperationalSummary: (type, date) => request(`/analytics/operational-summary/${encodeURIComponent(type)}/${encodeURIComponent(date)}/approve`, { method: 'PATCH' }),
  getCategorySales: () => request('/analytics/categories'),
  getPublicChat: (conversationId, customerEmail = '', customerName = '', customerPhone = '') => request(`/chat/public/${encodeURIComponent(conversationId)}?customerEmail=${encodeURIComponent(customerEmail)}&customerName=${encodeURIComponent(customerName)}&customerPhone=${encodeURIComponent(customerPhone)}`),
  sendPublicChatMessage: (conversationId, message, customerName, customerPhone, customerEmail, messageType = 'text', attachmentUrl = null, metadata = {}) => request(`/chat/public/${encodeURIComponent(conversationId)}/messages`, { method: 'POST', body: JSON.stringify({ message, customerName, customerPhone, customerEmail, messageType, attachmentUrl, metadata }) }),
  getChatConversations: () => request('/chat'),
  sendChatReply: (conversationId, message) => request(`/chat/${encodeURIComponent(conversationId)}/messages`, { method: 'POST', body: JSON.stringify({ message }) }),
  getChatFaqs: () => request('/chat/faq'),
  getChatTraining: () => request('/chat/training'),
  retrainChatAssistant: () => request('/chat/training/retrain', { method: 'POST' }),
  createChatFaq: (data) => request('/chat/faq', { method: 'POST', body: JSON.stringify(data) }),
  updateChatFaq: (id, data) => request(`/chat/faq/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteChatFaq: (id) => request(`/chat/faq/${id}`, { method: 'DELETE' }),
  getAnalyticsReports: () => request('/analytics/reports'),
  getReports: (range) => request(`/analytics/reports${range ? `?range=${encodeURIComponent(range)}` : ''}`),
  getFinancialReportPreview: (type) => request(`/analytics/reports/data?type=${encodeURIComponent(type)}`),
  exportFinancialReport: async (type, format) => {
    const token = getToken();
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    const response = await fetch(`${API_BASE}/analytics/reports/export?type=${encodeURIComponent(type)}&format=${encodeURIComponent(format)}`, { headers });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new ApiError(data.error || response.statusText, response.status);
    }
    const disposition = response.headers.get('Content-Disposition') || '';
    const filename = disposition.match(/filename="?([^";]+)"?/i)?.[1] || `wrap-roll-${type}-report.${format}`;
    return { blob: await response.blob(), filename };
  },
  generateAiOperationsReview: () => request('/analytics/ai-review', { method: 'POST' }),
  askAiAssistant: (question) => request('/analytics/ai-assistant', { method: 'POST', body: JSON.stringify({ question }) }),
  getAiActivity: () => request('/analytics/ai-activity'),
  getBusinessOverview: () => request('/business/overview'),
  getBusinessExpenses: () => request('/business/expenses'),
  getBusinessExpenseReceiptImage: (id) => request(`/business/expenses/${encodeURIComponent(id)}/receipt-image`),
  createBusinessExpense: (data) => request('/business/expenses', { method: 'POST', body: JSON.stringify(data) }),
  updateBusinessExpense: (id, data) => request(`/business/expenses/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteBusinessExpense: (id) => request(`/business/expenses/${id}`, { method: 'DELETE' }),
  updateBusinessExpenseStatus: (id, status) => request(`/business/expenses/${id}/status`, { method: 'PATCH', body: JSON.stringify({ status }) }),
  getOperationalChecklists: (date) => request(`/business/checklists?date=${encodeURIComponent(date)}`),
  updateOperationalChecklistTask: (date, phase, taskKey, completed) => request(`/business/checklists/${encodeURIComponent(date)}/${encodeURIComponent(phase)}/${encodeURIComponent(taskKey)}`, { method: 'PUT', body: JSON.stringify({ completed }) }),
  createOperationalChecklistTask: (phaseId, label) => request('/business/checklists/tasks', { method: 'POST', body: JSON.stringify({ phaseId, label }) }),
  updateOperationalChecklistTaskLabel: (taskKey, label) => request(`/business/checklists/tasks/${encodeURIComponent(taskKey)}`, { method: 'PUT', body: JSON.stringify({ label }) }),
  deleteOperationalChecklistTask: (taskKey) => request(`/business/checklists/tasks/${encodeURIComponent(taskKey)}`, { method: 'DELETE' }),
  getShiftHandover: (date, shift) => request(`/business/shift-handover?date=${encodeURIComponent(date)}&shift=${encodeURIComponent(shift)}`),
  saveShiftHandover: (data) => request('/business/shift-handover', { method: 'PUT', body: JSON.stringify(data) }),
};
