'use strict';
/*
 * Card machine — send the bill amount to the shop's card machine and wait
 * for the customer to pay on it. Provider today: Paytm EDC.
 *
 * Every send is a row in card_payments BEFORE it reaches the machine, so a
 * payment that went through is never lost: if ZEHEN closes mid-wait, the
 * sale bill finds the paid-but-unbilled row next time and offers it again.
 * Rows are linked to the sales bill once it saves.
 *
 * Tables (card_machine_settings, card_payments) are created in
 * companySchemaMigrations.js. Raw SQL like payroll/staff attendance.
 */
const crypto = require('crypto');
const paytm = require('./paytm');

const db = () => require('../../config/database');
const q = (sql, replacements) => db().query(sql, { type: db().QueryTypes.SELECT, replacements });
const x = (sql, replacements) => db().query(sql, { replacements });

const DEFAULTS = {
  enabled: false,
  provider: 'paytm',
  environment: 'production', // production | staging
  mid: '',
  tid: '',
  merchant_key: '',
  channel_id: 'EDC',
  checksum_style: 'json',    // set by Test — see paytm.js
  modes: ['Card', 'UPI'],    // bill payment modes that show the Send button
  machine_name: 'Paytm machine',
};

async function getConfig() {
  const rows = await q('SELECT config FROM card_machine_settings WHERE id = 1').catch(() => []);
  return { ...DEFAULTS, ...(rows[0] && rows[0].config) };
}

const mask = (k) => (k ? `••••••••••••${String(k).slice(-4)}` : '');

/** What the sale bill needs — no secrets. */
async function publicConfig() {
  const c = await getConfig();
  return {
    enabled: !!(c.enabled && c.mid && c.tid && c.merchant_key),
    provider: c.provider,
    machine_name: c.machine_name || 'Paytm machine',
    modes: Array.isArray(c.modes) && c.modes.length ? c.modes : DEFAULTS.modes,
  };
}

/** Full settings for the owner's setup screen, key masked. */
async function adminConfig() {
  const c = await getConfig();
  return { ...c, merchant_key: '', merchant_key_set: !!c.merchant_key, merchant_key_hint: mask(c.merchant_key) };
}

async function saveConfig(input) {
  const cur = await getConfig();
  const s = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const next = {
    ...cur,
    enabled: !!input.enabled,
    environment: input.environment === 'staging' ? 'staging' : 'production',
    mid: s(input.mid, 64),
    tid: s(input.tid, 16),
    channel_id: s(input.channel_id, 32) || 'EDC',
    machine_name: s(input.machine_name, 40) || 'Paytm machine',
    modes: Array.isArray(input.modes) ? input.modes.filter((m) => ['Card', 'UPI', 'Bank Transfer'].includes(m)) : cur.modes,
  };
  // Blank key = keep the saved one (the form never receives it back).
  if (input.merchant_key && String(input.merchant_key).trim()) next.merchant_key = String(input.merchant_key).trim();
  if (input.checksum_style === 'json' || input.checksum_style === 'params') next.checksum_style = input.checksum_style;
  await x(`INSERT INTO card_machine_settings (id, config, modified_date) VALUES (1, CAST(:c AS jsonb), NOW())
           ON CONFLICT (id) DO UPDATE SET config = EXCLUDED.config, modified_date = NOW()`, { c: JSON.stringify(next) });
  return adminConfig();
}

/** Test with the details on screen (unsaved), falling back to saved ones. */
async function testConnection(input) {
  const cur = await getConfig();
  const cfg = {
    ...cur,
    ...(input || {}),
    merchant_key: (input && input.merchant_key && String(input.merchant_key).trim()) || cur.merchant_key,
  };
  const r = await paytm.test(cfg);
  if (r.ok && r.style && r.style !== cur.checksum_style && cur.merchant_key === cfg.merchant_key) {
    await saveConfig({ ...cur, checksum_style: r.style });
  }
  return r;
}

// ── charges ─────────────────────────────────────────────────────────

