import { LANGUAGES, RTL, STRINGS, detectLanguage } from './i18n.js';

const $ = (s) => document.querySelector(s);
const DAY = 86400000;
const UNIT_DAYS = { day: 1, week: 7, month: 365.25 / 12, year: 365.25 };
const COMMON_CURRENCIES = ['USD', 'EUR', 'GBP', 'CNY', 'JPY', 'INR', 'BRL', 'RUB', 'CAD', 'AUD', 'CHF', 'MXN', 'KRW', 'SAR', 'AED', 'BDT'];

let config = {};
let purchases = [];
let lang = detectLanguage();
let currency = 'EUR';
let unit = localStorage.getItem('unit') || 'month';
let sort = JSON.parse(localStorage.getItem('sort') || '{"key":"rate","asc":false}');
let money;

// ---------- i18n ----------
const t = (key, vars = {}) =>
  (STRINGS[lang][key] ?? STRINGS.en[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');
const errMsg = (err) => t('e_' + (err.code || 'generic'));

function applyLanguage() {
  document.documentElement.lang = lang;
  document.documentElement.dir = RTL.has(lang) ? 'rtl' : 'ltr';
  document.querySelectorAll('[data-i18n]').forEach((el) => (el.textContent = t(el.dataset.i18n)));
  document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => (el.placeholder = t(el.dataset.i18nPlaceholder)));
  document.querySelectorAll('[data-i18n-title]').forEach((el) => { el.title = t(el.dataset.i18nTitle); el.setAttribute('aria-label', el.title); });
  document.querySelectorAll('#unit button').forEach((b) => (b.textContent = '/ ' + t(b.dataset.unit)));
  money = new Intl.NumberFormat(lang, { style: 'currency', currency });
  updateAuthMode();
  if (!$('#app').hidden) render();
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json' },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Error'), { status: res.status, code: data.code });
  return data;
}

// ---------- Computations ----------
const today = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };
const daysSince = (iso) => {
  const [y, m, d] = iso.split('-').map(Number);
  return Math.round((today() - new Date(y, m - 1, d)) / DAY);
};
// The purchase day counts as day 1 of use (avoids division by zero)
const usageDays = (iso) => Math.max(1, daysSince(iso) + 1);
// Spread the price over the elapsed units, never fewer than one: an item can't cost more per unit than its price
const rate = (p) => (p.price_cents / 100) / Math.max(1, usageDays(p.purchased_on) / UNIT_DAYS[unit]);

const fmtUnit = (n, u) => new Intl.NumberFormat(lang, { style: 'unit', unit: u, unitDisplay: 'short' }).format(n);
function humanAge(iso) {
  const d = daysSince(iso);
  if (d < 0) return t('upcoming');
  if (d === 0) return t('today');
  if (d < 31) return fmtUnit(d, 'day');
  const months = Math.floor(d / UNIT_DAYS.month);
  if (months < 12) return fmtUnit(months, 'month');
  const y = Math.floor(d / 365.25), rm = Math.floor((d - y * 365.25) / UNIT_DAYS.month);
  return fmtUnit(y, 'year') + (rm ? ' ' + fmtUnit(rm, 'month') : '');
}
const fmtRate = (v) => (v > 0 && v < 0.01 ? '< ' + money.format(0.01) : money.format(v));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- Rendering ----------
function render() {
  document.querySelectorAll('#unit button').forEach((b) => b.classList.toggle('active', b.dataset.unit === unit));
  $('#rate-th').textContent = t('costPer', { u: t(unit) });
  document.querySelectorAll('th[data-sort]').forEach((th) => {
    th.classList.toggle('sorted', th.dataset.sort === sort.key);
    th.classList.toggle('asc', th.dataset.sort === sort.key && sort.asc);
  });

  const keyFn = {
    name: (p) => p.name.toLowerCase(),
    price: (p) => p.price_cents,
    date: (p) => p.purchased_on,
    age: (p) => daysSince(p.purchased_on),
    rate: (p) => rate(p),
  }[sort.key];
  const list = [...purchases].sort((a, b) => {
    const x = keyFn(a), y = keyFn(b);
    return (x < y ? -1 : x > y ? 1 : 0) * (sort.asc ? 1 : -1);
  });

  $('#rows').innerHTML = list.map((p) => `
    <tr data-id="${p.id}">
      <td class="name">${esc(p.name)}${p.note ? `<small>${esc(p.note)}</small>` : ''}</td>
      <td class="num">${money.format(p.price_cents / 100)}</td>
      <td>${new Date(p.purchased_on + 'T00:00').toLocaleDateString(lang, { dateStyle: 'medium' })}</td>
      <td class="num">${humanAge(p.purchased_on)}</td>
      <td class="num rate">${fmtRate(rate(p))}</td>
    </tr>`).join('');
  $('#empty').hidden = purchases.length > 0;

  const total = purchases.reduce((s, p) => s + p.price_cents / 100, 0);
  const totalRate = purchases.reduce((s, p) => s + rate(p), 0);
  $('#stats').innerHTML = purchases.length ? `
    <div class="stat"><div class="v">${money.format(total)}</div><div class="l">${t('totalSpent')}</div></div>
    <div class="stat"><div class="v">${fmtRate(totalRate)}</div><div class="l">${t('combinedCost', { u: t(unit) })}</div></div>` : '';
}

async function load() {
  purchases = await api('/api/purchases');
  render();
}

