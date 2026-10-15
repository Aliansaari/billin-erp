import axios from 'axios';
// UI-C5 — static import (was `require('antd')` inside the 403 interceptor).
// `require` only worked because Rollup polyfilled CJS in the desktop bundle;
// the mobile / Capacitor build would throw inside that branch, silencing
// every permission-error toast. Static import is safe in every bundler.
import { message as antdMessage } from 'antd';

/* ── API base URL resolution ────────────────────────────────────────────
 *
 * The renderer can run in four environments. Each needs a different base.
 *
 *   1. Vite dev server (npm run dev)
 *      Page is at http://localhost:5173. Vite proxies /api → :3001, so
 *      a relative `/api` works.
 *
 *   2. Electron production (loadFile dist/index.html)
 *      Page is at file://. Relative URLs resolve to file:///api/* which
 *      doesn't go anywhere. We need an absolute http://host:port URL.
 *      Where it points depends on whether this PC is the LAN server or
 *      a LAN client — the user picks during first-run Server Setup.
 *      The chosen URL is persisted in localStorage under SERVER_URL_KEY.
 *
 *   3. Browser hitting http://<host-ip>:3001 directly (Wi-Fi-only client)
 *      Same origin as the API, so a relative `/api` works.
 *
 *   4. Browser hitting http://<host-ip>:5173 in dev
 *      Vite proxy carries /api back to :3001 — same as case 1.
 *
 * Resolution order (higher wins):
 *   a. import.meta.env.VITE_API_URL          — build-time override
 *   b. window.__BILLING_ERP_API_URL__         — runtime injection by Electron
 *      preload (for future use; preload doesn't set this today)
 *   c. localStorage.getItem('zehen_server_url') — Server Setup choice
 *   d. file:// protocol  → http://localhost:3001 (single-machine fallback)
 *   e. anything else     → relative '/api' (proxy / same-origin)
 */

export const SERVER_URL_KEY = 'zehen_server_url';

function resolveApiBaseUrl() {
  // (a) build-time
  try {
    if (import.meta && import.meta.env && import.meta.env.VITE_API_URL) {
      return String(import.meta.env.VITE_API_URL).replace(/\/+$/, '') + '/api';
    }
  } catch { /* import.meta.env not available in some contexts */ }

  // (b) runtime injection (preload bridge)
  if (typeof window !== 'undefined' && window.__BILLING_ERP_API_URL__) {
    return String(window.__BILLING_ERP_API_URL__).replace(/\/+$/, '') + '/api';
  }

  // (c) user-selected during Server Setup. Persisted across reloads.
  try {
    const stored = typeof localStorage !== 'undefined' && localStorage.getItem(SERVER_URL_KEY);
    if (stored) return String(stored).replace(/\/+$/, '') + '/api';
  } catch { /* private mode etc. */ }

  // (d) Electron prod (file://) with no Server Setup choice yet → assume
  // this PC is also the server and try localhost. The Setup screen will
  // overwrite SERVER_URL_KEY once the user confirms.
  if (typeof window !== 'undefined' && window.location && window.location.protocol === 'file:') {
    return 'http://localhost:3001/api';
  }

  // (e) http(s):// — same-origin / Vite-proxied
  return '/api';
}

/**
 * Update the saved server URL and reload so all open API consumers pick
 * up the new base. Called from the Server Setup screen.
 *
 * url = bare origin like "http://192.168.1.50:3001" — no trailing /api,
 * no trailing slash. Pass empty/null to clear and fall back to defaults.
 */
export function setServerUrl(url) {
  try {
    if (url) localStorage.setItem(SERVER_URL_KEY, String(url).replace(/\/+$/, ''));
    else     localStorage.removeItem(SERVER_URL_KEY);
  } catch { /* swallow private-mode errors */ }
  applyApiBaseUrl();
}

/**
 * Point the live axios instance at whatever the stored server URL now says.
 *
 * ── THE BUG THIS EXISTS TO FIX ──
 *
 * baseURL was resolved exactly once, when this module was evaluated, and
 * setServerUrl only wrote to localStorage. So changing shops left every
 * request going to the PREVIOUS shop's base — or, on a phone that had not
 * picked a server yet, to resolveApiBaseUrl()'s same-origin fallback, which
 * under Capacitor means capacitor://localhost/api and a 404 for everything.
 *
 * Signing into a second shop therefore loaded no data at all until the app
 * was reloaded, because a reload is the only thing that re-evaluated this
 * module — which is precisely why the side panel's Retry button (a
 * window.location.reload) appeared to fix it.
 *
 * It also produced a misleading diagnosis downstream: the mirror saw 404s
 * and reported "shop PC is on an older build", which is what a 404 there
 * usually means and was not the cause here at all.
 *
 * Declared as a function so hoisting keeps it callable from setServerUrl
 * above, and guarded because `api` is a const declared further down this
 * file: during module evaluation it is still in its temporal dead zone.
 */
function applyApiBaseUrl() {
  try {
    if (typeof api !== 'undefined' && api?.defaults) {
      api.defaults.baseURL = resolveApiBaseUrl();
    }
  } catch { /* called before `api` exists — the initial value is already correct */ }
}

/** Read back what the user picked, without the /api suffix. */
export function getServerUrl() {
  try { return localStorage.getItem(SERVER_URL_KEY) || ''; }
  catch { return ''; }
}

/**
 * Probe a candidate server URL by hitting /api/health. Returns the
 * server-info response on success, throws on failure. Used by the
 * Server Setup screen so the user gets a clear pass/fail signal
 * before committing the URL to localStorage.
 */
