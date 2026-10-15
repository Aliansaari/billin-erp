/* Card machine (Paytm EDC) — the owner's setup window and the cashier's
   "send amount to machine and wait" window. Server side:
   server/services/cardMachine. Styles: card-machine.css. */
import React, { useEffect, useRef, useState } from 'react';
import { Modal, Input, InputNumber, Switch, Checkbox, Segmented, message } from 'antd';
import { cardMachineAPI } from '../api';
import './card-machine.css';

const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const errMsg = (e, fallback) => e?.response?.data?.error || fallback;

/* ── Setup (owner / manager) ───────────────────────────────────────── */
export function CardMachineSetup({ open, onClose, onSaved }) {
  const [cfg, setCfg] = useState(null);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState('');
  const [test, setTest] = useState(null);

  useEffect(() => {
    if (!open) return;
    setKey(''); setTest(null);
    cardMachineAPI.getSettings()
      .then(({ data }) => setCfg(data))
      .catch((e) => { message.error(errMsg(e, 'Could not load card machine settings')); onClose(); });
  }, [open]);

  const set = (k, v) => { setCfg((c) => ({ ...c, [k]: v })); setTest(null); };
  const payload = () => ({ ...cfg, merchant_key: key });

  const runTest = async () => {
    setBusy('test'); setTest(null);
    try {
      const { data } = await cardMachineAPI.test(payload());
      setTest(data);
    } catch (e) { setTest({ ok: false, message: errMsg(e, 'Could not test the connection') }); }
    setBusy('');
  };
  const save = async () => {
    setBusy('save');
    try {
      const { data } = await cardMachineAPI.saveSettings(payload());
      message.success('Card machine settings saved');
      onSaved?.(data);
      onClose();
    } catch (e) { message.error(errMsg(e, 'Could not save')); }
    setBusy('');
  };

  const modes = cfg?.modes || [];
  const toggleMode = (m) => set('modes', modes.includes(m) ? modes.filter((x) => x !== m) : [...modes, m]);

  return (
    <Modal open={open} onCancel={onClose} width={460} className="cm-setup" destroyOnHidden
      title={<div className="cm-title"><span className="cm-logo">paytm</span><span>Card machine</span></div>}
      footer={cfg && (
        <div className="cm-foot">
          <button type="button" className="cm-btn ghost" disabled={!!busy} onClick={runTest}>
            {busy === 'test' ? 'Testing…' : 'Test connection'}
          </button>
          <button type="button" className="cm-btn primary" disabled={!!busy} onClick={save}>
            {busy === 'save' ? 'Saving…' : 'Save'}
          </button>
        </div>
      )}>
      {!cfg ? <div className="cm-loading">Loading…</div> : (
        <div className="cm-form">
          <label className="cm-switch-row">
            <div>
              <div className="cm-strong">Send bill amount to the machine</div>
              <div className="cm-sub">Shows a “Send to machine” button on the sale bill</div>
            </div>
            <Switch checked={!!cfg.enabled} onChange={(v) => set('enabled', v)} />
          </label>

          <div className="cm-grid">
            <label className="cm-field">
              <span>Merchant ID (MID)</span>
              <Input value={cfg.mid} onChange={(e) => set('mid', e.target.value)} placeholder="From Paytm for Business" />
            </label>
            <label className="cm-field">
              <span>Terminal ID (TID)</span>
              <Input value={cfg.tid} onChange={(e) => set('tid', e.target.value)} placeholder="8 digits, on the machine" />
            </label>
            <label className="cm-field span2">
              <span>Merchant key</span>
              <Input.Password value={key} onChange={(e) => { setKey(e.target.value); setTest(null); }}
                placeholder={cfg.merchant_key_set ? `Saved (${cfg.merchant_key_hint}) — type to change` : '16 characters, from Paytm'} />
            </label>
            <label className="cm-field">
              <span>Channel ID</span>
              <Input value={cfg.channel_id} onChange={(e) => set('channel_id', e.target.value)} placeholder="EDC" />
            </label>
            <label className="cm-field">
              <span>Machine name</span>
              <Input value={cfg.machine_name} onChange={(e) => set('machine_name', e.target.value)} placeholder="Paytm machine" />
            </label>
          </div>

          <div className="cm-row">
            <span className="cm-lbl">Show for</span>
            <div className="cm-checks">
              {['Card', 'UPI'].map((m) => (
                <Checkbox key={m} checked={modes.includes(m)} onChange={() => toggleMode(m)}>{m}</Checkbox>
              ))}
            </div>
          </div>
          <div className="cm-row">
            <span className="cm-lbl">Server</span>
            <Segmented size="small" value={cfg.environment}
              options={[{ label: 'Live', value: 'production' }, { label: 'Test (staging)', value: 'staging' }]}
              onChange={(v) => set('environment', v)} />
          </div>

          {test && (
            <div className={`cm-test ${test.ok ? 'ok' : 'bad'}`}>
              <span className="cm-dot" />{test.message}
            </div>
          )}
          <div className="cm-help">
            Ask Paytm to enable <b>EDC wireless integration</b> for your account. They give the MID,
            merchant key and channel ID; the TID is printed on the machine's settings screen.
          </div>
        </div>
      )}
    </Modal>
  );
}

/* ── Send & wait (cashier) ─────────────────────────────────────────── */
const POLL_MS = 2500;
const LONG_WAIT_S = 180;

