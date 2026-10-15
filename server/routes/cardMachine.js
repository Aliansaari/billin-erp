const express = require('express');
const router = express.Router();
const svc = require('../services/cardMachine');
const { authenticateToken } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');

/*
 * Card machine (Paytm EDC). Setup is owner/manager only — the merchant key is
 * a payment secret. Sending an amount needs the same right as saving a bill.
 */
router.use(authenticateToken);

const h = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (e) {
    if (res.headersSent) return;
    const known = e && e.message && !/syntax|column|relation|undefined|null value|violates/i.test(e.message);
    if (!known) console.error('card machine error:', e);
    res.status(known ? 400 : 500).json({
      error: known ? e.message : 'Something went wrong with the card machine. Please try again.',
      ...(e.charge ? { charge: e.charge } : {}),
    });
  }
};

router.get('/config',    h(() => svc.publicConfig()));
router.get('/settings',  requirePermission('settings.manage_company'), h(() => svc.adminConfig()));
router.put('/settings',  requirePermission('settings.manage_company'), h((req) => svc.saveConfig(req.body || {})));
router.post('/test',     requirePermission('settings.manage_company'), h((req) => svc.testConnection(req.body || {})));

router.post('/charges',              requirePermission('sales.create'), h((req) => svc.startCharge({
  amount: req.body && req.body.amount, billRef: req.body && req.body.bill_ref, userId: req.user && req.user.user_id,
})));
router.get('/charges/unbilled',      requirePermission('sales.create'), h(() => svc.unbilled()));
router.get('/charges/:id',           requirePermission('sales.create'), h((req) => svc.checkCharge(Number(req.params.id))));
router.post('/charges/:id/abandon',  requirePermission('sales.create'), h((req) => svc.abandonCharge(Number(req.params.id))));
router.post('/charges/:id/link',     requirePermission('sales.create'), h((req) => svc.linkCharge(Number(req.params.id), req.body && req.body.sales_bill_id)));
router.post('/charges/:id/dismiss',  requirePermission('sales.create'), h((req) => svc.dismiss(Number(req.params.id))));

module.exports = router;