// ---------- Purchase form ----------
const dlg = $('#dlg');
const form = $('#purchase-form');
function openForm(p) {
  form.reset();
  $('#form-error').hidden = true;
  $('#dlg-title').textContent = t(p ? 'editPurchase' : 'newPurchase');
  form.id.value = p?.id || '';
  form.name.value = p?.name || '';
  form.price.value = p ? (p.price_cents / 100).toString() : '';
  form.purchased_on.value = p?.purchased_on || new Date().toLocaleDateString('sv-SE');
  form.note.value = p?.note || '';
  $('#delete-btn').hidden = !p;
  dlg.showModal();
  if (!p) form.name.focus();
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = Object.fromEntries(new FormData(form));
  try {
    if (body.id) await api(`/api/purchases/${body.id}`, { method: 'PUT', body });
    else await api('/api/purchases', { method: 'POST', body });
    dlg.close();
    load();
  } catch (err) {
    $('#form-error').textContent = errMsg(err);
    $('#form-error').hidden = false;
  }
});
$('#cancel-btn').onclick = () => dlg.close();
$('#delete-btn').onclick = async () => {
  if (!confirm(t('confirmDelete'))) return;
  await api(`/api/purchases/${form.id.value}`, { method: 'DELETE' });
  dlg.close();
  load();
};
$('#add-btn').onclick = () => openForm(null);
$('#rows').onclick = (e) => {
  const tr = e.target.closest('tr[data-id]');
  if (tr) openForm(purchases.find((p) => p.id === Number(tr.dataset.id)));
};
$('#unit').onclick = (e) => {
  if (!e.target.dataset.unit) return;
  unit = e.target.dataset.unit;
  localStorage.setItem('unit', unit);
  render();
};
document.querySelector('thead').onclick = (e) => {
  const k = e.target.dataset?.sort;
  if (!k) return;
  sort = { key: k, asc: sort.key === k ? !sort.asc : k === 'name' };
  localStorage.setItem('sort', JSON.stringify(sort));
  render();
};

// ---------- Settings ----------
const settingsDlg = $('#settings-dlg');
$('#lang-select').innerHTML = Object.entries(LANGUAGES).map(([k, v]) => `<option value="${k}">${v}</option>`).join('');

function fillCurrencies() {
  const names = new Intl.DisplayNames(lang, { type: 'currency' });
  const opt = (c) => `<option value="${c}">${c} — ${esc(names.of(c))}</option>`;
  const rest = Intl.supportedValuesOf('currency').filter((c) => !COMMON_CURRENCIES.includes(c));
  $('#currency-select').innerHTML = COMMON_CURRENCIES.map(opt).join('') + '<option disabled>──────</option>' + rest.map(opt).join('');
}

$('#settings-btn').onclick = () => {
  $('#settings-error').hidden = true;
  $('#lang-select').value = lang;
  $('#currency-field').hidden = !config.user;
  if (config.user) { fillCurrencies(); $('#currency-select').value = currency; }
  settingsDlg.showModal();
};
$('#settings-cancel').onclick = () => settingsDlg.close();
$('#settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    if (config.user && $('#currency-select').value !== currency) {
      currency = (await api('/api/settings', { method: 'PUT', body: { currency: $('#currency-select').value } })).currency;
    }
    lang = $('#lang-select').value;
    localStorage.setItem('lang', lang);
    applyLanguage();
    settingsDlg.close();
  } catch (err) {
    $('#settings-error').textContent = errMsg(err);
    $('#settings-error').hidden = false;
  }
});

// ---------- Auth ----------
let registerMode = false;
function updateAuthMode() {
  $('#auth-title').textContent = t(registerMode ? 'createAccount' : 'signIn');
  $('#login-submit').textContent = t(registerMode ? 'createAccountSubmit' : 'signIn');
  $('#register-btn').textContent = t(registerMode ? 'haveAccount' : 'createAccount');
  $('#login-form').password.autocomplete = registerMode ? 'new-password' : 'current-password';
}
function showAuth(errorCode) {
  $('#auth').hidden = false;
  $('#app').hidden = true;
  if (errorCode) { $('#auth-error').textContent = t('e_' + errorCode); $('#auth-error').hidden = false; }
  $('#login-form').hidden = !config.localAuth;
  $('#register-btn').hidden = !config.registration;
  $('#oidc-box').hidden = !config.oidc;
  $('#oidc-sep').hidden = !config.localAuth;
  $('#oidc-btn').textContent = config.oidcLabel;
}
$('#register-btn').onclick = () => { registerMode = !registerMode; updateAuthMode(); };
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api(registerMode ? '/api/auth/register' : '/api/auth/login', { method: 'POST', body: Object.fromEntries(new FormData(e.target)) });
    location.href = '/';
  } catch (err) { showAuth(err.code || 'generic'); }
});
$('#logout').onclick = async () => { await api('/api/auth/logout', { method: 'POST' }); location.href = '/'; };

// ---------- Startup ----------
(async () => {
  config = await api('/api/config');
  currency = config.user?.currency || config.currency;
  applyLanguage();
  const error = new URLSearchParams(location.search).get('error');
  if (error) history.replaceState(null, '', '/');

  if (!config.user) {
    if (config.oidcAutoRedirect && config.oidc && !config.localAuth && !error) return (location.href = '/auth/oidc/login');
    return showAuth(error);
  }
  $('#username').textContent = config.user.name;
  $('#username').hidden = false;
  $('#logout').hidden = false;
  $('#app').hidden = false;
  await load();
  // Recompute when returning to the app (the day may have changed)
  document.addEventListener('visibilitychange', () => { if (!document.hidden) render(); });
})();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js');
