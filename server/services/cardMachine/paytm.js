'use strict';
/*
 * Paytm card machine (EDC) — "wireless" ECR integration.
 *
 *   Sale:   POST {host}/ecr/payment/request     → the amount pops up on the machine
 *   Status: POST {host}/ecr/V2/payment/status   → poll until paid / failed
 *
 * Docs: paytmpayments.com/docs/api/pos-sale-api, /pos-status-enquiry-api.
 * The checksum is Paytm's standard one (same as their `paytmchecksum` npm
 * package): sha256(data + "|" + salt) + salt, AES-128-CBC with the merchant
 * key and Paytm's fixed IV, base64. Paytm's docs say "checksum of the body"
 * without saying which form, so both are supported:
 *   'json'   — signature over the exact JSON text of `body` (sent verbatim)
 *   'params' — signature over the body's values, sorted by key, joined by |
 * The setup's Test button tries both and remembers the one Paytm accepts.
 */
const crypto = require('crypto');

const HOSTS = {
  production: 'https://securegw-edc.paytmpayments.in',
  staging:    'https://securegw-stage.paytmpayments.in',
};
const IV = '@@@@&&&&####$$$$';
const TIMEOUT_MS = 20000;

function signature(data, key) {
  const salt = crypto.randomBytes(3).toString('base64'); // 4 chars
  const hash = crypto.createHash('sha256').update(`${data}|${salt}`).digest('hex') + salt;
  const cipher = crypto.createCipheriv('aes-128-cbc', Buffer.from(String(key), 'utf8'), IV);
  return cipher.update(hash, 'binary', 'base64') + cipher.final('base64');
}

function paramString(body) {
  return Object.keys(body).sort().map((k) => (body[k] == null ? '' : String(body[k]))).join('|');
}

// "yyyy-MM-dd HH:mm:ss" in Indian time, whatever the PC's clock zone is.
function istStamp(d = new Date()) {
  const t = new Date(d.getTime() + 330 * 60000).toISOString();
  return `${t.slice(0, 10)} ${t.slice(11, 19)}`;
}

function checkConfig(cfg) {
  if (!cfg.mid) throw new Error('Paytm Merchant ID (MID) is missing in card machine settings.');
  if (!cfg.tid) throw new Error('Paytm Terminal ID (TID) of the machine is missing in card machine settings.');
  if (!cfg.merchant_key) throw new Error('Paytm merchant key is missing in card machine settings.');
  if (Buffer.byteLength(String(cfg.merchant_key), 'utf8') !== 16) throw new Error('The Paytm merchant key should be 16 characters. Please check it.');
}

async function post(cfg, path, body, style) {
  const bodyText = JSON.stringify(body);
  const head = {
    requestTimeStamp: istStamp(),
    channelId: cfg.channel_id || 'EDC',
    checksum: signature(style === 'params' ? paramString(body) : bodyText, cfg.merchant_key),
    version: '3.1',
  };
  // Body text spliced in verbatim so what was signed is exactly what is sent.
  const payload = `{"head":${JSON.stringify(head)},"body":${bodyText}}`;
  // ZEHEN_PAYTM_EDC_HOST: test-harness override only (a local fake Paytm).
  const host = process.env.ZEHEN_PAYTM_EDC_HOST || HOSTS[cfg.environment] || HOSTS.production;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  let res;
  try {
    res = await fetch(host + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload, signal: ctl.signal,
    });
  } catch (e) {
    throw new Error(e.name === 'AbortError'
      ? 'Paytm did not answer in time. Check the internet connection and try again.'
      : 'Could not reach Paytm. Check the internet connection and try again.');
  } finally { clearTimeout(timer); }
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { throw new Error(`Paytm sent an unexpected reply (HTTP ${res.status}).`); }
  return json;
}

const info = (json) => (json && json.body && json.body.resultInfo) || {};
const isBadChecksum = (ri) => String(ri.resultCodeId) === '0330' || /checksum/i.test(String(ri.resultMsg || ''));

/** Send the amount to the machine. Resolves { accepted, code, message }. */
async function sale(cfg, { txnId, txnTime, amountPaise, reference }) {
  checkConfig(cfg);
  const body = {
    paytmMid: cfg.mid,
    paytmTid: cfg.tid,
    transactionDateTime: txnTime,
    merchantTransactionId: txnId,
    ...(reference ? { merchantReferenceNo: String(reference).replace(/[^A-Za-z0-9]/g, '').slice(0, 32) } : {}),
    transactionAmount: String(amountPaise),
  };
  const ri = info(await post(cfg, '/ecr/payment/request', body, cfg.checksum_style));
  const st = String(ri.resultStatus || '').toUpperCase();
  const accepted = st === 'A' || st.startsWith('ACCEPTED') || String(ri.resultCodeId) === '0009';
  return { accepted, code: ri.resultCodeId || ri.resultCode || '', message: friendly(ri) };
}