export async function probeServer(baseUrl, { timeout = 4000 } = {}) {
  if (!baseUrl) throw new Error('Server URL is required');
  const cleaned = String(baseUrl).replace(/\/+$/, '');
  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), timeout);
  try {
    const r = await fetch(`${cleaned}/api/health`, { signal: ctrl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const health = await r.json();
    if (!health.db) throw new Error('Server reachable but database is offline');
    // Pull the descriptive info too — used to show hostname / version
    // back in the Setup screen so the user knows they hit the right box.
    let info = null;
    try {
      const ir = await fetch(`${cleaned}/api/server-info`, { signal: ctrl.signal });
      if (ir.ok) info = await ir.json();
    } catch { /* server-info is best-effort */ }
    return { health, info };
  } finally {
    clearTimeout(tid);
  }
}

/* ── Device pairing token (mobile over Cloudflare Tunnel) ───────────────
 *
 * When a shop turns on Remote Access, its server becomes reachable at a
 * public HTTPS hostname. The server then requires every request arriving
 * through that tunnel to carry a device token the owner paired — otherwise
 * the hostname plus a stolen password would be enough to reach the books
 * from anywhere. See server/middleware/mobileGate.js.
 *
 * The token is per-phone, issued by the control plane when the user scans
 * the pairing QR. It is NOT a session credential: it survives logout, and
 * losing it means re-pairing, not re-logging-in. Sending it on LAN requests
 * too is harmless — the server only inspects it on tunnel traffic.
 */
export const DEVICE_TOKEN_KEY = 'zehen_device_token';

export function getDeviceToken() {
  try { return localStorage.getItem(DEVICE_TOKEN_KEY) || ''; } catch { return ''; }
}

export function setDeviceToken(token) {
  try {
    if (token) localStorage.setItem(DEVICE_TOKEN_KEY, String(token));
    else localStorage.removeItem(DEVICE_TOKEN_KEY);
  } catch { /* private mode */ }
}

const api = axios.create({
  baseURL: resolveApiBaseUrl(),
  timeout: 30000,
});

/* Re-read the server URL on demand.
 *
 * Exported for the paths that change which shop is being talked to without
 * going through setServerUrl — signing in, switching shop, restoring a
 * session. Cheap, idempotent, and far better than the alternative of every
 * such path remembering to reload the page. */
export function refreshApiBaseUrl() {
  api.defaults.baseURL = resolveApiBaseUrl();
  return api.defaults.baseURL;
}

/* ── Company switch in progress ─────────────────────────────────────────
 *
 * Switching company retires the old JWT server-side and issues a new one.
 * Requests that were already in flight when that happened come back 401,
 * and the handler below would treat that as "session expired" and sign the
 * user out mid-switch — which looked like the switch itself was broken.
 *
 * The flag is set for the moment between "old token retired" and "page
 * reloaded", and 401s are ignored while it is up.
 */
export const SWITCHING_KEY = 'zehen_switching';
export const isSwitchingCompany = () => {
  try {
    const until = Number(sessionStorage.getItem(SWITCHING_KEY) || 0);
    return until > Date.now();
  } catch { return false; }
};
export const beginCompanySwitch = () => {
  // Self-expiring: if a switch fails and never reloads, the flag must not
  // linger and silently swallow real 401s for the rest of the session.
  try { sessionStorage.setItem(SWITCHING_KEY, String(Date.now() + 20000)); } catch {}
};
export const endCompanySwitch = () => {
  try { sessionStorage.removeItem(SWITCHING_KEY); } catch {}
};

/** Is this session the read-only offline one? (see store/authStore.js) */
export function isOfflineSession() {
  try { return localStorage.getItem('zehen_offline_mode') === '1'; } catch { return false; }
}

// Add auth token to requests
api.interceptors.request.use((config) => {
  // An offline session holds no token, so any write would 401 and — before
  // this guard — the 401 handler would wipe the session and bounce the user
  // to the login screen, where they would sign in and land right back in
  // offline mode. Refuse writes up front with something a person can act on.
  const method = String(config.method || 'get').toLowerCase();
  if (isOfflineSession() && method !== 'get' && method !== 'head') {
    const err = new Error('The shop computer is offline. You can view saved figures, but not save changes.');
    err.code = 'OFFLINE_READONLY';
    err.config = config;
    return Promise.reject(err);
  }

  const token = localStorage.getItem('token');
  if (token) config.headers.Authorization = `Bearer ${token}`;
  const device = getDeviceToken();
  if (device) config.headers['X-Zehen-Device'] = device;
  return config;
});

// Handle auth errors.
//
//   401 = token missing / invalid / expired → log the user out so they can
//         get a fresh one. Keeps the app out of half-authenticated states.
//
//   403 = authenticated BUT lacks permission for this specific action.
//         Do NOT log them out — destroying the session any time a sub-request
//         hit a permission boundary was awful UX: clicking Sales List as a
//         restricted user would log them right back out because the page
//         fetched customers/products (which they lacked view on) as a side
//         effect. Instead we surface a toast and let the caller decide
//         whether to show an empty state, a banner, or swallow it silently.
api.interceptors.response.use(
  (response) => response,
  (error) => {
    const status = error.response?.status;

    // Not-paired is a device problem, not a session problem. Clearing the
    // login here would be actively misleading: the user would be bounced to
    // a sign-in screen, sign in successfully, and be bounced again forever,
    // because the thing the server actually rejected was the phone.
    if (status === 401 && error.response?.data?.code === 'DEVICE_NOT_PAIRED') {
      try { sessionStorage.setItem('zehen_device_unpaired', '1'); } catch {}
      return Promise.reject(error);
    }

    // While offline there is no session to invalidate, and redirecting to
    // /login would trap the user in a loop: sign in, land offline, get
    // bounced again.
    if (status === 401 && isOfflineSession()) return Promise.reject(error);
    if (status === 401 && isSwitchingCompany()) return Promise.reject(error);

    if (status === 401) {
      localStorage.removeItem('token');
      localStorage.removeItem('user');
      localStorage.removeItem('must_change_password');
      // Don't redirect if we're already on /login — otherwise a
      // login-page API probe (e.g. companies/list-public on some
      // setups) that 401s would force a hard reload, the new mount
      // would 401 again, and we'd be stuck in a redirect loop that
      // shows as a blank/blinking screen. Single-shot redirect from
      // anywhere else.
      if (typeof window !== 'undefined' && window.location.pathname !== '/login') {
        window.location.href = '/login';
      }
      return Promise.reject(error);
    }
    if (status === 403) {
      // License gate fires before auth, so its 403 carries
      // license_block:true. Bounce to /license/* so the user sees the
      // activation / expired screen instead of a generic permission
      // toast. The body shape is set in server/middleware/licenseGate.js.
      const data = error.response?.data;
      if (data && data.license_block) {
        try {
          // Stash the status payload so the activation/expired screen
          // can display the specific reason without re-fetching.
          sessionStorage.setItem('license_block_status', JSON.stringify(data));
        } catch {}
        if (typeof window !== 'undefined' && !window.location.pathname.startsWith('/license')) {
          window.location.href = '/license';
        }
        return Promise.reject(error);
      }
      // Blocked because we are reaching this shop over its tunnel rather
      // than sitting at it — see server/middleware/mobileGate.js. The raw
      // message is already operator-facing, but on the desktop it lands on
      // someone who opened another shop from the company switcher and has no
      // reason to connect "403" with "I am not at that computer".
      if (data && data.code === 'REMOTE_FORBIDDEN') {
        try {
          antdMessage.warning({
            key: 'remote-forbidden',
            content: 'Backups, data import/export and licence changes can only be done at that shop’s own computer.',
            duration: 6,
          });
        } catch { /* no toast available; caller handles */ }
        return Promise.reject(error);
      }
      // Default-password lockout (server/middleware/auth.js). Its body
      // message is developer-facing ("POST your new password to …") and the
      // dashboard fires several requests at once, so the bare text would
      // stack as a pile of identical raw-API toasts. Show one human notice;
      // the shared message key collapses the burst into a single toast.
      if (data && data.must_change_password === true) {
        try {
          antdMessage.warning({
            key: 'must-change-password',
            content: 'For security, you must set a new password before continuing. Use the Change Password screen to set a new one.',
            duration: 7,
          });
        } catch { /* no toast available; caller handles */ }
        return Promise.reject(error);
      }
      try {
        // UI-C5 — use the statically-imported antdMessage so this works in
        // every bundler (including the Capacitor mobile build).
        const detail = error.response?.data?.error || 'You do not have permission for that action.';
        const required = error.response?.data?.required;
        antdMessage.error(required ? `${detail} (needs ${required})` : detail, 4);
      } catch { /* no toast available; caller handles */ }
    }
    return Promise.reject(error);
  }
);

// Auth
export const authAPI = {
  login: (data) => api.post('/auth/login', data),
  getProfile: () => api.get('/auth/profile'),
  changePassword: (data) => api.post('/auth/change-password', data),
  // Developer-mode unlock — verifies the env-tunable DEVELOPER_PASSWORD.
  // Returns { ok: true, using_default_password: bool } on success.
  // 401 on wrong password; 429 if rate-limited (5+ failures in 15 min).
  verifyDeveloperPassword: (password) => api.post('/auth/dev-verify', { password }),
  // In-place switch to another company. Same response shape as /login —
  // caller swaps the JWT in localStorage and refreshes app state.
  switchCompany: (company_id, password) =>
    api.post('/auth/switch-company', { company_id, password }),
};

// Parties
export const partyAPI = {
  getAll: (params) => api.get('/parties', { params }),
  getCustomers: (params) => api.get('/parties/customers', { params }),
  getSuppliers: (params) => api.get('/parties/suppliers', { params }),
  getAging: (params) => api.get('/parties/aging', { params }),
  getProfit: (id, params) => api.get(`/parties/${id}/profit`, { params }),
  getById: (id) => api.get(`/parties/${id}`),
  getInsights: (id, role) => api.get(`/parties/${id}/insights`, { params: role ? { role } : {} }),
  getLedger: (id, params) => api.get(`/parties/${id}/ledger`, { params }),
  create: (data) => api.post('/parties', data),
  update: (id, data) => api.put(`/parties/${id}`, data),
  toggleActive: (id) => api.patch(`/parties/${id}/toggle-active`),
  delete: (id) => api.delete(`/parties/${id}`),
  recalculateBalances: () => api.post('/parties/recalculate-balances'),
};

// Categories
export const categoryAPI = {
  getAll: () => api.get('/categories'),
  getAllFlat: () => api.get('/categories/flat'),
  create: (data) => api.post('/categories', data),
  update: (id, data) => api.put(`/categories/${id}`, data),
  delete: (id) => api.delete(`/categories/${id}`),
};

// Products
export const productAPI = {
  getAll: (params) => api.get('/products', { params }),
  search: (q, params={}) => api.get('/products', { params: { search: q, limit: 50, ...params } }),
  getByBarcode: (barcode) => api.get(`/products/barcode/${barcode}`),
  // Full-catalog lightweight barcode index for the instant in-memory scan
  // path. Loaded once on the sales / purchase forms so a scan resolves
  // with zero network round-trip. Returns `{ data: [{ barcode, ... }] }`.
  scanIndex: () => api.get('/products/scan-index'),
  getBatches:   (id, params) => api.get(`/products/${id}/batches`, { params }),
  getNextBarcode: () => api.get('/products/next-barcode'),
  // Audit GST-H5 — canonical GSTN UQC list (45 codes). Used by the
  // Product form dropdown. Returns `{ data: [{code, label, gstn, aliases?}] }`.
  getUqcCodes: () => api.get('/products/uqc-codes'),
  getById: (id) => api.get(`/products/${id}`),
  getLowStock: () => api.get('/products/low-stock'),
  getStockMovement: (id, params) => api.get(`/products/${id}/stock-movement`, { params }),
  create: (data) => api.post('/products', data),
  update: (id, data) => api.put(`/products/${id}`, data),
  adjust: (id, data) => api.post(`/products/${id}/adjust`, data),
  delete: (id) => api.delete(`/products/${id}`),
};

// Per-product color list (multi-color stock module). Endpoints nest
// under /api/products/:productId/colors so the parent FK is implicit
// and permissions cascade naturally from inventory.{view,edit}.
export const productColorAPI = {
  list:        (productId, params = {}) => api.get(`/products/${productId}/colors`, { params }),
  create:      (productId, body) => api.post(`/products/${productId}/colors`, body),
  update:      (productId, colorId, body) => api.put(`/products/${productId}/colors/${colorId}`, body),
  remove:      (productId, colorId) => api.delete(`/products/${productId}/colors/${colorId}`),
  // Bulk replace — used by the product form's Save flow when the user
  // edits the colors panel as a whole. Body: { colors: [{ color_id?,
  // color_name, opening_stock?, low_stock_alert? }] }.
  bulkReplace: (productId, colors) => api.post(`/products/${productId}/colors/bulk`, { colors }),
};

// Purchases
export const purchaseAPI = {
  getAll: (params) => api.get('/purchases', { params }),
  getById: (id) => api.get(`/purchases/${id}`),
  checkSupplierBill: (params) => api.get('/purchases/check-supplier-bill', { params }),
  create: (data) => api.post('/purchases', data),
  update: (id, data) => api.put(`/purchases/${id}`, data),
  cancel: (id) => api.post(`/purchases/${id}/cancel`),
};

// Purchase bill drafts — Hold/Recall flow. Same isolation as sales drafts:
// drafts live in their own table (purchase_bill_drafts) so they NEVER
// appear in GSTR-2/aging/supplier-ledger and never touch stock.
export const purchaseDraftAPI = {
  list:   ()        => api.get('/purchase-drafts'),
  get:    (id)      => api.get(`/purchase-drafts/${id}`),
  create: (data)    => api.post('/purchase-drafts', data),
  update: (id, d)   => api.put(`/purchase-drafts/${id}`, d),
  delete: (id)      => api.delete(`/purchase-drafts/${id}`),
};

// Sales
export const salesAPI = {
  getAll: (params) => api.get('/sales', { params }),
  getById: (id) => api.get(`/sales/${id}`),
  create: (data) => api.post('/sales', data),
  update: (id, data) => api.put(`/sales/${id}`, data),
  cancel: (id) => api.post(`/sales/${id}/cancel`),
};

// Sales bill drafts — Hold/Recall flow. Drafts live in their own table
// (sales_bill_drafts), so they NEVER appear in GSTR-1/3B/ledger/reports
// and never decrement stock. Recall = load draft → resume in form →
// save → drafts row is deleted (consumes a real bill_number only at
// commit time, not at hold time).
export const salesDraftAPI = {
  list:   ()        => api.get('/sales-drafts'),
  get:    (id)      => api.get(`/sales-drafts/${id}`),
  create: (data)    => api.post('/sales-drafts', data),
  update: (id, d)   => api.put(`/sales-drafts/${id}`, d),
  delete: (id)      => api.delete(`/sales-drafts/${id}`),
};

// Sales Returns — credit notes. getReferenceBill fetches the original sales
// bill's items so the return form can pre-populate lines for "return this bill".
export const salesReturnAPI = {
  getAll: (params) => api.get('/sales-returns', { params }),
  getById: (id) => api.get(`/sales-returns/${id}`),
  getReferenceBill: (salesBillId) => api.get(`/sales-returns/reference/${salesBillId}`),
  create: (data) => api.post('/sales-returns', data),
  update: (id, data) => api.put(`/sales-returns/${id}`, data),
  cancel: (id) => api.post(`/sales-returns/${id}/cancel`),
};

// Purchase Returns — debit notes. Mirrors salesReturnAPI.
export const purchaseReturnAPI = {
  getAll: (params) => api.get('/purchase-returns', { params }),
  getById: (id) => api.get(`/purchase-returns/${id}`),
  getReferenceBill: (purchaseBillId) => api.get(`/purchase-returns/reference/${purchaseBillId}`),
  create: (data) => api.post('/purchase-returns', data),
  update: (id, data) => api.put(`/purchase-returns/${id}`, data),
  cancel: (id) => api.post(`/purchase-returns/${id}/cancel`),
};

// Payments
export const paymentAPI = {
  getAll: (params) => api.get('/payments', { params }),
  getById: (id) => api.get(`/payments/${id}`),
  create: (data) => api.post('/payments', data),
  // Audit C4 — atomic edit endpoint. Backend cancels the original receipt,
  // reverses its vouchers, and creates a replacement inside a single
  // transaction. New transaction_number is minted; the cancelled row stays
  // in the audit trail with cancellation_reason "Edited".
  update: (id, data) => api.put(`/payments/${id}`, data),
  cancel: (id) => api.post(`/payments/${id}/cancel`),
  getUnpaidBills: (params) => api.get('/payments/unpaid-bills', { params }),
  // Preview the next auto-generated transaction number for the type.
  // Server-side, the real number is allocated atomically inside create().
  nextNumber: (type /* 'Receipt' | 'Payment' */) =>
    api.get('/payments/next-number', { params: { type } }),
};

// Reports
export const reportAPI = {
  // All four dashboard endpoints accept optional { from, to, period } query
  // params so the page can refetch when the user clicks 7D/30D/90D/FY. The
  // server filters by these when provided; endpoints that haven't been wired
  // yet simply ignore the unknown keys, so passing is always safe.
  getDashboard: (params) => api.get('/reports/dashboard', { params }),
  // Aggregates for sparklines + chart tiles. Pass `interval=day|week|month`
  // and `periods=N` to control bucket size and how many trailing buckets
  // come back. Same response shape regardless of interval — each row has
  // sales/purchases/receipts/payments/profit fields.
  getDashboardSeries: (params) => api.get('/reports/dashboard/series', { params }),
  // Actionable insights for the dashboard — top overdue parties, bills due soon,
  // top sellers this week, dead stock, cheques pending. Lightweight JSON,
  // each list capped at 5-10 items.
  getDashboardInsights: (params) => api.get('/reports/dashboard/insights', { params }),
  // Editorial dashboard's deep business metrics: cash position, runway,
  // working capital, DSO/DPO/DIO/CCC, customer concentration, inventory
  // turnover, recommended actions. Slower than the lightweight stats —
  // typically 200-400ms on a populated DB.
  getDashboardBusiness: (params) => api.get('/reports/dashboard/business', { params }),
  getSalesReport: (params) => api.get('/reports/sales', { params }),
  // Sales aggregated per salesman — one row per credited salesman over the
  // filtered period (counts, taxable, GST, gross, paid/outstanding, profit,
  // and an indicative commission). Read-only roll-up; computes no new money.
  getSalesBySalesman: (params) => api.get('/reports/sales-by-salesman', { params }),
  getPurchaseReport: (params) => api.get('/reports/purchases', { params }),
  getStockReport: (params) => api.get('/reports/stock', { params }),
  // Legacy alias — kept for callers we haven't migrated yet (Dashboard etc).
  // The new structured two-column P&L is exported as `profitLoss` below alongside
  // trialBalance/balanceSheet, with a structured two-column response.
  getProfitLoss: (params) => api.get('/reports/profit-loss', { params }),
  getPartyOutstanding: (params) => api.get('/reports/party-outstanding', { params }),
  getAging: (params) => api.get('/reports/aging', { params }),
  // Bill-level outstanding lists. Cursor pagination via page+limit so
  // useVirtualizedReport can chunk-load 10k+ rows.
  billsReceivable:       (params) => api.get('/reports/bills-receivable', { params }),
  billsPayable:          (params) => api.get('/reports/bills-payable',    { params }),
  exportBillsReceivable: (params) => api.get('/reports/bills-receivable/export', { params, responseType: 'blob' }),
  exportBillsPayable:    (params) => api.get('/reports/bills-payable/export',    { params, responseType: 'blob' }),
  // JSON dump used by the client-side PDF exporter — returns the full
  // filtered result set in one shot (server bumps the limit cap to 10k).
  exportBillsReceivableData: (params) => api.get('/reports/bills-receivable/export-data', { params }),
  exportBillsPayableData:    (params) => api.get('/reports/bills-payable/export-data',    { params }),
  // R10 — Monthly summary (sales | purchase | combined). Single endpoint,
  // mode parameter selects shape. Frontend wrappers preset the mode.
  monthlySummary:        (params) => api.get('/reports/monthly-summary', { params }),
  // R11 — Product item-level detail. Two endpoints, mirror shape.
  productSalesItems:     (params) => api.get('/reports/product-sales-items',    { params }),
  productPurchaseItems:  (params) => api.get('/reports/product-purchase-items', { params }),
  getGstr1: (params) => api.get('/reports/gstr1', { params }),
  getGstr3b: (params) => api.get('/reports/gstr3b', { params }),
  // Phase R1 — Trial Balance + Balance Sheet + Profit & Loss
  // (P&L moved here from reportController; new shape is two-column
  // classic accounting-style with optional comparative period.)
  trialBalance: (params) => api.get('/reports/trial-balance',  { params }),
  balanceSheet: (params) => api.get('/reports/balance-sheet',  { params }),
  profitLoss:   (params) => api.get('/reports/profit-loss',    { params }),
  // Phase R2 — Cash Flow (classic accounting-style three-level drill: register →
  // month → group) + Aging.
  cashFlowMonthly:    (params) => api.get('/reports/cash-flow/monthly', { params }),
  cashFlowMonth:      (params) => api.get('/reports/cash-flow/month',   { params }),
  cashFlowGroup:      (params) => api.get('/reports/cash-flow/group',   { params }),
  // Fund Flow — classic accounting-style three-level drill.
  fundFlowMonthly:    (params) => api.get('/reports/fund-flow/monthly', { params }),
  fundFlow:           (params) => api.get('/reports/fund-flow',         { params }),
  dayBook:            (params) => api.get('/reports/day-book',           { params }),
  // Phase R3 — Operational summaries (Sales/Purchase Registers folded
  // into the canonical /reports/sales and /reports/purchases above).
  hsnSummary:         (params) => api.get('/reports/hsn-summary',        { params }),
  movers:             (params) => api.get('/reports/movers',             { params }),
  stockVelocity:      (params) => api.get('/reports/stock-velocity',     { params }),
  // Phase Godown — multi-warehouse reports
  transferRegister:   (params) => api.get('/reports/transfer-register',  { params }),
  godownValuation:    (params) => api.get('/reports/godown-valuation',   { params }),
  // Multi-color stock breakdown — one row per (multi-color product,
  // color). Drives the standalone Stock by Color report and feeds the
  // expandable rows in the main Stock Report.
  stockByColor:       (params) => api.get('/reports/stock-by-color',     { params }),
  // Party Lapse — suppliers who stopped supplying / customers who
  // stopped buying, bucketed by days quiet. `direction` is
  // 'supplier' | 'customer'.
  partyLapse:         (params) => api.get('/reports/party-lapse',        { params }),
  exportPartyLapse:   (params) => api.get('/reports/party-lapse/export', { params, responseType: 'blob', timeout: 300000 }),
  // Top Parties — ranked customers / suppliers over a date range.
  topParties:         (params) => api.get('/reports/top-parties',        { params }),
  exportTopParties:   (params) => api.get('/reports/top-parties/export', { params, responseType: 'blob', timeout: 300000 }),

  // Filter-aware XLSX exports — SAME filter shape as the JSON endpoints above.
  // The server applies the filters, fetches ALL matching rows (no page limit),
  // and streams an xlsx with a totals row. Honors date range, party, status, etc.
  exportSalesReport: (params) => api.get('/reports/sales/export', { params, responseType: 'blob', timeout: 300000 }),
  exportPurchaseReport: (params) => api.get('/reports/purchases/export', { params, responseType: 'blob', timeout: 300000 }),
  exportStockReport: (params) => api.get('/reports/stock/export', { params, responseType: 'blob', timeout: 300000 }),
  exportPartyOutstanding: (params) => api.get('/reports/party-outstanding/export', { params, responseType: 'blob', timeout: 300000 }),
  exportAging: (params) => api.get('/reports/aging/export', { params, responseType: 'blob', timeout: 300000 }),
  exportGstr1: (params) => api.get('/reports/gstr1/export', { params, responseType: 'blob', timeout: 300000 }),
  exportGstr3b: (params) => api.get('/reports/gstr3b/export', { params, responseType: 'blob', timeout: 300000 }),
};

// Settings
// Notifications — smart bell panel + per-user preferences. See
// server/notifications/* for the full design (detectors, state diff,
// snooze rules). All endpoints scoped to the current user; no
// cross-user reads.
export const notificationsAPI = {
  list:           ()                       => api.get('/notifications'),
  count:          ()                       => api.get('/notifications/count'),
  action:         (key, op, opts = {})     => api.post(`/notifications/${encodeURIComponent(key)}/action`, { op, ...opts }),
  markAllSeen:    ()                       => api.post('/notifications/mark-all-seen'),
  getSettings:    ()                       => api.get('/notifications/settings'),
  updateSettings: (data)                   => api.put('/notifications/settings', data),
};

// Compliance audit log — read-only API. Writes happen server-side inside
// the operation that produced the event (settings save / voucher save).
export const complianceAPI = {
  auditLog: (params = {})  => api.get('/compliance/audit-log', { params }),
};

// WhatsApp delivery — Web (Baileys) + official Cloud-API. Status/send are
// available to any operator (the send surfaces poll status to decide auto-send
// vs. deep-link fallback); the rest are Super-Admin config endpoints.
// Card machine (Paytm EDC): send the bill amount to the machine and wait.
export const cardMachineAPI = {
  config:       () => api.get('/card-machine/config'),
  getSettings:  () => api.get('/card-machine/settings'),
  saveSettings: (data) => api.put('/card-machine/settings', data),
  test:         (data) => api.post('/card-machine/test', data),
  charge:       (amount, bill_ref) => api.post('/card-machine/charges', { amount, bill_ref }),
  check:        (id) => api.get(`/card-machine/charges/${id}`),
  abandon:      (id) => api.post(`/card-machine/charges/${id}/abandon`),
  link:         (id, sales_bill_id) => api.post(`/card-machine/charges/${id}/link`, { sales_bill_id }),
  unbilled:     () => api.get('/card-machine/charges/unbilled'),
  dismiss:      (id) => api.post(`/card-machine/charges/${id}/dismiss`),
};

export const whatsappAPI = {
  status:       () => api.get('/whatsapp/status'),
  send:         (payload) => api.post('/whatsapp/send', payload),
  getSettings:  () => api.get('/whatsapp/settings'),
  saveSettings: (data) => api.put('/whatsapp/settings', data),
  connect:      () => api.post('/whatsapp/connect'),
  logout:       () => api.post('/whatsapp/logout'),
  test:         (to) => api.post('/whatsapp/test', { to }),
  outbox:       () => api.get('/whatsapp/outbox'),
};

export const settingsAPI = {
  getSystem: () => api.get('/settings/system'),
  updateSystem: (data) => api.put('/settings/system', data),
  // Unauthenticated discovery endpoint — hostname, port, every LAN IPv4
  // the host advertises, ready-made http://ip:port URLs, and the live
  // active-client count. Powers the LAN & Network settings page.
  serverInfo: () => api.get('/server-info'),
  // LAN connected-device admin.
  lanClients: () => api.get('/settings/lan-clients'),
  disconnectLanClient: (ip) => api.post('/settings/lan-clients/disconnect', { ip }),
  allowLanClient: (ip) => api.post('/settings/lan-clients/allow', { ip }),
  getBarcode: () => api.get('/settings/barcode'),
  updateBarcode: (data) => api.put('/settings/barcode', data),
  getUsers: () => api.get('/settings/users'),
  createUser: (data) => api.post('/settings/users', data),
  updateUser: (id, data) => api.put(`/settings/users/${id}`, data),
  deleteUser: (id) => api.delete(`/settings/users/${id}`),
  getRoles: () => api.get('/settings/roles'),
  // Flip per-role capability flags. Payload accepts:
  //   { can_enter_backdated: boolean }
  updateRolePolicy: (roleId, data) => api.patch(`/settings/roles/${roleId}`, data),
  // Payload is { categories, password, confirmation } — backend re-verifies admin's
   // password and requires the user to type "DELETE" before wiping data.
  cleanupData: (payload) => api.post('/settings/cleanup', payload),

  // ── Self-service profile (My Account) ──
  getMyProfile: () => api.get('/settings/profile'),
  updateMyProfile: (data) => api.put('/settings/profile', data),

  // ── Branding asset uploads. Pass a File from <input type="file">. ──
  uploadLogo: (file) => {
    const fd = new FormData(); fd.append('file', file);
    return api.post('/settings/branding/logo', fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
  },
  uploadSignature: (file) => {
    const fd = new FormData(); fd.append('file', file);
    return api.post('/settings/branding/signature', fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
  },
  // Image URLs the <img> tag can render. axios baseURL contains '/api',
  // so we return a relative path including '/api/' so it works whether
  // the React app is served from the same origin or via the Vite proxy.
  logoUrl:      () => `/api/settings/branding/logo?t=${Date.now()}`,
  signatureUrl: () => `/api/settings/branding/signature?t=${Date.now()}`,
  removeLogo:      () => api.delete('/settings/branding/logo'),
  removeSignature: () => api.delete('/settings/branding/signature'),
};

// Backup & Restore
export const backupAPI = {
  list: () => api.get('/backup/list'),
  create: () => api.post('/backup/create', {}, { responseType: 'blob', timeout: 300000 }),
  download: (filename) => api.get(`/backup/download/${filename}`, { responseType: 'blob', timeout: 300000 }),
  delete: (filename) => api.delete(`/backup/${filename}`),
  restore: (fileOrFilename, onProgress) => {
    if (typeof fileOrFilename === 'string') {
      return api.post('/backup/restore', { filename: fileOrFilename }, { timeout: 300000 });
    }
    const formData = new FormData();
    formData.append('file', fileOrFilename);
    return api.post('/backup/restore', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 300000,
      onUploadProgress: (e) => {
        if (onProgress && e.total) onProgress(Math.round((e.loaded * 100) / e.total));
      },
    });
  },
  getSettings: () => api.get('/backup/settings'),
  updateSettings: (data) => api.put('/backup/settings', data),
};

// Import/Export
export const dataAPI = {
  // params lets the caller pass { search, category_id, stock_status, status }
  // so the exported workbook reflects whatever filters are on-screen.
  exportExcel: (module, params = {}) => api.get(`/data/export/${module}`, { params, responseType: 'blob', timeout: 300000 }),
  downloadTemplate: (module) => api.get(`/data/template/${module}`, { responseType: 'blob' }),
  downloadFailedReport: (errors) => api.post('/data/failed-report', { errors }, { responseType: 'blob' }),
  importExcel: (module, file, onProgress) => {
    const formData = new FormData();
    formData.append('file', file);
    return api.post(`/data/import/${module}`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 300000,
      onUploadProgress: (e) => {
        if (onProgress && e.total) onProgress(Math.round((e.loaded * 100) / e.total));
      },
    });
  },
  // Post-import: regenerate barcodes for product_ids that had blank Barcode
  // cells in the import file (the server sets them to auto-generated values
  // during import, and this call re-rolls them after the user confirms).
  regenerateBarcodes: (productIds) =>
    api.post('/data/regenerate-barcodes', { product_ids: productIds }),
};

// TallyPrime Sync — config, file-based export, live HTTP push/pull.
// Not all endpoints are implemented server-side yet; see TALLY_INTEGRATION.md
// for status. The client exposes the full surface so the UI can be built
// against it and stubs can be filled in incrementally.
export const tallyAPI = {
  getConfig: () => api.get('/tally/config'),
  updateConfig: (data) => api.put('/tally/config', data),
  testConnection: (data) => api.post('/tally/test-connection', data),
  exportMastersXML: (params = {}) =>
    api.get('/tally/export/masters', { params, responseType: 'blob', timeout: 300000 }),
  exportVouchersXML: (params = {}) =>
    api.get('/tally/export/vouchers', { params, responseType: 'blob', timeout: 300000 }),
  importXML: (file, onProgress) => {
    const formData = new FormData();
    formData.append('file', file);
    return api.post('/tally/import', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 300000,
      onUploadProgress: (e) => {
        if (onProgress && e.total) onProgress(Math.round((e.loaded * 100) / e.total));
      },
    });
  },
  pushLive: (data) => api.post('/tally/live/push', data, { timeout: 300000 }),
  pullLive: (data) => api.post('/tally/live/pull', data, { timeout: 300000 }),
  getSyncLogs: (params) => api.get('/tally/sync-logs', { params }),
};

