'use strict';

/* =============================================================================
   POCKETLY E-WALLET
   -----------------------------------------------------------------------------
   0. Helpers and constants
   1. Data layer        (simulated backend stored in localStorage)
   2. Business logic    (money, limits, PIN lockout, auth, transactions, reversals)
   3. UI helpers        (toast, modal, receipts, CSV export, confirmation flow)
   4. Views             (one function per screen)
   5. Form handlers
   6. Router and events
   7. Boot
   ============================================================================= */


/* =============================================================================
   0. HELPERS AND CONSTANTS
   ============================================================================= */

const DB_KEY       = 'pocketly.db';
const SES_KEY      = 'pocketly.session';
const HIDE_BAL_KEY = 'pocketly.hideBalance';
const DAY_MS       = 864e5;
const PIN_MAX_FAIL = 3;
const PIN_LOCK_MS  = 30000; // 30 seconds lockout after 3 wrong attempts

const TYPE_LABEL = {
  cashin:   'Cash in',
  send:     'Send',
  receive:  'Receive',
  cashout:  'Cash out',
  reversal: 'Reversal'
};

const CHANNEL_LABEL = {
  bank: 'Linked bank account',
  card: 'Debit or credit card',
  otc:  'Over-the-counter partner'
};

const FEES = {
  cashin: {
    bank: () => 0,
    card: amount => Math.round(amount * 0.02),
    otc:  () => 1000
  },
  cashout: {
    bank: () => 1500,
    otc:  () => 2500
  }
};

const STRICT_LOOKUP = /^@|.@.|^pkt\d{10}$/i;
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