/** Ask Paytm how a sent payment is going. Resolves { state, ... } where
 *  state is 'success' | 'failed' | 'pending' | 'unknown' (not found yet). */
async function status(cfg, { txnId, txnTime }) {
  checkConfig(cfg);
  const json = await post(cfg, '/ecr/V2/payment/status', {
    paytmMid: cfg.mid, paytmTid: cfg.tid, transactionDateTime: txnTime, merchantTransactionId: txnId,
  }, cfg.checksum_style);
  const b = (json && json.body) || {};
  const ri = info(json);
  const st = String(ri.resultStatus || '').toUpperCase();
  const code = String(ri.resultCodeId || '');
  let state = 'pending';
  if (st === 'S' || st === 'SUCCESS' || String(ri.resultCode).toUpperCase() === 'SUCCESS') state = 'success';
  else if (code === '0404') state = 'unknown';
  else if (st === 'F' || st.startsWith('FAIL')) state = 'failed';
  return {
    state,
    code,
    message: friendly(ri),
    amountPaise: b.transactionAmount != null ? Number(b.transactionAmount) : null,
    payMethod: b.payMethod || null,
    cardScheme: b.cardScheme || null,
    cardLast4: b.issuerMaskCardNo ? String(b.issuerMaskCardNo).slice(-4) : null,
    bank: b.issuingBankName || b.acquiringBank || null,
    rrn: b.retrievalReferenceNo || null,
    authCode: b.authCode || null,
    acquirementId: b.acquirementId || null,
    raw: b,
  };
}

/** Check the keys work. Paytm answers a status query for a made-up order with
 *  "order not found" when the checksum is right, and "Invalid checksum" when
 *  it is not — so this proves the keys without charging anyone. */
async function test(cfg) {
  checkConfig(cfg);
  const probe = { txnId: `ZTEST${Date.now()}`, txnTime: istStamp() };
  const tried = [];
  for (const style of [cfg.checksum_style || 'json', cfg.checksum_style === 'params' ? 'json' : 'params']) {
    const json = await post(cfg, '/ecr/V2/payment/status', {
      paytmMid: cfg.mid, paytmTid: cfg.tid, transactionDateTime: probe.txnTime, merchantTransactionId: probe.txnId,
    }, style);
    const ri = info(json);
    tried.push(ri);
    if (!isBadChecksum(ri) && (ri.resultCodeId || ri.resultStatus)) {
      const code = String(ri.resultCodeId || '');
      if (/^(0022|0902|9001|0007)$/.test(code)) return { ok: false, style, message: friendly(ri) };
      return { ok: true, style, message: 'Connected to Paytm. Your keys are correct.' };
    }
  }
  const last = tried[tried.length - 1] || {};
  return {
    ok: false,
    message: isBadChecksum(last)
      ? 'Paytm rejected the merchant key. Check the key with Paytm.'
      : (friendly(last) || 'Paytm did not accept these details.'),
  };
}

const MESSAGES = {
  '0007': 'The card machine is not active. Switch it on and check it is logged in to Paytm.',
  '0333': 'The machine is already busy with another payment. Finish or cancel it on the machine first.',
  '0330': 'Paytm rejected the merchant key (checksum). Check the key in card machine settings.',
  '0002': 'Paytm says some details are not valid. Check the MID and TID in card machine settings.',
  '0233': 'This payment was already sent. Please try again.',
  '0022': 'Paytm has blocked this merchant account. Contact Paytm.',
  '0902': 'Paytm has blocked this merchant account. Contact Paytm.',
  '9001': 'This merchant account is not set up for card machine billing. Ask Paytm to enable "EDC wireless integration".',
  '0011': 'The payment failed on the machine.',
  '0012': 'Paytm had a problem. Please try again.',
  '0029': 'Paytm could not find this machine. Check the TID.',
};
function friendly(ri) {
  const code = String(ri.resultCodeId || '');
  return MESSAGES[code] || ri.resultMsg || '';
}

module.exports = { sale, status, test, istStamp, signature, paramString, HOSTS };