export const printAPI = {
  list:       (params = {}) => api.get('/print/profiles', { params }),
  getById:    (id)           => api.get(`/print/profiles/${id}`),
  getDefault: (docType)      => api.get(`/print/profiles/default/${docType}`),
  create:     (data)         => api.post('/print/profiles', data),
  update:     (id, data)     => api.put(`/print/profiles/${id}`, data),
  remove:     (id)           => api.delete(`/print/profiles/${id}`),
  duplicate:  (id)           => api.post(`/print/profiles/${id}/duplicate`),
};

export const journalAPI = {
  list:    (params = {}) => api.get('/journal-vouchers', { params }),
  getById: (id)          => api.get(`/journal-vouchers/${id}`),
  create:  (data)        => api.post('/journal-vouchers', data),
  update:  (id, data)    => api.put(`/journal-vouchers/${id}`, data),
  remove:  (id, reason)  => api.delete(`/journal-vouchers/${id}`, { data: { reason } }),
};

export const ledgerAPI = {
  listAccounts:           (params = {}) => api.get('/ledger/accounts', { params }),
  integrity:              () => api.get('/ledger/integrity'),
  autoReceiptIntegrity:   () => api.get('/ledger/auto-receipt-integrity'),
  unposted:               () => api.get('/ledger/unposted'),
  reconcile:              () => api.post('/ledger/reconcile'),
  // Voucher-level statement of one ledger over a date range. Backs the
  // Customer Statement / Supplier Statement / Ledger pages — all three
  // call the SAME endpoint via different access paths (direct or
  // party→ledger resolution server-side).
  statement:              (ledgerId, params = {}) => api.get(`/ledger/statement/${ledgerId}`, { params }),
  statementByParty:       (partyId,  params = {}) => api.get(`/ledger/statement/by-party/${partyId}`, { params }),
};