export function CardPayDialog({ open, amount: initialAmount, maxAmount, billRef, machineName, onPaid, onClose }) {
  const [amount, setAmount] = useState(initialAmount);
  const [phase, setPhase] = useState('confirm'); // confirm | sending | waiting | paid | failed
  const [charge, setCharge] = useState(null);
  const [note, setNote] = useState('');
  const [elapsed, setElapsed] = useState(0);
  const timer = useRef(null);
  const ticker = useRef(null);
  const startedAt = useRef(0);
  const amountRef = useRef(null);

  const stopTimers = () => { clearTimeout(timer.current); clearInterval(ticker.current); };
  useEffect(() => () => stopTimers(), []);
  useEffect(() => {
    if (!open) return;
    setAmount(initialAmount); setPhase('confirm'); setCharge(null); setNote(''); setElapsed(0);
    setTimeout(() => amountRef.current?.focus?.(), 80);
  }, [open]);

  const poll = (id) => {
    timer.current = setTimeout(async () => {
      try {
        const { data } = await cardMachineAPI.check(id);
        setCharge(data);
        setNote(data.warning || '');
        if (data.status === 'success') { stopTimers(); setPhase('paid'); setTimeout(() => onPaid(data), 900); return; }
        if (data.status === 'failed') { stopTimers(); setPhase('failed'); return; }
      } catch (e) { setNote(errMsg(e, 'Checking with Paytm…')); }
      poll(id);
    }, POLL_MS);
  };

  const send = async () => {
    const amt = Number(amount);
    if (!(amt > 0)) { message.warning('Enter an amount greater than 0'); return; }
    setPhase('sending'); setNote('');
    try {
      const { data } = await cardMachineAPI.charge(amt, billRef);
      setCharge(data); setNote(data.warning || '');
      startedAt.current = Date.now(); setElapsed(0);
      ticker.current = setInterval(() => setElapsed(Math.floor((Date.now() - startedAt.current) / 1000)), 1000);
      setPhase('waiting');
      poll(data.id);
    } catch (e) {
      setCharge(e?.response?.data?.charge || null);
      setNote(errMsg(e, 'Could not send to the machine'));
      setPhase('failed');
    }
  };

  const stopWaiting = async () => {
    stopTimers();
    if (charge?.id && phase === 'waiting') {
      try { await cardMachineAPI.abandon(charge.id); } catch { /* checked again next bill */ }
      message.info('Stopped waiting. If the customer still pays, ZEHEN will offer it on the next bill.');
    }
    onClose();
  };

  const onKey = (e) => {
    if (e.key === 'Enter' && phase === 'confirm') { e.preventDefault(); send(); }
    if (e.key === 'Enter' && phase === 'failed') { e.preventDefault(); setPhase('confirm'); }
  };

  const mmss = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`;
  const shownAmount = charge?.amount ?? amount;

  return (
    <Modal open={open} footer={null} width={400} centered closable={false} maskClosable={false}
      keyboard={phase !== 'sending'} onCancel={phase === 'waiting' ? stopWaiting : onClose}
      className="cm-pay" destroyOnHidden>
      <div className={`cm-pay-body ${phase}`} onKeyDown={onKey}>
        <div className="cm-pay-head">
          <span className="cm-logo">paytm</span>
          <span className="cm-pay-machine">{machineName || 'Paytm machine'}</span>
        </div>

        {phase === 'confirm' && (
          <>
            <div className="cm-pay-lbl">Amount to collect</div>
            <InputNumber ref={amountRef} className="cm-pay-amt-in" value={amount} min={1} max={maxAmount || undefined}
              precision={2} prefix="₹" controls={false} onChange={setAmount} />
            {billRef ? <div className="cm-pay-ref">Bill {billRef}</div> : null}
            <div className="cm-pay-actions">
              <button type="button" className="cm-btn ghost" onClick={onClose}>Cancel <kbd>Esc</kbd></button>
              <button type="button" className="cm-btn primary" onClick={send}>Send to machine <kbd>Enter</kbd></button>
            </div>
          </>
        )}

        {(phase === 'sending' || phase === 'waiting') && (
          <>
            <div className="cm-pay-amt">{inr(shownAmount)}</div>
            <div className="cm-pulse"><span /><span /><span /></div>
            <div className="cm-pay-msg">
              {phase === 'sending' ? 'Sending to the machine…' : 'Ask the customer to tap, insert or swipe the card, or scan the QR on the machine'}
            </div>
            {phase === 'waiting' && (
              <div className="cm-pay-meta">
                Waiting {mmss}
                {elapsed > LONG_WAIT_S && <span className="cm-warn"> · taking long — check the machine</span>}
              </div>
            )}
            {note && <div className="cm-pay-note">{note}</div>}
            <div className="cm-pay-actions single">
              <button type="button" className="cm-btn ghost" disabled={phase === 'sending'} onClick={stopWaiting}>
                Stop waiting <kbd>Esc</kbd>
              </button>
            </div>
          </>
        )}

        {phase === 'paid' && (
          <>
            <div className="cm-badge ok">✓</div>
            <div className="cm-pay-amt">{inr(shownAmount)}</div>
            <div className="cm-pay-msg strong">Payment received</div>
            <div className="cm-pay-meta">
              {[charge?.pay_method, charge?.card_last4 && `•••• ${charge.card_last4}`, charge?.rrn && `Ref ${charge.rrn}`].filter(Boolean).join(' · ') || 'Saving the bill…'}
            </div>
          </>
        )}

        {phase === 'failed' && (
          <>
            <div className="cm-badge bad">!</div>
            <div className="cm-pay-msg strong">Payment not done</div>
            <div className="cm-pay-note">{note || charge?.message || 'The machine did not take the payment.'}</div>
            <div className="cm-pay-actions">
              <button type="button" className="cm-btn ghost" onClick={onClose}>Close <kbd>Esc</kbd></button>
              <button type="button" className="cm-btn primary" onClick={() => setPhase('confirm')}>Try again <kbd>Enter</kbd></button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