function newTxnId() {
  // 8–32 alphanumerics, unique per merchant.
  return `ZH${Date.now()}${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

const rowOut = (r) => r && ({
  id: r.card_payment_id,
  txn_id: r.merchant_txn_id,
  amount: Number(r.amount),
  status: r.status,
  message: r.message || '',
  bill_ref: r.bill_ref,
  sales_bill_id: r.sales_bill_id,
  pay_method: r.pay_method,
  card_last4: r.card_last4,
  rrn: r.rrn,
  created_date: r.created_date,
});

async function getRow(id) {
  return (await q('SELECT * FROM card_payments WHERE card_payment_id = :id', { id }))[0] || null;
}

async function setRow(id, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  await x(`UPDATE card_payments SET ${keys.map((k) => `${k} = :${k}`).join(', ')}, modified_date = NOW()
           WHERE card_payment_id = :id`, { ...fields, id });
}

async function startCharge({ amount, billRef, userId }) {
  const cfg = await getConfig();
  if (!cfg.enabled) throw new Error('The card machine is switched off in settings.');
  const rupees = Math.round(Number(amount) * 100) / 100;
  if (!(rupees > 0)) throw new Error('Enter an amount greater than 0.');
  if (rupees > 1000000) throw new Error('That amount is too large for the card machine.');
  const paise = Math.round(rupees * 100);
  const txnId = newTxnId();
  const txnTime = paytm.istStamp();
  const [ins] = await q(`INSERT INTO card_payments
      (provider, merchant_txn_id, txn_time, amount, status, bill_ref, user_id, created_date, modified_date)
    VALUES ('paytm', :txnId, :txnTime, :amount, 'sending', :billRef, :userId, NOW(), NOW())
    RETURNING card_payment_id`, { txnId, txnTime, amount: rupees, billRef: billRef ? String(billRef).slice(0, 40) : null, userId: userId || null });
  const id = ins.card_payment_id;
  let r;
  try {
    r = await paytm.sale(cfg, { txnId, txnTime, amountPaise: paise, reference: billRef });
  } catch (e) {
    // Network trouble: we can't know if Paytm got it. Keep it pending —
    // the status check settles it either way.
    await setRow(id, { status: 'pending', message: e.message });
    return { ...rowOut(await getRow(id)), warning: e.message };
  }
  if (!r.accepted) {
    await setRow(id, { status: 'failed', message: r.message || 'The machine did not accept the payment.' });
    const out = rowOut(await getRow(id));
    const err = new Error(out.message); err.charge = out; throw err;
  }
  await setRow(id, { status: 'pending', message: 'Waiting for the customer to pay on the machine' });
  return rowOut(await getRow(id));
}

async function checkCharge(id) {
  const row = await getRow(id);
  if (!row) throw new Error('Payment not found.');
  if (['success', 'failed'].includes(row.status)) return rowOut(row);
  const cfg = await getConfig();
  let s;
  try {
    s = await paytm.status(cfg, { txnId: row.merchant_txn_id, txnTime: row.txn_time });
  } catch (e) {
    return { ...rowOut(row), warning: e.message };
  }
  const ageS = (Date.now() - new Date(row.created_date).getTime()) / 1000;
  if (s.state === 'success') {
    // Trust the machine's amount if it differs (never more than we asked).
    await setRow(id, {
      status: 'success', message: 'Paid',
      pay_method: s.payMethod, card_last4: s.cardLast4, rrn: s.rrn, auth_code: s.authCode,
      details: JSON.stringify({ scheme: s.cardScheme, bank: s.bank, acquirementId: s.acquirementId, amountPaise: s.amountPaise }),
    });
  } else if (s.state === 'failed') {
    await setRow(id, { status: 'failed', message: s.message || 'The payment failed on the machine.' });
  } else if (s.state === 'unknown' && ageS > 300) {
    await setRow(id, { status: 'failed', message: 'The machine never received this payment.' });
  } else if (row.status === 'sending') {
    await setRow(id, { status: 'pending' });
  }
  return rowOut(await getRow(id));
}

/** Operator stopped waiting. A later check can still find it paid. */
async function abandonCharge(id) {
  const row = await getRow(id);
  if (row && ['sending', 'pending'].includes(row.status)) {
    await setRow(id, { status: 'abandoned', message: 'Stopped waiting in ZEHEN' });
  }
  return rowOut(await getRow(id));
}

async function linkCharge(id, salesBillId) {
  const row = await getRow(id);
  if (!row) throw new Error('Payment not found.');
  if (row.status !== 'success') throw new Error('Only a completed card payment can be linked to a bill.');
  if (row.sales_bill_id && Number(row.sales_bill_id) !== Number(salesBillId)) throw new Error('This card payment is already on another bill.');
  await setRow(id, { sales_bill_id: Number(salesBillId) });
  return rowOut(await getRow(id));
}

/** Paid on the machine, no bill saved yet (last 2 days). Abandoned rows are
 *  re-checked first — the customer may have finished paying after all. */
async function unbilled() {
  const open = await q(`SELECT card_payment_id FROM card_payments
    WHERE status IN ('abandoned','pending','sending') AND created_date > NOW() - INTERVAL '2 days'
    ORDER BY card_payment_id DESC LIMIT 5`);
  for (const r of open) {
    try {
      const row = await getRow(r.card_payment_id);
      if (row.status === 'abandoned') await setRow(row.card_payment_id, { status: 'pending' });
      const out = await checkCharge(row.card_payment_id);
      if (out.status === 'pending' && row.status === 'abandoned') await setRow(row.card_payment_id, { status: 'abandoned' });
    } catch { /* offline — try next time */ }
  }
  const rows = await q(`SELECT * FROM card_payments
    WHERE status = 'success' AND sales_bill_id IS NULL AND dismissed IS NOT TRUE
      AND created_date > NOW() - INTERVAL '2 days'
    ORDER BY card_payment_id DESC LIMIT 10`);
  return rows.map(rowOut);
}

async function dismiss(id) {
  await setRow(id, { dismissed: true });
  return rowOut(await getRow(id));
}

module.exports = {
  getConfig, publicConfig, adminConfig, saveConfig, testConnection,
  startCharge, checkCharge, abandonCharge, linkCharge, unbilled, dismiss,
};