// Banks — bank-flavoured surface over ledger accounts under the
// 'Bank Accounts' / 'Bank OD A/c' sub-groups.
export const bankAPI = {
  // List with optional include_inactive=true (used by the management
  // page so the operator can see + reactivate retired banks). Picker
  // surfaces (BankLedgerSelect) leave the flag off so they only see
  // active banks.
  list:           (params = {})          => api.get('/banks', { params }),
  statement:      (ledgerId, params = {}) => api.get(`/banks/${ledgerId}/statement`, { params }),
  // Cross-bank reconciliation. Accepts { status: 'uncleared'|'cleared'|'all',
  // bank_id, from_date, to_date }.
  reconciliation: (params = {})          => api.get('/banks/reconciliation', { params }),
  markCleared:    (txnId, body = {})     => api.post(`/banks/clear/${txnId}`, body),
  markUncleared:  (txnId)                => api.post(`/banks/unclear/${txnId}`),

  // Lifecycle. The server enforces all the safety rules (uniqueness,
  // sub_group reclassification needs zero entries, system ledgers can't
  // deactivate, deletion needs zero references). The UI just calls and
  // displays whatever the server says.
  create:         (body)                 => api.post('/banks', body),
  update:         (ledgerId, body)       => api.patch(`/banks/${ledgerId}`, body),
  remove:         (ledgerId)             => api.delete(`/banks/${ledgerId}`),
};