const $     = (selector, root = document) => root.querySelector(selector);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const uid   = () => Math.random().toString(36).slice(2, 10);
const cap   = text => text[0].toUpperCase() + text.slice(1);
const esc   = text => String(text).replace(/[&<>"']/g, ch => ESCAPES[ch]);

let db;
let balanceHidden = localStorage.getItem(HIDE_BAL_KEY) === '1';


/* =============================================================================
   1. DATA LAYER
   ============================================================================= */

async function hash(text) {
  if (window.crypto && crypto.subtle) {
    const buffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('pocketly:' + text));
    return [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
  }
  let h = 5381;
  for (const ch of text) h = (h * 33 ^ ch.charCodeAt(0)) >>> 0;
  return 'f' + h;
}

const save = () => localStorage.setItem(DB_KEY, JSON.stringify(db));

const newWalletId = () => 'PKT' + String(Math.floor(Math.random() * 1e10)).padStart(10, '0');

const newCardNumber = () => '5214 ' +
  String(Math.floor(1000 + Math.random() * 9000)) + ' ' +
  String(Math.floor(1000 + Math.random() * 9000)) + ' ' +
  String(Math.floor(1000 + Math.random() * 9000));

const currentUser = () => db.users.find(user => user.id === sessionStorage.getItem(SES_KEY));

const userTx = user => db.tx
  .filter(t => t.uid === user.id)
  .sort((a, b) => b.ts - a.ts);

function addTx(user, fields) {
  const tx = {
    id: uid(),
    ref: 'PKT-' + Date.now().toString(36).toUpperCase() + uid().slice(0, 3).toUpperCase(),
    uid: user.id,
    ts: Date.now(),
    fee: 0,
    note: '',
    status: 'completed',
    ...fields
  };
  db.tx.unshift(tx);
  return tx;
}

async function initDb() {
  try {
    db = JSON.parse(localStorage.getItem(DB_KEY));
  } catch {
    db = null;
  }

  if (db && db.users) {
    db.users.forEach(u => {
      if (!Array.isArray(u.favorites)) u.favorites = [];
      if (typeof u.pinAttempts !== 'number') u.pinAttempts = 0;
      if (typeof u.pinLockedUntil !== 'number') u.pinLockedUntil = 0;
      if (!u.cardNumber) u.cardNumber = newCardNumber();
    });
    return;
  }

  db = { users: [], tx: [] };

  const pwd = await hash('demo1234');
  const pin = await hash('1234');

  const makeUser = (name, email, handle, balance, cardNumber, favorites = []) => {
    const user = {
      id: uid(),
      name,
      email,
      handle,
      contact: '',
      pwd,
      pin,
      verified: true,
      walletId: newWalletId(),
      cardNumber: cardNumber || newCardNumber(),
      balance,
      favorites,
      pinAttempts: 0,
      pinLockedUntil: 0
    };
    db.users.push(user);
    return user;
  };

  const juan = makeUser('Juan Dela Cruz', 'juan@pocketly.ph', '@juan', 150000);
  const demo = makeUser('Demo User',      'demo@pocketly.ph', '@demo', 843500, '5214 7589 2036 4721', [juan.id]);

  addTx(demo, {
    type: 'cashin',
    cp: 'Linked bank account',
    amount: 1000000,
    net: 1000000,
    ts: Date.now() - 3 * DAY_MS
  });

  const sent = addTx(demo, {
    type: 'send',
    cp: 'Juan Dela Cruz (@juan)',
    cpId: juan.id,
    note: 'for lunch',
    amount: 150000,
    net: -150000,
    ts: Date.now() - 2 * DAY_MS
  });

  addTx(juan, {
    type: 'receive',
    cp: 'Demo User (@demo)',
    cpId: demo.id,
    note: 'for lunch',
    amount: 150000,
    net: 150000,
    ref: sent.ref,
    ts: sent.ts
  });

  addTx(demo, {
    type: 'cashout',
    cp: 'Linked bank account',
    amount: 5000,
    fee: 1500,
    net: -6500,
    status: 'pending',
    ts: Date.now() - 2000
  });

  save();
}


/* =============================================================================
   2. BUSINESS LOGIC
   ============================================================================= */

const Money = {
  parse(text) {
    text = String(text).trim().replace(/,/g, '');
    if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
    const [whole, cents = ''] = text.split('.');
    const total = Number(whole) * 100 + Number(cents.padEnd(2, '0'));
    return total > 1e9 ? null : total;
  },
  format: centavos => new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP' }).format(centavos / 100)
};

const fmt = Money.format;

const limitsFor = user => user.verified
  ? { perTx: 5000000, perDay: 10000000 }
  : { perTx: 1000000, perDay: 2500000 };

function spentToday(user) {
  const today = new Date().toDateString();
  const txs = userTx(user).filter(t => new Date(t.ts).toDateString() === today);

  const outgoing = txs
    .filter(t => (t.type === 'send' || t.type === 'cashout') && t.status !== 'failed')
    .reduce((sum, t) => sum - t.net, 0);

  const reversedToday = txs
    .filter(t => t.type === 'reversal' && t.status === 'completed')
    .reduce((sum, t) => sum + t.net, 0);

  return Math.max(0, outgoing - reversedToday);
}

function monthlySummary(user) {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth();

  const monthTxs = userTx(user).filter(t => {
    const d = new Date(t.ts);
    return d.getFullYear() === y && d.getMonth() === m && t.status !== 'failed';
  });

  const totalIn = monthTxs
    .filter(t => t.type === 'cashin' || t.type === 'receive')
    .reduce((sum, t) => sum + t.net, 0);

  const grossOut = monthTxs
    .filter(t => t.type === 'send' || t.type === 'cashout')
    .reduce((sum, t) => sum + Math.abs(t.net), 0);

  const reversals = monthTxs
    .filter(t => t.type === 'reversal')
    .reduce((sum, t) => sum + t.net, 0);

  const totalOut = Math.max(0, grossOut - reversals);
  return { totalIn, totalOut, netFlow: totalIn - totalOut };
}

function validateAmount(user, raw, { fee = 0, outgoing = false } = {}) {
  const amount = Money.parse(raw);

  if (amount === null) throw Error('Enter a valid amount using numbers only, for example 150.00.');
  if (amount <= 0)     throw Error('Amount must be greater than zero.');

  if (outgoing) {
    const limits = limitsFor(user);
    if (amount > limits.perTx)                           throw Error(`The per-transaction limit is ${fmt(limits.perTx)}.`);
    if (spentToday(user) + amount + fee > limits.perDay) throw Error(`This would pass your daily limit of ${fmt(limits.perDay)}.`);
    if (amount + fee > user.balance)                     throw Error(`Insufficient balance. You have ${fmt(user.balance)} available.`);
  }

  return amount;
}

const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

const Auth = {
  async register({ name, email, pwd, pin }) {
    name  = name.trim();
    email = email.trim().toLowerCase();

    if (name.length < 2)              throw Error('Enter your full name.');
    if (!EMAIL_PATTERN.test(email))   throw Error('Enter a valid email address.');
    if (pwd.length < 8)               throw Error('Password must be at least 8 characters.');
    if (!/^\d{4,6}$/.test(pin))      throw Error('Transaction PIN must be 4 to 6 digits.');
    if (db.users.some(u => u.email === email)) throw Error('That email is already registered. Log in instead.');

    let handle = '@' + (email.split('@')[0].replace(/[^a-z0-9_]/g, '') || 'user');
    while (db.users.some(u => u.handle === handle)) {
      handle += Math.floor(Math.random() * 10);
    }

    const user = {
      id: uid(), name, email, handle, contact: '',
      pwd: await hash(pwd), pin: await hash(pin),
      verified: false, walletId: newWalletId(), cardNumber: newCardNumber(),
      balance: 0, favorites: [], pinAttempts: 0, pinLockedUntil: 0
    };

    db.users.push(user);
    save();
    sessionStorage.setItem(SES_KEY, user.id);
  },

  async login(identifier, pwd) {
    identifier = identifier.trim().toLowerCase();
    const user = db.users.find(u => u.email === identifier || u.handle === identifier || u.handle === '@' + identifier);
    if (!user || user.pwd !== await hash(pwd)) throw Error('Email or password is incorrect.');
    sessionStorage.setItem(SES_KEY, user.id);
  }
};

function pinLockRemainingMs(user) {
  if (!user.pinLockedUntil) return 0;
  const rem = user.pinLockedUntil - Date.now();
  if (rem <= 0) {
    user.pinLockedUntil = 0;
    user.pinAttempts = 0;
    save();
    return 0;
  }
  return rem;
}

async function verifyPinWithLockout(user, rawPin) {
  const rem = pinLockRemainingMs(user);
  if (rem > 0) {
    const secs = Math.ceil(rem / 1000);
    throw Error(`PIN entry is locked. Try again in ${secs}s.`);
  }

  const enteredHash = await hash(rawPin);
  if (enteredHash !== user.pin) {
    user.pinAttempts = (user.pinAttempts || 0) + 1;
    if (user.pinAttempts >= PIN_MAX_FAIL) {
      user.pinLockedUntil = Date.now() + PIN_LOCK_MS;
      user.pinAttempts = 0;
      save();
      throw Error('Too many wrong PIN attempts. Locked for 30 seconds.');
    }
    const left = PIN_MAX_FAIL - user.pinAttempts;
    save();
    throw Error(`Incorrect PIN. ${left} attempt${left === 1 ? '' : 's'} remaining before 30s lockout.`);
  }

  user.pinAttempts = 0;
  user.pinLockedUntil = 0;
  save();
}

function findUser(query) {
  const q = query.trim().toLowerCase().replace(/^@/, '');
  if (!q) return null;

  const exact = db.users.find(u => [u.walletId.toLowerCase(), u.email, u.handle.slice(1), u.name.toLowerCase()].includes(q));
  if (exact) return exact;

  const partial = db.users.filter(u => u.name.toLowerCase().includes(q));
  return partial.length === 1 ? partial[0] : null;
}

function getQuickRecipients(user) {
  const favIds = new Set(user.favorites || []);
  const seen = new Map();

  for (const id of favIds) {
    const u = db.users.find(x => x.id === id);
    if (u && u.id !== user.id) {
      seen.set(u.id, { user: u, isFav: true, lastTs: 0 });
    }
  }

  for (const t of userTx(user)) {
    if (t.type === 'send' && t.cpId && t.cpId !== user.id) {
      const u = db.users.find(x => x.id === t.cpId);
      if (u) {
        if (!seen.has(u.id)) {
          seen.set(u.id, { user: u, isFav: favIds.has(u.id), lastTs: t.ts });
        } else if (!seen.get(u.id).lastTs) {
          seen.get(u.id).lastTs = t.ts;
        }
      }
    }
  }

  return [...seen.values()];
}

function toggleFavoriteRecipient(user, targetId) {
  if (!Array.isArray(user.favorites)) user.favorites = [];
  const idx = user.favorites.indexOf(targetId);
  if (idx >= 0) {
    user.favorites.splice(idx, 1);
    save();
    return false;
  } else {
    user.favorites.push(targetId);
    save();
    return true;
  }
}

function transfer(sender, recipientId, raw, outsideName, note = '') {
  const recipient = recipientId ? db.users.find(u => u.id === recipientId) : null;

  if (recipientId && (!recipient || recipient.id === sender.id)) {
    throw Error('Choose a valid recipient other than yourself.');
  }

  outsideName = (outsideName || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!recipient && outsideName.length < 2) throw Error('Enter a recipient name.');

  const cleanNote = String(note || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const amount = validateAmount(sender, raw, { outgoing: true });

  sender.balance -= amount;

  const sentTx = addTx(sender, {
    type: 'send',
    cp: recipient ? `${recipient.name} (${recipient.handle})` : `${outsideName} (outside Pocketly)`,
    cpId: recipient ? recipient.id : '',
    note: cleanNote,
    amount,
    net: -amount
  });

  if (recipient) {
    recipient.balance += amount;
    addTx(recipient, {
      type: 'receive',
      cp: `${sender.name} (${sender.handle})`,
      cpId: sender.id,
      note: cleanNote,
      amount,
      net: amount,
      ref: sentTx.ref
    });
  }

  save();
  return sentTx;
}

function cashTransaction(user, kind, channel, raw) {
  const outgoing = kind === 'cashout';
  const parsed   = Money.parse(raw);
  const fee      = parsed > 0 ? FEES[kind][channel](parsed) : 0;
  const amount   = validateAmount(user, raw, { outgoing, fee });

  if (!outgoing && channel === 'card' && amount > 2000000) {
    addTx(user, { type: kind, cp: CHANNEL_LABEL[channel], amount, fee, net: 0, status: 'failed' });
    save();
    throw Error('Card declined. Try a smaller amount or another channel.');
  }

  const net = outgoing ? -(amount + fee) : amount;
  user.balance += net;

  const tx = addTx(user, {
    type: kind,
    cp: CHANNEL_LABEL[channel],
    amount,
    fee,
    net,
    status: outgoing && channel === 'bank' ? 'pending' : 'completed'
  });

  save();
  return tx;
}

function cancelPendingCashout(user, txId) {
  const original = db.tx.find(t => t.id === txId && t.uid === user.id);
  if (!original) throw Error('Transaction not found.');
  if (original.type !== 'cashout' || original.status !== 'pending') {
    throw Error('Only pending cash-outs can be cancelled.');
  }

  const alreadyReversed = db.tx.some(t => t.uid === user.id && t.type === 'reversal' && t.origRef === original.ref);
  if (alreadyReversed) {
    throw Error('This cash-out has already been reversed.');
  }

  const refundTotal = Math.abs(original.net);
  user.balance += refundTotal;

  const revTx = addTx(user, {
    type: 'reversal',
    cp: `Reversal of ${original.ref}`,
    origRef: original.ref,
    note: `Cancelled pending cash-out (${original.cp})`,
    amount: original.amount,
    fee: original.fee,
    net: refundTotal,
    status: 'completed'
  });

  save();
  return revTx;
}

const isTxReversed = (user, t) =>
  t.type === 'cashout' &&
  t.status === 'pending' &&
  db.tx.some(x => x.uid === user.id && x.type === 'reversal' && x.origRef === t.ref);

function settlePending() {
  let changed = 0;

  db.tx.forEach(t => {
    if (t.status === 'pending' && Date.now() - t.ts > 45000) {
      const reversed = db.tx.some(x => x.uid === t.uid && x.type === 'reversal' && x.origRef === t.ref);
      if (!reversed) {
        t.status = 'completed';
        changed++;
      }
    }
  });

  if (changed) save();
}


/* =============================================================================
   3. UI HELPERS
   ============================================================================= */

const ymd = ts => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const formatDate = ts => new Date(ts).toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short' });

const greetingPrefix = () => {
  const hr = new Date().getHours();
  if (hr < 12) return 'Good morning,';
  if (hr < 18) return 'Good afternoon,';
  return 'Good evening,';
};

const CHECK_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
const EYE_OPEN   = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_CLOSED = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 19c-7 0-11-7-11-7a21.77 21.77 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 7 11 7a21.8 21.8 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';

const verifiedTag = () => `<span class="badge-verified">${CHECK_ICON}Verified</span>`;
const statusTag   = user => user.verified ? verifiedTag() : '<span class="pill pending">Unverified</span>';
const errorText   = message => `<span style="color:var(--bad);font-weight:700">${message}</span>`;

const detailList = rows => `<dl>${rows.filter(Boolean).map(([label, value]) => `<dt>${label}</dt><dd>${esc(value)}</dd>`).join('')}</dl>`;

let toastTimer;

function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('on'), 2600);
}

function openModal(html) {
  const dialog = $('#modal');
  dialog.innerHTML = html;
  if (!dialog.open) dialog.showModal();
}

function showFormError(form, message) {
  $('#e1', form).textContent = message;
  const field = $('#amt', form) || $('input', form);
  if (field) field.setAttribute('aria-invalid', 'true');
}

function virtualCardMarkup(user) {
  const cardNo = balanceHidden
    ? '5214 •••• •••• ' + (user.cardNumber || '4721').slice(-4)
    : (user.cardNumber || '5214 7589 2036 4721');

  return `
    <div class="pkt-card" role="region" aria-label="Pocketly virtual VISA card">
      <div class="pkt-card-top">
        <div class="pkt-card-brand">
          <svg width="22" height="22" viewBox="0 0 36 36" aria-hidden="true">
            <path d="M6 4h16c5.5 0 9 3.2 9 8.2S27.5 20.5 22 20.5h-7v11.5L6 26V4z" fill="#092613"/>
            <path d="M15 11h6.2c2.2 0 3.6 1.2 3.6 3s-1.4 3-3.6 3H15v-6z" fill="#a3e635"/>
          </svg>
          <span>pocketly</span>
        </div>
        <svg class="contactless" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M8.5 14.5a3.5 3.5 0 0 0 0-5"/><path d="M11.5 16.5a6.5 6.5 0 0 0 0-9"/><path d="M14.5 18.5a9.5 9.5 0 0 0 0-13"/>
        </svg>
      </div>
      <div class="emv-chip" aria-hidden="true"></div>
      <div class="pkt-card-num">${esc(cardNo)}</div>
      <div class="pkt-card-bottom">
        <div class="pkt-card-holder">${esc(user.name)}</div>
        <div class="pkt-card-meta">
          <img class="visa-logo" src="Visa-Logo-PNG-Image.png" alt="VISA">
        </div>
      </div>
    </div>`;
}

function txIcon(type) {
  if (type === 'reversal') {
    return '<div class="tx-ico rev" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg></div>';
  }
  if (type === 'cashin' || type === 'receive') {
    return '<div class="tx-ico in" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M12 5v14"/><path d="M19 12l-7 7-7-7"/></svg></div>';
  }
  return '<div class="tx-ico out" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M12 19V5"/><path d="M5 12l7-7 7 7"/></svg></div>';
}

function transactionRow(t) {
  const user    = currentUser();
  const isCredit = ['cashin', 'receive', 'reversal'].includes(t.type);
  const sign    = isCredit ? 1 : -1;
  const value   = t.status === 'failed' ? t.amount : Math.abs(t.net);
  const reversedFlag = isTxReversed(user, t);
  const pillClass = reversedFlag ? 'reversed' : t.status;
  const pillLabel = reversedFlag ? 'Pending (Reversed)' : cap(t.status);

  return `
    <button class="tx" data-act="tx" data-id="${t.id}"
            aria-label="${TYPE_LABEL[t.type]}, ${esc(t.cp)}, ${sign > 0 ? 'plus' : 'minus'} ${fmt(value)}, ${pillLabel}">
      ${txIcon(t.type)}
      <div class="m">
        <b>${esc(t.cp)}</b>
        <small>${TYPE_LABEL[t.type]} &bull; ${formatDate(t.ts)}</small>
        ${t.note ? `<span class="tx-note">“${esc(t.note)}”</span>` : ''}
      </div>
      <div>
        <div class="amt ${sign > 0 ? 'pos' : 'neg'}">${sign > 0 ? '+' : '−'}${fmt(value)}</div>
        <span class="pill ${pillClass}">${pillLabel}</span>
      </div>
    </button>`;
}

function showReceipt(t, heading) {
  if (!t) return;
  const user    = currentUser();
  const netText = (t.net < 0 ? '−' : t.net > 0 ? '+' : '') + fmt(Math.abs(t.net));
  const reversed = isTxReversed(user, t);
  const canReverse = t.type === 'cashout' && t.status === 'pending' && !reversed;

  clearInterval(lockInterval);
  openModal(`
    <h2>${heading || 'Transaction Receipt'}</h2>
    <p class="hint" style="margin-bottom:0.65rem">Pocketly E-Wallet Official Digital Receipt</p>
    ${detailList([
      ['Reference',     t.ref],
      ['Date and time', formatDate(t.ts)],
      ['Type',          TYPE_LABEL[t.type]],
      ['Counterparty',  t.cp],
      t.note ? ['Note', t.note] : null,
      t.origRef ? ['Original Ref', t.origRef] : null,
      ['Amount',        fmt(t.amount)],
      ['Fee',           fmt(t.fee)],
      ['Net',           netText],
      ['Status',        reversed ? 'Pending (Reversed via separate entry)' : cap(t.status)]
    ])}
    ${canReverse ? `
      <button type="button" class="danger-btn no-print" data-act="reverse" data-id="${t.id}">
        Cancel pending cash-out (Post Reversal)
      </button>` : ''}
    <div class="row no-print" style="margin-top:0.75rem">
      <button type="button" class="ghost" data-act="print">Print / Save PDF</button>
      <button type="button" class="primary" style="margin:0" data-act="close">Done</button>
    </div>`);
}

function exportHistoryCsv(transactions) {
  const headers = ['Reference', 'Date', 'Type', 'Counterparty', 'Note', 'Amount (PHP)', 'Fee (PHP)', 'Net (PHP)', 'Status'];
  const escapeCsv = val => `"${String(val ?? '').replace(/"/g, '""')}"`;

  const rows = transactions.map(t => [
    t.ref,
    new Date(t.ts).toISOString(),
    TYPE_LABEL[t.type],
    t.cp,
    t.note || '',
    (t.amount / 100).toFixed(2),
    (t.fee / 100).toFixed(2),
    (t.net / 100).toFixed(2),
    t.status
  ].map(escapeCsv).join(','));

  const csvContent = [headers.join(','), ...rows].join('\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `pocketly-history-${ymd(Date.now())}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  toast('History exported as CSV');
}

let lockInterval;

function confirmTransaction({ title, rows, needsPin, run }) {
  clearInterval(lockInterval);

  openModal(`
    <form id="cf" novalidate>
      <h2>${title}</h2>
      ${detailList(rows)}
      ${needsPin ? `
        <label for="pin">Transaction PIN</label>
        <input id="pin" type="password" inputmode="numeric" autocomplete="off" maxlength="6" aria-describedby="cferr">
        <div id="lockbox" class="lockout-box" hidden></div>` : ''}
      <p class="err" id="cferr" role="alert"></p>
      <div class="row">
        <button type="button" class="ghost" data-act="close">Cancel</button>
        <button class="primary" id="ok" style="margin:0">Confirm</button>
      </div>
    </form>`);

  const confirmButton = $('#ok');
  const pinInput = $('#pin');
  const lockBox = $('#lockbox');

  const syncLockState = () => {
    if (!needsPin) return false;
    const rem = pinLockRemainingMs(currentUser());
    if (rem > 0) {
      const secs = Math.ceil(rem / 1000);
      lockBox.hidden = false;
      lockBox.textContent = `Security lockout: Too many wrong PIN attempts. Try again in ${secs}s.`;
      pinInput.disabled = true;
      confirmButton.disabled = true;
      return true;
    } else {
      lockBox.hidden = true;
      pinInput.disabled = false;
      if (confirmButton.textContent === 'Confirm') confirmButton.disabled = false;
      return false;
    }
  };

  if (needsPin) {
    if (!syncLockState()) pinInput.focus();
    lockInterval = setInterval(() => {
      if (!$('#cf')) return clearInterval(lockInterval);
      syncLockState();
    }, 500);
  }

  $('#cf').onsubmit = async event => {
    event.preventDefault();
    if (confirmButton.disabled) return;
    if (needsPin && syncLockState()) return;

    confirmButton.disabled = true;
    confirmButton.textContent = 'Processing…';
    $('#cferr').textContent = '';

    try {
      if (needsPin) {
        await verifyPinWithLockout(currentUser(), pinInput.value);
      }

      await delay(650);

      const tx = run();
      clearInterval(lockInterval);
      showReceipt(tx, tx.status === 'pending' ? 'Submitted, pending' : 'Completed');
      render();
    } catch (error) {
      $('#cferr').textContent = error.message || 'Something went wrong. Try again.';
      confirmButton.textContent = 'Confirm';
      if (needsPin) {
        pinInput.value = '';
        if (!syncLockState()) {
          confirmButton.disabled = false;
          pinInput.focus();
        }
      } else {
        confirmButton.disabled = false;
      }
      render();
    }
  };
}


function paymentCard(user, amount) {
  // Build a shareable Pocketly payment URL
  const params = new URLSearchParams();
  params.set('to', user.walletId);

  if (amount > 0) {
    params.set('amount', (amount / 100).toFixed(2));
  }

  const baseUrl = window.location.href.split('#')[0];
  const link = `${baseUrl}#/send?${params.toString()}`;

  let qrHtml = `
    <p class="hint">
      QR code unavailable. You can still share your payment link.
    </p>`;

  // Generate QR code
  if (typeof qrcode === 'function') {
    try {
      const qr = qrcode(0, 'M');
      qr.addData(link);
      qr.make();

      qrHtml = `
        <div class="qr" role="img"
             aria-label="Payment QR code for ${esc(user.name)}">
          ${qr.createImgTag(5)}
        </div>`;
    } catch (error) {
      console.error('QR generation failed:', error);
    }
  }

  return `
    <h2>Receive Money</h2>

    <div class="payment-profile">
      <div class="payment-avatar">
        ${esc(user.name.charAt(0).toUpperCase())}
      </div>
      <h3>${esc(user.name)}</h3>
      <p class="hint">${esc(user.handle)}</p>
    </div>

    <div class="wallet-details">
      <p class="hint">Wallet ID</p>
      <div style="display:flex;align-items:center;justify-content:center;gap:0.5rem;margin-top:0.2rem">
        <strong>${esc(user.walletId)}</strong>
        <button type="button" class="ghost btn-sm" data-act="copy" data-v="${esc(user.walletId)}" aria-label="Copy Wallet ID">
          Copy ID
        </button>
      </div>
    </div>

    <div class="qr-container">
      ${qrHtml}
    </div>

    <div class="payment-request-info">
      ${
        amount > 0
          ? `<h3>Requested Amount: ${fmt(amount)}</h3>`
          : `<p class="hint">Scan to send money to this wallet.</p>`
      }
    </div>

    <label for="paymentLink">Shareable Payment Link</label>
    <input id="paymentLink" type="text" value="${esc(link)}" readonly>

    <div class="row" style="margin-top:0.85rem">
      <button type="button" class="ghost" data-act="download-qr" data-name="${esc(user.handle)}">
        Save QR Image
      </button>
      <button type="button" class="primary" style="margin:0" data-act="copy" data-v="${esc(link)}">
        Copy Payment Link
      </button>
    </div>`;
}



/* =============================================================================
   4. VIEWS
   ============================================================================= */

const views = {

  home: user => {
    const transactions = userTx(user);
    const initials = user.name.split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase();

    const used = spentToday(user);
    const maxDay = limitsFor(user).perDay;
    const pct = Math.min(100, Math.round((used / maxDay) * 100));
    const meterClass = pct >= 90 ? 'high' : pct >= 70 ? 'warn' : '';

    const quickRecips = getQuickRecipients(user);
    const insights = monthlySummary(user);
    const maxFlow = Math.max(insights.totalIn, insights.totalOut, 1);
    const inPct = Math.round((insights.totalIn / maxFlow) * 100);
    const outPct = Math.round((insights.totalOut / maxFlow) * 100);

    return `
      <div class="greet-row">
        <div class="greet-ava" aria-hidden="true">
          ${user.avatar ? `<img src="${user.avatar}" alt="">` : esc(initials)}
        </div>
        <div class="greet-text">
          <small>${greetingPrefix()}</small>
          <strong>${esc(user.name)}!</strong>
        </div>
        <div style="margin-left:auto">${statusTag(user)}</div>
      </div>

      <section class="bal-center" aria-label="Current balance">
        <div class="lbl">Current Balance</div>
        <div class="bal-row">
          <span class="bal-amount">${balanceHidden ? '₱ ••••••' : fmt(user.balance)}</span>
          <button type="button" class="eye-icon-btn" data-act="toggle-bal"
                  aria-pressed="${balanceHidden}"
                  aria-label="${balanceHidden ? 'Show balance' : 'Hide balance'}"
                  title="${balanceHidden ? 'Show balance' : 'Hide balance'}">
            ${balanceHidden ? EYE_CLOSED : EYE_OPEN}
          </button>
        </div>
      </section>

      ${virtualCardMarkup(user)}

      <div class="circle-actions" aria-label="Primary actions">
        <a class="circle-act" href="#/send">
          <span class="circle-ico"><svg viewBox="0 0 24 24"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg></span>
          <span>Send</span>
        </a>
          <button type="button" class="circle-act scan-btn" data-act="scan-modal">
          <span class="circle-ico"><svg viewBox="0 0 24 24"><path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><line x1="7" y1="12" x2="17" y2="12"/></svg></span>
          <span>Scan</span>
          </button>
        </a>
        <a class="circle-act" href="#/receive">
          <span class="circle-ico"><svg viewBox="0 0 24 24"><path d="M12 3v12"/><polyline points="7 10 12 15 17 10"/><path d="M5 19h14"/></svg></span>
          <span>Receive</span>
        </a>
        <a class="circle-act" href="#/cashout">
          <span class="circle-ico">
            <svg viewBox="0 0 24 24">
              <rect x="2" y="6" width="20" height="12" rx="2"/>
              <circle cx="12" cy="12" r="2.5"/>
              <path d="M6 12h.01M18 12h.01"/>
            </svg>
          </span>
          <span>Cash Out</span>
        </a>
      </div>

      <section class="card">
        <div class="card-head">
          <h2>Quick Actions</h2>
          <a class="see-all" href="#/history">See All &rarr;</a>
        </div>
        <div class="quick-grid">
          <a class="quick-tile" href="#/cashin">
            <svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="12" y1="8" x2="12" y2="16"/><line x1="8" y1="12" x2="16" y2="12"/></svg>
            <span>Top Up</span>
          </a>
          <a class="quick-tile" href="#/send">
            <svg viewBox="0 0 24 24"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>
            <span>Transfer</span>
          </a>
          <a class="quick-tile" href="#/cashout">
            <svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>
            <span>Withdraw</span>
          </a>
          <a class="quick-tile" href="#/history">
            <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/></svg>
            <span>Activity</span>
          </a>
        </div>
      </section>

      ${quickRecips.length ? `
        <section class="card" aria-label="Send again">
          <div class="card-head">
            <h2>Send Again</h2>
            <span class="hint">Recent &amp; favorites</span>
          </div>
          <div class="recip-strip">
            ${quickRecips.map(({ user: r, isFav }) => {
              const ini = r.name.split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase();
              return `
                <a class="recip-chip" href="#/send?to=${encodeURIComponent(r.handle)}" title="Send to ${esc(r.name)}">
                  <div class="recip-ava">
                    ${esc(ini)}
                    ${isFav ? '<span class="recip-star" title="Favorite">&#9733;</span>' : ''}
                  </div>
                  <span class="recip-name">${esc(r.name.split(' ')[0])}</span>
                </a>`;
            }).join('')}
          </div>
        </section>` : ''}

      <div class="grid2">
        <section class="card" aria-label="Daily limit meter">
          <div class="card-head">
            <h2>Daily Limit Meter</h2>
            <span class="hint">${pct}% used</span>
          </div>
          <div class="meter-labels">
            <span>Used today: <b>${fmt(used)}</b></span>
            <span class="hint">Limit: ${fmt(maxDay)}</span>
          </div>
          <div class="meter-bar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100">
            <div class="meter-fill ${meterClass}" style="width:${pct}%"></div>
          </div>
          <p class="hint" style="margin-top:0.45rem">Remaining today: <b>${fmt(Math.max(0, maxDay - used))}</b></p>
        </section>

        <section class="card" aria-label="Monthly spending summary">
          <div class="card-head">
            <h2>Monthly Insights</h2>
            <span class="hint">${new Date().toLocaleString('en-PH', { month: 'long' })}</span>
          </div>
          <div class="insights-grid">
            <div class="insight-stat">
              <small>Money in</small>
              <strong class="pos">+${fmt(insights.totalIn)}</strong>
            </div>
            <div class="insight-stat">
              <small>Money out</small>
              <strong>−${fmt(insights.totalOut)}</strong>
            </div>
          </div>
          <div class="chart-row">
            <div class="chart-meta"><span>Inflow</span><span>${fmt(insights.totalIn)}</span></div>
            <div class="chart-track"><div class="chart-bar-in" style="width:${inPct}%"></div></div>
          </div>
          <div class="chart-row">
            <div class="chart-meta"><span>Outflow</span><span>${fmt(insights.totalOut)}</span></div>
            <div class="chart-track"><div class="chart-bar-out" style="width:${outPct}%"></div></div>
          </div>
        </section>
      </div>

      <section class="card">
        <div class="card-head">
          <h2>Recent Activity</h2>
          ${transactions.length ? '<a class="see-all" href="#/history">See All &rarr;</a>' : ''}
        </div>
        ${transactions.length
          ? transactions.slice(0, 5).map(transactionRow).join('')
          : '<p class="empty">No transactions yet. Top up to add your first funds.</p>'}
      </section>`;
  },

  send: user => {
    const quickRecips = getQuickRecipients(user);

    return `
      <h1>Send money</h1>

      ${quickRecips.length ? `
        <section class="card">
          <div class="card-head">
            <h2>Recent &amp; favorite recipients</h2>
            <span class="hint">Tap to select</span>
          </div>
          <div class="recip-strip">
            ${quickRecips.map(({ user: r, isFav }) => {
              const ini = r.name.split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase();
              return `
                <button type="button" class="recip-chip" data-act="pick-recip" data-id="${r.id}">
                  <div class="recip-ava">
                    ${esc(ini)}
                    ${isFav ? '<span class="recip-star">&#9733;</span>' : ''}
                  </div>
                  <span class="recip-name">${esc(r.name.split(' ')[0])}</span>
                </button>`;
            }).join('')}
          </div>
        </section>` : ''}

      <form class="card" data-form="send" novalidate>
        <label for="rin">Recipient name, wallet ID, email or handle</label>
        <div class="split">
          <input id="rin" autocomplete="off" placeholder="e.g. @juan or juan@pocketly.ph" aria-describedby="rres">
          <button type="button" class="ghost" data-act="find">Find</button>
        </div>
        <div id="rres" class="hint" aria-live="polite" style="margin-top:0.4rem"></div>
        <input type="hidden" id="rid">

        <label for="amt">Amount (PHP)</label>
        <input id="amt" inputmode="decimal" autocomplete="off" placeholder="0.00" aria-describedby="e1">
        <p class="hint">Available ${fmt(user.balance)}. Per-transaction limit ${fmt(limitsFor(user).perTx)}.</p>

        <label for="note">Note (optional)</label>
        <input id="note" maxlength="80" autocomplete="off" placeholder="e.g. for lunch, coffee, split bill">

        <p class="err" id="e1" role="alert"></p>
        <button class="primary">Review transfer</button>
      </form>`;
  },

  receive: user => `
    <h1>Pocketly Card &amp; QR</h1>

    ${virtualCardMarkup(user)}

    <section class="card">
      <h2>Wallet &amp; Card Details</h2>
      ${detailList([
        ['Cardholder', user.name],
        ['Card Number', user.cardNumber || '5214 7589 2036 4721'],
        ['Handle', user.handle],
        ['Wallet ID', user.walletId]
      ])}

      <form data-form="request" novalidate>
        <label for="amt">Amount to request via QR (optional)</label>
        <input id="amt" inputmode="decimal" placeholder="0.00" aria-describedby="e1">
        <p class="err" id="e1" role="alert"></p>
        <button class="ghost" style="width:100%">Update payment request</button>
      </form>
    </section>

    <section class="card" id="pcard">${paymentCard(user, 0)}</section>`,

  history: () => `
    <div class="card-head">
      <h1 style="margin:0">Transactions</h1>
      <button type="button" class="ghost btn-sm" data-act="export-csv">Export CSV</button>
    </div>

    <form class="card" id="filters" role="search">
      <div class="grid2">
        <div>
          <label for="fq">Search by name, note or reference</label>
          <input id="fq" type="search" placeholder="e.g. Juan, lunch, PKT-...">
        </div>
        <div>
          <label for="fd">Date</label>
          <input id="fd" type="date">
        </div>
        <div>
          <label for="ft">Type</label>
          <select id="ft">
            <option value="">All types</option>
            ${Object.entries(TYPE_LABEL).map(([key, label]) => `<option value="${key}">${label}</option>`).join('')}
          </select>
        </div>
        <div>
          <label for="fs">Status</label>
          <select id="fs">
            <option value="">All statuses</option>
            <option value="completed">Completed</option>
            <option value="pending">Pending</option>
            <option value="failed">Failed</option>
          </select>
        </div>
      </div>
    </form>

    <section class="card" id="list" aria-live="polite"></section>`,

  profile: user => {
    const initials = user.name.split(/\s+/).map(word => word[0]).slice(0, 2).join('').toUpperCase();

    return `
      <h1>Profile</h1>

      <section class="card">
        <div class="row" style="align-items:center">
          <div class="avatar" style="flex:none" aria-hidden="true">
            ${user.avatar ? `<img src="${user.avatar}" alt="">` : esc(initials)}
          </div>
          <div>
            <b>${esc(user.name)}</b><br>
            ${statusTag(user)}
          </div>
        </div>

        ${user.verified ? '' : `
          <p class="hint">Verify to raise your daily limit to ${fmt(limitsFor({ verified: true }).perDay)}.</p>
          <button class="ghost" data-act="verify">Verify account (simulated)</button>`}

        ${detailList([
          ['Email',       user.email],
          ['Handle',      user.handle],
          ['Wallet ID',   user.walletId],
          ['Virtual Card',user.cardNumber || '5214 7589 2036 4721'],
          ['Daily limit', fmt(limitsFor(user).perDay)],
          ['Used today',  fmt(spentToday(user))]
        ])}
      </section>

      <section class="card">
        <h2>Profile photo</h2>
        <label for="pf">Choose a picture (JPG, PNG or WebP, up to 5 MB)</label>
        <input id="pf" type="file" accept="image/*">
        ${user.avatar ? '<button class="ghost" style="margin-top:.6rem" data-act="rmphoto">Remove photo</button>' : ''}
      </section>

      <form class="card" data-form="profile" novalidate>
        <h2>Edit details</h2>

        <label for="pn">Display name</label>
        <input id="pn" value="${esc(user.name)}" maxlength="60">

        <label for="pe">Email</label>
        <input id="pe" type="email" value="${esc(user.email)}" maxlength="80" autocomplete="email">

        <label for="pc">Mobile or contact handle</label>
        <input id="pc" value="${esc(user.contact)}" maxlength="40">

        <p class="err" id="e1" role="alert"></p>
        <button class="primary">Save changes</button>
      </form>`;
  }
};

function cashView(kind, user) {
  const isOut = kind === 'cashout';

  return `
    <h1>${isOut ? 'Cash out' : 'Top up (Cash in)'}</h1>

    <form class="card" data-form="${kind}" novalidate>
      <label for="ch">${isOut ? 'Withdraw to' : 'Top up using'}</label>
      <select id="ch">
        ${Object.keys(FEES[kind]).map(c => `<option value="${c}">${CHANNEL_LABEL[c]}</option>`).join('')}
      </select>

      <label for="amt">Amount (PHP)</label>
      <input id="amt" inputmode="decimal" autocomplete="off" placeholder="0.00" aria-describedby="e1">
      <p class="hint">${isOut ? `Available ${fmt(user.balance)}. Note: Bank withdrawals stay Pending briefly and can be cancelled via Reversal.` : ''}</p>

      <dl id="bk" aria-live="polite"></dl>

      <p class="err" id="e1" role="alert"></p>
      <button class="primary">${isOut ? 'Review withdrawal' : 'Review top-up'}</button>
    </form>`;
}

function updateBreakdown(form) {
  const kind     = form.dataset.form;
  const amount   = Money.parse($('#amt', form).value);
  const el       = $('#bk', form);
  const isOut    = kind === 'cashout';

  if (!(amount > 0)) {
    el.innerHTML = '';
    return;
  }

  const channel = $('#ch', form).value;
  const fee     = FEES[kind][channel](amount);

  el.innerHTML = `
    <dt>Amount</dt><dd>${fmt(amount)}</dd>
    <dt>Fee</dt><dd>${fmt(fee)}</dd>
    <dt>${isOut ? 'Total deducted' : 'Total to pay'}</dt><dd>${fmt(amount + fee)}</dd>
    ${isOut
      ? `<dt>Estimated status</dt><dd>${channel === 'bank' ? 'Pending, about 1 business day' : 'Completed instantly'}</dd>`
      : `<dt>You receive</dt><dd>${fmt(amount)}</dd>`}`;
}

function getFilteredTransactions() {
  const user    = currentUser();
  const all     = userTx(user);
  const keyword = ($('#fq')?.value || '').trim().toLowerCase();
  const date    = $('#fd')?.value || '';
  const type    = $('#ft')?.value || '';
  const status  = $('#fs')?.value || '';

  return all.filter(t =>
    (!type    || t.type === type) &&
    (!status  || t.status === status) &&
    (!date    || ymd(t.ts) === date) &&
    (!keyword || (t.cp + t.ref + (t.note || '') + TYPE_LABEL[t.type]).toLowerCase().includes(keyword))
  );
}

function updateHistoryList() {
  const all     = userTx(currentUser());
  const matches = getFilteredTransactions();

  $('#list').innerHTML = matches.length
    ? matches.map(transactionRow).join('')
    : `<p class="empty">${all.length ? 'No transactions match these filters. Clear a filter to see more.' : 'No transactions yet. Top up to get started.'}</p>`;
}

function selectRecipientInForm(match) {
  const me = currentUser();
  const result = $('#rres');
  if (!result) return;

  if (!match) {
    $('#rid').value = '';
    return;
  }

  $('#rin').value = match.handle;
  $('#rid').value = match.id;
  const isFav = (me.favorites || []).includes(match.id);

  result.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:0.5rem;flex-wrap:wrap">
      <span>Sending to <b>${esc(match.name)}</b> (${esc(match.handle)}) ${match.verified ? verifiedTag() : ''}</span>
      <button type="button" class="fav-toggle ${isFav ? 'is-fav' : ''}" data-act="toggle-fav" data-id="${match.id}">
        ${isFav ? '&#9733; Favorited' : '&#9734; Favorite'}
      </button>
    </div>`;
}

function showAuthView(mode = 'login') {
  const isRegister = mode === 'register';

  $('#auth').innerHTML = `
    <div style="display:flex;align-items:center;gap:0.65rem;margin-bottom:0.35rem">
      <svg width="42" height="42" viewBox="0 0 36 36" aria-hidden="true">
        <path d="M6 4h16c5.5 0 9 3.2 9 8.2S27.5 20.5 22 20.5h-7v11.5L6 26V4z" fill="#22c55e"/>
        <path d="M15 11h6.2c2.2 0 3.6 1.2 3.6 3s-1.4 3-3.6 3H15v-6z" fill="#f5f7f4"/>
        <path d="M6 26l9-5.5V32L6 26z" fill="#0a3b1e"/>
      </svg>
      <h1 style="font-size:2.2rem;margin:0;letter-spacing:-0.03em">pocketly</h1>
    </div>
    <p class="hint" style="margin-bottom:1.1rem">Power your life with one wallet &#9889;</p>

    <div class="seg" role="group" aria-label="Choose form">
      <button class="ghost" data-act="tab" data-t="login" aria-pressed="${!isRegister}">Log in</button>
      <button class="ghost" data-act="tab" data-t="register" aria-pressed="${isRegister}">Create account</button>
    </div>

    <form class="card" data-form="${mode}" novalidate>
      ${isRegister ? `
        <label for="gn">Full name</label>
        <input id="gn" autocomplete="name">

        <label for="ge">Email</label>
        <input id="ge" type="email" autocomplete="email">

        <label for="gp">Password (8+ characters)</label>

        <div class="password-field">
        <input
        id="gp"
        type="password"
        autocomplete="new-password">

        <button
        type="button"
        class="ghost password-toggle"
        data-act="toggle-password"
        data-target="gp"
        aria-label="Show password"
        aria-pressed="false"
        title="Show password"
        style="display:flex;align-items:center;justify-content:center">
        ${EYE_OPEN}
        </button>
        </div>
        <label for="gpin">Transaction PIN (4 to 6 digits)</label>
        <input id="gpin" type="password" inputmode="numeric" maxlength="6" autocomplete="off">` : `
        <label for="lid">Email or handle</label>
        <input id="lid" autocomplete="username" value="demo@pocketly.ph">

        <label for="lpw">Password</label>

        <div class="password-field">
        <input
        id="lpw"
        type="password"
        autocomplete="current-password"
        value="demo1234">

    <button
        type="button"
        class="ghost password-toggle"
        data-act="toggle-password"
        data-target="lpw"
        aria-label="Show password"
        aria-pressed="false"
        title="Show password"
        style="display:flex;align-items:center;justify-content:center">
        ${EYE_OPEN}
    </button>
    </div>

        <p class="hint">Test accounts: <b>demo@pocketly.ph</b> or <b>juan@pocketly.ph</b>, password <b>demo1234</b>, PIN <b>1234</b>.</p>`}

      <p class="err" id="e1" role="alert"></p>
      <button class="primary">${isRegister ? 'Create account' : 'Log in'}</button>
    </form>`;
}


/* =============================================================================
   5. FORM HANDLERS
   ============================================================================= */

async function runGuarded(form, task) {
  const button = $('.primary', form);
  if (button.disabled) return;

  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Please wait…';

  try {
    await delay(400);
    await task();
  } catch (error) {
    showFormError(form, error.message || 'Something went wrong. Try again.');
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

const formHandlers = {

  login: form => runGuarded(form, async () => {
    await Auth.login($('#lid', form).value, $('#lpw', form).value);
    const hasPaymentRequest =
    location.hash.startsWith('#/send?to=');

    if (!hasPaymentRequest) {
    location.hash = '';}
    render();
    }),

  register: form => runGuarded(form, async () => {
    await Auth.register({
      name:  $('#gn', form).value,
      email: $('#ge', form).value,
      pwd:   $('#gp', form).value,
      pin:   $('#gpin', form).value
    });
    const hasPaymentRequest = location.hash.startsWith('#/send?to=');
    if (!hasPaymentRequest) {
      location.hash = '';
    }
    render();
    toast('Account created');
  }),

  send(form) {
    const me    = currentUser();
    const query = $('#rin', form).value.trim();
    const raw   = $('#amt', form).value;
    const note  = $('#note', form).value.trim();
    const to    = db.users.find(u => u.id === $('#rid', form).value) || findUser(query);

    if (to && to.id === me.id)                 return showFormError(form, 'You cannot send money to yourself.');
    if (!to && query.length < 2)               return showFormError(form, 'Enter a recipient name, wallet ID, email or handle.');
    if (!to && STRICT_LOOKUP.test(query))      return showFormError(form, 'No wallet found for that email, handle or wallet ID.');

    try {
      const amount = validateAmount(me, raw, { outgoing: true });

      const recipientRows = to
        ? [['To', `${to.name} (${to.handle})`], ['Wallet ID', to.walletId]]
        : [['To', query], ['Recipient type', 'Outside Pocketly (no wallet)']];

      const rows = [
        ...recipientRows,
        ['Amount', fmt(amount)],
        ['Fee', fmt(0)],
        ['Total', fmt(amount)],
        note ? ['Note', note] : null
      ];

      confirmTransaction({
        title: 'Review transfer',
        needsPin: true,
        rows,
        run: () => transfer(currentUser(), to ? to.id : '', raw, query, note)
      });
    } catch (error) {
      showFormError(form, error.message);
    }
  },

  cash(form) {
    const kind    = form.dataset.form;
    const channel = $('#ch', form).value;
    const raw     = $('#amt', form).value;
    const isOut   = kind === 'cashout';
    const parsed  = Money.parse(raw);

    try {
      const fee    = parsed > 0 ? FEES[kind][channel](parsed) : 0;
      const amount = validateAmount(currentUser(), raw, { outgoing: isOut, fee });

      const rows = [
        ['Channel', CHANNEL_LABEL[channel]],
        ['Amount',  fmt(amount)],
        ['Fee',     fmt(fee)],
        [isOut ? 'Total deducted' : 'Total to pay', fmt(amount + fee)]
      ];
      if (isOut) rows.push(['Estimated status', channel === 'bank' ? 'Pending' : 'Completed']);

      confirmTransaction({
        title: isOut ? 'Review withdrawal' : 'Review top-up',
        needsPin: isOut,
        rows,
        run: () => cashTransaction(currentUser(), kind, channel, raw)
      });
    } catch (error) {
      showFormError(form, error.message);
    }
  },

  request(form) {
    const raw    = $('#amt', form).value.trim();
    const amount = raw ? Money.parse(raw) : 0;

    if (amount === null || (raw && amount <= 0)) {
      return showFormError(form, 'Enter a valid amount greater than zero, or leave it empty.');
    }
    if (amount > 5000000) {
      return showFormError(form, 'Requested amount cannot exceed the maximum wallet limit of ₱50,000.00.');
    }

    $('#pcard').innerHTML = paymentCard(currentUser(), amount);
    toast('Payment request updated');
  },

  profile(form) {
    const user  = currentUser();
    const name  = $('#pn', form).value.trim();
    const email = $('#pe', form).value.trim().toLowerCase();

    if (name.length < 2)            return showFormError(form, 'Display name must be at least 2 characters.');
    if (!EMAIL_PATTERN.test(email)) return showFormError(form, 'Enter a valid email address.');
    if (db.users.some(u => u.id !== user.id && u.email === email)) {
      return showFormError(form, 'That email is already used by another account.');
    }

    user.name    = name;
    user.email   = email;
    user.contact = $('#pc', form).value.trim();

    save();
    render();
    toast('Changes saved');
  }
};

function choosePhoto(file) {
  if (!file) return;
  if (!file.type.startsWith('image/')) return toast('Choose an image file.');
  if (file.size > 5e6)                 return toast('Image must be under 5 MB.');

  const image = new Image();
  const url   = URL.createObjectURL(file);

  image.onload = () => {
    const size   = 160;
    const side   = Math.min(image.width, image.height);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;

    canvas.getContext('2d').drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, size, size);
    URL.revokeObjectURL(url);

    const user = currentUser();
    const previous = user.avatar;
    user.avatar = canvas.toDataURL('image/jpeg', 0.85);

    try {
      save();
    } catch {
      user.avatar = previous;
      return toast('Could not save the photo. Storage is full.');
    }

    render();
    toast('Photo updated');
  };

  image.onerror = () => {
    URL.revokeObjectURL(url);
    toast('That image could not be read.');
  };

  image.src = url;
}


/* =============================================================================
   6. ROUTER AND EVENTS
   ============================================================================= */

function render() {
  const user = currentUser();

  $('#auth').hidden = !!user;
  $('#app').hidden  = !user;

  if (!user) {
    showAuthView('login');
    return;
  }

  settlePending();

  const [rawRoute, queryString] = location.hash.replace(/^#\/?/, '').split('?');
  const route  = rawRoute || 'home';
  const isCash = route === 'cashin' || route === 'cashout';
  const key    = isCash || views[route] ? route : 'home';

  $('#view').innerHTML = isCash ? cashView(route, user) : views[key](user);

  document.querySelectorAll('.tabs a').forEach(link => {
    if (link.dataset.r === key) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });

if (key === 'send' && queryString) {
    const params = new URLSearchParams(queryString);
    const preTo = params.get('to');

    if (preTo) {
      const match = findUser(preTo);

      if (match && match.id === user.id) {
        toast('You opened your own payment request link.');
      } else if (match) {
        selectRecipientInForm(match);

        const requestedAmount = params.get('amount');
        if (requestedAmount !== null) {
          const parsedAmount = Money.parse(requestedAmount);
          if (parsedAmount !== null && parsedAmount > 0) {
            $('#amt').value = requestedAmount;
          }
        }
        $('#amt')?.focus();
      } else {
        toast('Recipient wallet from payment link was not found.');
      }
    }
}}

document.addEventListener('submit', event => {
  event.preventDefault();

  const name = event.target.dataset.form;
  if (!name) return;

  const handler = formHandlers[name] || (name.startsWith('cash') ? formHandlers.cash : null);
  if (handler) handler(event.target);
});

document.addEventListener('input', event => {
  const field = event.target;
  const form  = field.closest('form[data-form]');

  if (form) {
    $('#e1', form).textContent = '';
    field.removeAttribute('aria-invalid');

    if (field.id === 'rin') {
      $('#rid').value = '';
      $('#rres').textContent = '';
    }

    if (form.dataset.form.startsWith('cash')) updateBreakdown(form);
  }

  if (field.closest('#filters')) updateHistoryList();
});

document.addEventListener('change', event => {
  if (event.target.id === 'pf') choosePhoto(event.target.files[0]);
});

document.addEventListener('click', async event => {
  const button = event.target.closest('[data-act]');
  if (!button) return;

  const action = button.dataset.act;

  if (action === 'toggle-password') {
    const input = document.getElementById(button.dataset.target);

    if (!input) return;

    const isPassword = input.type === 'password';

    input.type = isPassword ? 'text' : 'password';

    button.innerHTML = isPassword ? EYE_CLOSED : EYE_OPEN;

    button.setAttribute(
        'aria-label',
        isPassword ? 'Hide password' : 'Show password'
    );

    button.setAttribute(
        'title',
        isPassword ? 'Hide password' : 'Show password'
    );

    button.setAttribute('aria-pressed', String(isPassword));

    return;
}

  if (action === 'close') {
    clearInterval(lockInterval);
    $('#modal').close();

  } else if (action === 'logout') {
    sessionStorage.removeItem(SES_KEY);
    location.hash = '';
    render();

  } else if (action === 'notifications') {
    const user = currentUser();
    const recent = userTx(user).slice(0, 3);
    openModal(`
      <h2>Notifications</h2>
      ${recent.length
        ? recent.map(t => `<p class="hint" style="padding:0.45rem 0;border-bottom:1px solid var(--line)">
            <b>${TYPE_LABEL[t.type]}</b>: ${esc(t.cp)} (${fmt(Math.abs(t.net))}) &bull; <i>${cap(t.status)}</i>
          </p>`).join('')
        : '<p class="empty">No recent alerts.</p>'}
      <button class="primary" data-act="close">Done</button>`);

  } else if (action === 'tab') {
    showAuthView(button.dataset.t);

  } else if (action === 'toggle-bal') {
    balanceHidden = !balanceHidden;
    localStorage.setItem(HIDE_BAL_KEY, balanceHidden ? '1' : '0');
    render();

  } else if (action === 'tx') {
    showReceipt(db.tx.find(t => t.id === button.dataset.id));

  } else if (action === 'reverse') {
    try {
      const revTx = cancelPendingCashout(currentUser(), button.dataset.id);
      showReceipt(revTx, 'Reversal posted');
      render();
      toast('Pending cash-out cancelled; Reversal entry posted');
    } catch (err) {
      toast(err.message);
    }

  } else if (action === 'print') {
    window.print();

  } else if (action === 'export-csv') {
    exportHistoryCsv(getFilteredTransactions());

  } else if (action === 'pick-recip') {
    const match = db.users.find(u => u.id === button.dataset.id);
    if (match) {
      selectRecipientInForm(match);
      $('#amt')?.focus();
    }

  } else if (action === 'toggle-fav') {
    const isFav = toggleFavoriteRecipient(currentUser(), button.dataset.id);
    const match = db.users.find(u => u.id === button.dataset.id);
    if (match) selectRecipientInForm(match);
    toast(isFav ? 'Added to favorites' : 'Removed from favorites');

  } else if (action === 'rmphoto') {
    const user = currentUser();
    delete user.avatar;
    save();
    render();
    toast('Photo removed');

  } else if (action === 'verify') {
    currentUser().verified = true;
    save();
    render();
    toast('Account verified');

  } else if (action === 'find') {
    const query  = $('#rin').value.trim();
    const match  = findUser(query);
    const result = $('#rres');

    if (match && match.id === currentUser().id) {
      $('#rid').value = '';
      result.innerHTML = errorText('You cannot send money to yourself.');

    } else if (!match) {
      $('#rid').value = '';
      result.innerHTML = query.length < 2
        ? errorText('Enter a recipient name, wallet ID, email or handle.')
        : STRICT_LOOKUP.test(query)
          ? errorText('No wallet found. Check the email, handle or wallet ID.')
          : `No Pocketly wallet matches. You can still send to <b>${esc(query)}</b> as an outside recipient.`;

    } else {
      selectRecipientInForm(match);
    }

  } else if (action === 'scan-modal') {
    openModal(`
      <h2>Scan or Paste Payment Link</h2>
      <p class="hint">Paste a Pocketly payment URL, Wallet ID, or @handle to pay instantly.</p>
      <label for="scanInput">Payment Link or Wallet ID</label>
      <input id="scanInput" type="text" placeholder="e.g. ...#/send?to=PKT... or @juan" autocomplete="off">
      <p class="err" id="scanErr" role="alert"></p>
      <div class="row" style="margin-top:0.75rem">
        <button type="button" class="ghost" data-act="close">Cancel</button>
        <button type="button" class="primary" style="margin:0" data-act="process-scan">Continue to Pay</button>
      </div>`);
    $('#scanInput')?.focus();

  } else if (action === 'process-scan') {
    const raw = ($('#scanInput')?.value || '').trim();
    const errEl = $('#scanErr');
    if (!raw) {
      if (errEl) errEl.textContent = 'Paste a payment link, Wallet ID, or @handle.';
      return;
    }

    const sendMatch = raw.match(/#\/send\?(.+)$/i);
    if (sendMatch) {
      $('#modal').close();
      location.hash = `#/send?${sendMatch[1]}`;
      return;
    }

    const target = findUser(raw);
    if (!target) {
      if (errEl) errEl.textContent = 'No Pocketly wallet matched that link or ID.';
      return;
    }
    if (target.id === currentUser().id) {
      if (errEl) errEl.textContent = 'You cannot pay your own wallet.';
      return;
    }

    $('#modal').close();
    location.hash = `#/send?to=${encodeURIComponent(target.walletId)}`;

    } else if (action === 'download-qr') {
    const qrImg = $('#pcard .qr img');
    if (!qrImg) return toast('QR image unavailable.');
    const a = document.createElement('a');
    a.href = qrImg.src;
    a.download = `pocketly-qr-${(button.dataset.name || 'wallet').replace(/^@/, '')}.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    toast('QR code saved');

    } else if (action === 'copy') {
    try {
      await navigator.clipboard.writeText(button.dataset.v);
      toast('Link copied');
    } catch {
      toast('Copy failed. Select the link and copy it.');
    }
  }
});

window.addEventListener('hashchange', () => {
  render();
  window.scrollTo(0, 0);
  if (!$('#app').hidden) $('#view').focus({ preventScroll: true });
});


/* =============================================================================
   7. BOOT
   ============================================================================= */

$('#modal')?.addEventListener('close', () => clearInterval(lockInterval));

initDb()
  .then(render)
  .catch(() => {
    $('#auth').hidden = false;
    $('#auth').innerHTML = '<p class="err">Storage is unavailable in this browser, so the wallet cannot start. Allow site data and reload.</p>';
  });