// Cheques — register + lifecycle (deposit / clear / bounce / cancel /
// reopen). All financial impact goes through ledgerPostingService on
// the server, so each lifecycle action commits a real voucher pair
// and returns the up-to-date cheque row.
//
// Filter shape on list():
//   { direction, status, party_id, bank_id, is_pdc, from_date, to_date,
//     search, page, limit }
// Where `status` accepts a comma-separated list ("PENDING,DEPOSITED").
//
// The list response also carries a kpis block populated against the
// FULL filtered set (not just the current page) so the register's KPI
// strip reads the right population numbers regardless of pagination.
export const chequeAPI = {
  list:    (params = {})    => api.get('/cheques', { params }),
  getById: (id)             => api.get(`/cheques/${id}`),
  create:  (body)           => api.post('/cheques', body),
  update:  (id, body)       => api.put(`/cheques/${id}`, body),
  deposit: (id, body = {})  => api.post(`/cheques/${id}/deposit`, body),
  clear:   (id, body = {})  => api.post(`/cheques/${id}/clear`,   body),
  bounce:  (id, body = {})  => api.post(`/cheques/${id}/bounce`,  body),
  cancel:  (id, body = {})  => api.post(`/cheques/${id}/cancel`,  body),
  reopen:  (id)             => api.post(`/cheques/${id}/reopen`),
};

// Loans — same shape as banks, plus per-loan amortization schedule and
// the cross-loan upcoming EMIs view, plus the recordEMI action that
// posts the proper double-entry split (Loan Dr + Interest Dr / Bank Cr).
export const loanAPI = {
  list:           (params = {})          => api.get('/loans', { params }),
  upcoming:       (params = {})          => api.get('/loans/upcoming', { params }),
  calculate:      (params)               => api.get('/loans/calculate', { params }),
  statement:      (ledgerId, params = {}) => api.get(`/loans/${ledgerId}/statement`, { params }),
  schedule:       (ledgerId)             => api.get(`/loans/${ledgerId}/schedule`),
  create:         (body)                 => api.post('/loans', body),
  update:         (ledgerId, body)       => api.patch(`/loans/${ledgerId}`, body),
  remove:         (ledgerId)             => api.delete(`/loans/${ledgerId}`),
  recordEmi:      (ledgerId, body)       => api.post(`/loans/${ledgerId}/emi`, body),
  reverseEmi:     (ledgerId, body = {})  => api.post(`/loans/${ledgerId}/emi/reverse`, body),
};

export const importsAPI = {
  list:    () => api.get('/imports'),
  getById: (id) => api.get(`/imports/${id}`),
  create:  (formData) => api.post('/imports', formData, { headers: { 'Content-Type': 'multipart/form-data' } }),
  confirm: (id, choices) => api.post(`/imports/${id}/confirm`, choices || {}),
  cancel:  (id) => api.post(`/imports/${id}/cancel`),
  // Auth'd blob download. A plain <a href> wouldn't carry the JWT, so the
  // endpoint would 401. Return the blob; caller triggers the save.
  rejectedRowsBlob: (id) =>
    api.get(`/imports/${id}/rejected-rows`, { responseType: 'blob' }),
};

export const tallyMappingAPI = {
  list:    () => api.get('/tally/ledger-mapping'),
  suggest: (names) => api.get('/tally/ledger-mapping/suggest', { params: { names: names.join(',') } }),
  save:    (mappings) => api.post('/tally/ledger-mapping', { mappings }),
};

// Godowns — physical storage locations. CRUD lives in Settings.
// `getAll` is unfiltered by allowed_godowns deliberately (the form needs
// labels for any godown a bill might reference); the list dropdown in
// bill forms applies its own client-side filter to user.allowed_godowns.
export const godownAPI = {
  getAll:     (params) => api.get('/godowns', { params }),
  getById:    (id) => api.get(`/godowns/${id}`),
  create:     (data) => api.post('/godowns', data),
  update:     (id, data) => api.put(`/godowns/${id}`, data),
  setDefault: (id) => api.post(`/godowns/${id}/default`),
  delete:     (id) => api.delete(`/godowns/${id}`),
};

// Salesman master — the managed list of sales staff credited on bills.
// `getAll` without params returns only active salesmen (what the Sales Bill
// form dropdown wants); pass { include_inactive: 'true' } on the settings
// management page to also list deactivated ones. Pure attribution — none of
// these endpoints touch any bill total or ledger.
export const salesmanAPI = {
  getAll:  (params) => api.get('/salesmen', { params }),
  getById: (id) => api.get(`/salesmen/${id}`),
  create:  (data) => api.post('/salesmen', data),
  update:  (id, data) => api.put(`/salesmen/${id}`, data),
  delete:  (id) => api.delete(`/salesmen/${id}`),
};

// Staff attendance — staff punch from their own phones (staff.zehenapp.com);
// this is the owner's side: rules, roster, register and corrections.
// Payroll — salary from attendance. Every figure is worked out on the server
// (services/payroll.js); the UI only shows it and sends the owner's choices.
export const payrollAPI = {
  // The owner's one screen: who is owed what, pay them, give money.
  home:            () => api.get('/payroll/home'),
  givePerson:      (staffId, data) => api.post(`/payroll/people/${staffId}/give`, data),
  payPerson:       (staffId, data) => api.post(`/payroll/people/${staffId}/pay`, data),
  statement:       (staffId, params) => api.get(`/payroll/people/${staffId}/statement`, { params }),
  payAll:          (data) => api.post('/payroll/pay-all', data),
  getSettings:     () => api.get('/payroll/settings'),
  saveSettings:    (data) => api.put('/payroll/settings', data),
  structures:      () => api.get('/payroll/structures'),
  saveStructure:   (staffId, data) => api.put(`/payroll/structures/${staffId}`, data),
  deleteStructure: (structureId) => api.delete(`/payroll/structures/item/${structureId}`),
  getRun:          (period) => api.get(`/payroll/runs/${period}`),
  saveLine:        (period, staffId, data) => api.put(`/payroll/runs/${period}/lines/${staffId}`, data),
  finalize:        (period) => api.post(`/payroll/runs/${period}/finalize`),
  reopen:          (period) => api.post(`/payroll/runs/${period}/reopen`),
  pay:             (period, data) => api.post(`/payroll/runs/${period}/pay`, data),
  payments:        (period) => api.get(`/payroll/runs/${period}/payments`),
  voidPayment:     (id, reason) => api.post(`/payroll/payments/${id}/void`, { reason }),
  advances:        () => api.get('/payroll/advances'),
  giveAdvance:     (data) => api.post('/payroll/advances', data),
  updateAdvance:   (id, data) => api.put(`/payroll/advances/${id}`, data),
  voidAdvance:     (id, reason) => api.post(`/payroll/advances/${id}/void`, { reason }),
  // Staff accounts (settle-up): money given any day, settlement for any range.
  accounts:        () => api.get('/payroll/accounts'),
  account:         (staffId) => api.get(`/payroll/accounts/${staffId}`),
  giveMoney:       (staffId, data) => api.post(`/payroll/accounts/${staffId}/give`, data),
  previewSettle:   (staffId, data) => api.post(`/payroll/accounts/${staffId}/preview`, data),
  settle:          (staffId, data) => api.post(`/payroll/accounts/${staffId}/settle`, data),
  voidMoney:       (id, reason) => api.post(`/payroll/money/${id}/void`, { reason }),
  cancelSettlement:(id, reason) => api.post(`/payroll/settlements/${id}/cancel`, { reason }),
};

export const staffAttendanceAPI = {
  getSettings:    () => api.get('/staff-attendance/settings'),
  saveSettings:   (data) => api.put('/staff-attendance/settings', data),
  syncNow:        () => api.post('/staff-attendance/sync'),
  listStaff:      () => api.get('/staff-attendance/staff'),
  getStaff:       (id) => api.get(`/staff-attendance/staff/${id}`),
  createStaff:    (data) => api.post('/staff-attendance/staff', data),
  updateStaff:    (id, data) => api.put(`/staff-attendance/staff/${id}`, data),
  setPin:         (id, pin) => api.post(`/staff-attendance/staff/${id}/pin`, { pin }),
  resetDevice:    (id) => api.post(`/staff-attendance/staff/${id}/reset-device`),
  importSalesmen: () => api.post('/staff-attendance/staff/import-salesmen'),
  getRegister:    (params) => api.get('/staff-attendance/register', { params }),
  getSelfie:      (punchId) => api.get(`/staff-attendance/punches/${punchId}/selfie`, { responseType: 'blob' }),
  addPunch:       (data) => api.post('/staff-attendance/punches', data),
  bulkPunches:    (data) => api.post('/staff-attendance/punches/bulk', data),
  addLeave:       (data) => api.post('/staff-attendance/leaves', data),
  voidLeave:      (leaveId, reason) => api.post(`/staff-attendance/leaves/${leaveId}/void`, { reason }),
  voidPunch:      (punchId, reason) => api.post(`/staff-attendance/punches/${punchId}/void`, { reason }),
};

// Membership (loyalty) module. Plans are the reusable tiers (managed in
// Settings → Membership Plans); memberships are per-customer enrolments.
// `plans.getAll` without params returns only active plans (what the enrolment
// picker wants); pass { include_inactive: 'true' } on the management page.
// None of these endpoints touch any bill total or ledger — loyalty metadata only.
export const membershipAPI = {
  // Plans
  getPlans:    (params) => api.get('/membership/plans', { params }),
  getPlan:     (id) => api.get(`/membership/plans/${id}`),
  createPlan:  (data) => api.post('/membership/plans', data),
  updatePlan:  (id, data) => api.put(`/membership/plans/${id}`, data),
  deletePlan:  (id) => api.delete(`/membership/plans/${id}`),
  // Memberships
  getMembers:      (params) => api.get('/membership/memberships', { params }),
  getByParty:      (partyId) => api.get(`/membership/memberships/by-party/${partyId}`),
  getPoints:       (id) => api.get(`/membership/memberships/${id}/points`),
  getReport:       (params) => api.get('/membership/report', { params }),
  enroll:          (data) => api.post('/membership/memberships', data),
  bulkEnroll:      (data) => api.post('/membership/memberships/bulk-enroll', data),
  updateMember:    (id, data) => api.put(`/membership/memberships/${id}`, data),
  deleteMember:    (id) => api.delete(`/membership/memberships/${id}`),
};

// Indian states reference list — backs the state-picker dropdowns on
// Company Profile + onboarding wizard. List is server-driven so an
// admin can edit the table directly; falls back to the built-in
// INDIAN_STATES const in useIndianStates if the server is unreachable.
export const statesAPI = {
  list: () => api.get('/states'),
};

// Per-user report favorites. The hub page + the nav dropdown both
// read from a Zustand store that calls these endpoints and caches
// the resulting id list — so consumers should hit the store, not
// these endpoints, except when initially hydrating or when the
// store calls through.
export const favoritesAPI = {
  list:   () => api.get('/user/favorites'),
  pin:    (reportId) => api.post(`/user/favorites/${reportId}`),
  unpin:  (reportId) => api.delete(`/user/favorites/${reportId}`),
};

// Per-user UI preferences — appearance, home/dashboard layout, grid
// columns. Values are opaque JSON owned by the client; the server only
// stores them against the signed-in user. Consumers should go through
// src/store/prefSync.js rather than calling these directly, so the
// local copy, the debounce and the offline queue stay in one place.
export const preferencesAPI = {
  list:     () => api.get('/user/preferences'),
  put:      (key, value) => api.put(`/user/preferences/${encodeURIComponent(key)}`, { value }),
  putMany:  (values) => api.put('/user/preferences', { values }),
  remove:   (key) => api.delete(`/user/preferences/${encodeURIComponent(key)}`),
  clear:    () => api.delete('/user/preferences'),
};

// Stock transfers between godowns. Lifecycle is Draft → In-Transit →
// Received (or → Cancelled from Draft/In-Transit). Server enforces all
// transitions; the UI just exposes the buttons.
export const stockTransferAPI = {
  getAll:  (params) => api.get('/stock-transfers', { params }),
  getById: (id) => api.get(`/stock-transfers/${id}`),
  create:  (data) => api.post('/stock-transfers', data),
  submit:  (id) => api.post(`/stock-transfers/${id}/submit`),
  receive: (id, data) => api.post(`/stock-transfers/${id}/receive`, data || {}),
  cancel:  (id, reason) => api.post(`/stock-transfers/${id}/cancel`, { reason }),
};

// Batches (Commit 5) — list of every batch in the system, per-batch
// detail (movement + stock-by-godown + bills-touched), and the bucketed
// expiry report. Read-only API; mutations live on the bill controllers.
export const batchAPI = {
  list:         (params) => api.get('/batches', { params }),
  getById:      (id)     => api.get(`/batches/${id}`),
  expiryReport: (params) => api.get('/batches/expiry-report', { params }),
};

// Expenses — Indirect-Expense voucher entry. Header lives in
// expense_vouchers, lines in expense_voucher_items; every Dr/Cr leg is
// posted by ledgerPostingService just like every other voucher type.
//
// list() accepts { from_date, to_date, party_id, expense_ledger_id,
// payment_mode, search, include_cancelled, page, limit } and returns
// { total, page, limit, sum_total, data }.
//
// summary() returns by-head, by-month, by-party rollups for the
// Expense Report page. cancel() is the soft-delete (posts a reversing
// entry); update() is reverse + repost.
// ── Multi-company directory ─────────────────────────────────────────
//
// listPublic() is fired by the login screen BEFORE any token exists,
// so the picker can show available companies. It returns minimal
// metadata (id, name, logo, accent) — no GSTIN/address.
// All other endpoints require auth.
export const companyAPI = {
  // Public — used pre-login to populate the picker.
  listPublic: () => api.get('/companies/list-public'),
  // Authenticated — full metadata for the topbar + Manage page.
  list:    (params = {}) => api.get('/companies', { params }),
  create:  (data) => api.post('/companies', data),
  update:  (id, data) => api.patch(`/companies/${id}`, data),
  archive: (id) => api.delete(`/companies/${id}`),
  // Irreversible hard-delete. Drops the per-company PostgreSQL DB +
  // master row + branding files. Server requires { confirm_name } to
  // match the company's name exactly — type it in the modal.
  hardDelete: (id, confirm_name) => api.post(`/companies/${id}/hard-delete`, { confirm_name }),
  // Download an encrypted backup of a specific company. Works for any
  // company regardless of which one the caller is currently in.
  backup: (id) => api.post(`/companies/${id}/backup`, {}, { responseType: 'blob', timeout: 300000 }),
  // Master cap — Developer Settings reads/writes via these.
  getMaxCap: () => api.get('/companies/settings/max-cap'),
  setMaxCap: (n) => api.put('/companies/settings/max-cap', { dev_max_companies: n }),
};

export const expenseAPI = {
  list:       (params = {}) => api.get('/expenses', { params }),
  getById:    (id)          => api.get(`/expenses/${id}`),
  create:     (data)        => api.post('/expenses', data),
  update:     (id, data)    => api.put(`/expenses/${id}`, data),
  cancel:     (id, reason)  => api.post(`/expenses/${id}/cancel`, { reason }),
  nextNumber: (date)        => api.get('/expenses/next-number', { params: date ? { date } : {} }),
  summary:    (params = {}) => api.get('/expenses/summary', { params }),
};

export default api;
