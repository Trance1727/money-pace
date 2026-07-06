'use strict';

const APP_VERSION = '0.9.0-beta';
const STORAGE_KEY = 'money-pace-budget-v1';
const PREVIOUS_STORAGE_KEY = 'yohaku-budget-v1';
const LEGACY_RECORDS_KEY = 'neon-ledger-transactions-v1';
const LEGACY_FIXED_KEY = 'neon-ledger-templates-v1';
const CATEGORIES = ['食費', '日用品', '交通', '外食', '趣味', '医療', 'その他'];
const CATEGORY_ICONS = { '食費': '食', '日用品': '日', '交通': '交', '外食': '外', '趣味': '趣', '医療': '医', 'その他': '他' };
const MAX_BACKUP_FILE_SIZE = 5 * 1024 * 1024;
const MAX_RECORDS = 20000;
const MAX_TEXT_LENGTH = 200;

let state = loadState();
let editingExpenseId = null;
let editingFavoriteId = null;
let editingFixedId = null;
let lastUndoExpenseId = null;
let activeDetailExpenseId = null;
const historyFilters = { query: '', category: 'all', period: 'period', sort: 'newest', start: '', end: '' };

const $ = (selector) => document.querySelector(selector);

// Date helpers use local time so records do not shift by one day around midnight.
function toDateInputValue(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function createEmptyState() {
  return { version: 4, settings: { payday: 25, adjustPayday: true, lastCategory: '食費', hasBackup: false }, incomes: {}, fixedCosts: [], expenses: [], favorites: [] };
}

function loadState() {
  // Check each known key independently so one damaged entry cannot hide a valid older backup.
  for (const key of [STORAGE_KEY, PREVIOUS_STORAGE_KEY]) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const normalized = normalizeState(JSON.parse(raw));
      if (normalized) return normalized;
    } catch (_) { /* Continue to the next known key when one entry is malformed. */ }
  }
  return migrateLegacyData();
}

function migrateLegacyData() {
  const next = createEmptyState();
  try {
    const records = JSON.parse(localStorage.getItem(LEGACY_RECORDS_KEY) || '[]');
    if (Array.isArray(records)) {
      records.forEach((record) => {
        if (!record || !Number.isFinite(Number(record.amount)) || !/^\d{4}-\d{2}-\d{2}$/.test(record.date || '')) return;
        if (record.type === 'income') {
          const month = record.date.slice(0, 7);
          if (!Array.isArray(next.incomes[month])) next.incomes[month] = [];
          next.incomes[month].push({ id: String(record.id || makeId()), name: String(record.memo || '収入'), amount: Number(record.amount) });
        } else {
          next.expenses.push({ id: String(record.id || makeId()), amount: Number(record.amount), category: normalizeCategory(record.category), memo: String(record.memo || ''), date: record.date, createdAt: Number(record.createdAt) || Date.now() });
        }
      });
    }
    const legacyFixed = JSON.parse(localStorage.getItem(LEGACY_FIXED_KEY) || '[]');
    if (Array.isArray(legacyFixed)) next.fixedCosts = legacyFixed.filter((item) => item && Number(item.amount) > 0).map((item) => ({ id: String(item.id || makeId()), name: String(item.name || item.memo || '固定費'), amount: Number(item.amount) }));
  } catch (_) { /* Ignore invalid legacy data. */ }
  return normalizeState(next) || createEmptyState();
}

function normalizeCategory(category) {
  const aliases = { '交通費': '交通', 'ゲーム': '趣味', '娯楽': '趣味', 'サブスク': 'その他' };
  const normalized = aliases[category] || category;
  return CATEGORIES.includes(normalized) ? normalized : 'その他';
}

function normalizeText(value, maxLength = MAX_TEXT_LENGTH) {
  return String(value ?? '').slice(0, maxLength);
}

function isSafeId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value);
}

function normalizeId(value) {
  const id = String(value ?? '');
  return isSafeId(id) ? id : makeId();
}

function isValidState(value) {
  if (!value || typeof value !== 'object' || !value.settings || !isValidPayday(value.settings.payday) || !value.incomes || typeof value.incomes !== 'object' || !Array.isArray(value.fixedCosts) || !Array.isArray(value.expenses) || !Array.isArray(value.favorites)) return false;
  const incomesValid = Object.entries(value.incomes).every(([period, items]) => /^\d{4}-\d{2}(-\d{2})?$/.test(period) && Array.isArray(items) && items.every((item) => item && isSafeId(item.id) && typeof item.name === 'string' && Number.isFinite(Number(item.amount)) && Number(item.amount) > 0));
  const fixedValid = value.fixedCosts.every((item) => item && isSafeId(item.id) && typeof item.name === 'string' && Number.isFinite(Number(item.amount)) && Number(item.amount) > 0);
  const expensesValid = value.expenses.every((item) => item && isSafeId(item.id) && Number.isFinite(Number(item.amount)) && Number(item.amount) > 0 && typeof item.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.date) && CATEGORIES.includes(item.category) && typeof item.memo === 'string');
  const favoritesValid = value.favorites.every((item) => item && isSafeId(item.id) && typeof item.name === 'string' && item.name.trim() && Number.isFinite(Number(item.amount)) && Number(item.amount) > 0 && CATEGORIES.includes(item.category));
  return incomesValid && fixedValid && expensesValid && favoritesValid;
}

// Converts the previous single-number monthly income format to income rows.
function normalizeState(value) {
  if (!value || typeof value !== 'object' || !value.incomes || typeof value.incomes !== 'object' || !Array.isArray(value.fixedCosts) || !Array.isArray(value.expenses)) return null;
  if (value.expenses.length > MAX_RECORDS || value.fixedCosts.length > 500 || (Array.isArray(value.favorites) && value.favorites.length > 500) || Object.keys(value.incomes).length > 240) return null;
  const payday = value.settings?.payday ?? 25;
  const normalized = {
    version: 4,
    settings: { payday: isValidPayday(payday) ? payday : 25, adjustPayday: value.settings?.adjustPayday !== false, lastCategory: normalizeCategory(value.settings?.lastCategory || '食費'), hasBackup: value.settings?.hasBackup === true },
    incomes: {},
    fixedCosts: value.fixedCosts.map((item) => ({ id: normalizeId(item?.id), name: normalizeText(item?.name, 60), amount: Number(item?.amount) })),
    expenses: value.expenses.map((item) => ({ id: normalizeId(item?.id), amount: Number(item?.amount), category: normalizeCategory(item?.category), memo: normalizeText(item?.memo, 80), date: normalizeText(item?.date, 10), createdAt: Number.isFinite(Number(item?.createdAt)) ? Number(item.createdAt) : Date.now() })),
    favorites: Array.isArray(value.favorites) ? value.favorites.map((item) => ({ id: normalizeId(item?.id), name: normalizeText(item?.name, 50), amount: Number(item?.amount), category: normalizeCategory(item?.category) })) : []
  };
  for (const [period, incomeValue] of Object.entries(value.incomes)) {
    if (!/^\d{4}-\d{2}(-\d{2})?$/.test(period)) return null;
    if (Array.isArray(incomeValue)) {
      if (incomeValue.length > 50) return null;
      normalized.incomes[period] = incomeValue.map((item) => ({ id: normalizeId(item?.id), name: normalizeText(item?.name || '収入', 40), amount: Number(item?.amount) }));
    } else if (Number.isFinite(Number(incomeValue)) && Number(incomeValue) > 0) {
      normalized.incomes[period] = [{ id: makeId(), name: '月収', amount: Number(incomeValue) }];
    } else if (Number(incomeValue) === 0) {
      normalized.incomes[period] = [];
    } else return null;
  }
  return isValidState(normalized) ? normalized : null;
}

function isValidPayday(value) {
  return value === 'end' || (Number.isInteger(Number(value)) && Number(value) >= 1 && Number(value) <= 31);
}

function nominalPaydayForMonth(year, monthIndex, payday) {
  const lastDay = new Date(year, monthIndex + 1, 0).getDate();
  const day = payday === 'end' ? lastDay : Math.min(Number(payday), lastDay);
  return new Date(year, monthIndex, day);
}

const HOLIDAY_SUPPORTED_YEARS = new Set([2026, 2027, 2028, 2029, 2030]);
const holidayCache = new Map();

function nthWeekdayOfMonth(year, monthIndex, weekday, nth) {
  const first = new Date(year, monthIndex, 1);
  return new Date(year, monthIndex, 1 + (7 + weekday - first.getDay()) % 7 + (nth - 1) * 7);
}

function equinoxDay(year, type) {
  const base = type === 'vernal' ? 20.8431 : 23.2488;
  return Math.floor(base + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));
}

// Japanese holiday rules supported for 2026-2030. Outside this range only weekends are adjusted.
function buildJapaneseHolidays(year) {
  if (!HOLIDAY_SUPPORTED_YEARS.has(year)) return new Set();
  if (holidayCache.has(year)) return holidayCache.get(year);
  const holidays = new Set();
  const add = (date) => holidays.add(toDateInputValue(date));
  [[0, 1], [1, 11], [1, 23], [3, 29], [4, 3], [4, 4], [4, 5], [7, 11], [10, 3], [10, 23]].forEach(([month, day]) => add(new Date(year, month, day)));
  add(nthWeekdayOfMonth(year, 0, 1, 2));
  add(new Date(year, 2, equinoxDay(year, 'vernal')));
  add(nthWeekdayOfMonth(year, 6, 1, 3));
  add(nthWeekdayOfMonth(year, 8, 1, 3));
  add(new Date(year, 8, equinoxDay(year, 'autumnal')));
  add(nthWeekdayOfMonth(year, 9, 1, 2));

  // A weekday between two holidays becomes a Citizen's Holiday.
  for (let month = 0; month < 12; month += 1) {
    const last = new Date(year, month + 1, 0).getDate();
    for (let day = 2; day < last; day += 1) {
      const date = new Date(year, month, day);
      const key = toDateInputValue(date);
      if (holidays.has(key)) continue;
      const previous = new Date(date); previous.setDate(previous.getDate() - 1);
      const next = new Date(date); next.setDate(next.getDate() + 1);
      if (holidays.has(toDateInputValue(previous)) && holidays.has(toDateInputValue(next))) holidays.add(key);
    }
  }

  // A holiday on Sunday is observed on the next non-holiday weekday.
  [...holidays].forEach((key) => {
    const date = new Date(`${key}T00:00:00`);
    if (date.getDay() !== 0) return;
    const substitute = new Date(date);
    do { substitute.setDate(substitute.getDate() + 1); } while (substitute.getDay() === 0 || substitute.getDay() === 6 || holidays.has(toDateInputValue(substitute)));
    holidays.add(toDateInputValue(substitute));
  });
  holidayCache.set(year, holidays);
  return holidays;
}

function isJapaneseHoliday(date) {
  return buildJapaneseHolidays(date.getFullYear()).has(toDateInputValue(date));
}

function isNonBusinessDay(date) {
  return date.getDay() === 0 || date.getDay() === 6 || isJapaneseHoliday(date);
}

function adjustToPreviousBusinessDay(date) {
  const adjusted = new Date(date);
  while (isNonBusinessDay(adjusted)) adjusted.setDate(adjusted.getDate() - 1);
  return adjusted;
}

function paydayForMonth(year, monthIndex, payday) {
  const nominal = nominalPaydayForMonth(year, monthIndex, payday);
  const actual = state.settings.adjustPayday ? adjustToPreviousBusinessDay(nominal) : new Date(nominal);
  return { nominal, actual, adjusted: toDateInputValue(nominal) !== toDateInputValue(actual) };
}

// Pay-period calculation is isolated so a month-based view can be added later.
function getPayPeriod(referenceDate = new Date()) {
  const today = new Date(referenceDate.getFullYear(), referenceDate.getMonth(), referenceDate.getDate());
  const payday = state.settings.payday;
  const candidate = paydayForMonth(today.getFullYear(), today.getMonth(), payday);
  let previousPaydayInfo;
  let nextPaydayInfo;
  if (today < candidate.actual) {
    nextPaydayInfo = candidate;
    previousPaydayInfo = paydayForMonth(today.getFullYear(), today.getMonth() - 1, payday);
  } else {
    previousPaydayInfo = candidate;
    nextPaydayInfo = paydayForMonth(today.getFullYear(), today.getMonth() + 1, payday);
  }
  const start = new Date(previousPaydayInfo.actual);
  const nextPayday = new Date(nextPaydayInfo.actual);
  const end = new Date(nextPayday);
  end.setDate(end.getDate() - 1);
  const startKey = toDateInputValue(start);
  const endKey = toDateInputValue(end);
  const nextPaydayKey = toDateInputValue(nextPayday);
  const days = Math.round((end - today) / 86400000) + 1;
  return { start, end, nextPayday, nominalNextPayday: nextPaydayInfo.nominal, paydayAdjusted: nextPaydayInfo.adjusted, startKey, endKey, nextPaydayKey, days };
}

function formatShortDate(date) {
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

function formatWeekday(date) {
  return ['日', '月', '火', '水', '木', '金', '土'][date.getDay()];
}

function incomeEntriesForPeriod() {
  const period = getPayPeriod();
  const nominalKey = toDateInputValue(period.nominalNextPayday);
  return state.incomes[period.nextPaydayKey] || state.incomes[nominalKey] || state.incomes[period.nextPaydayKey.slice(0, 7)] || state.incomes[nominalKey.slice(0, 7)] || [];
}

function saveIncomeEntries(items) {
  const period = getPayPeriod();
  state.incomes[period.nextPaydayKey] = items;
  const nominalKey = toDateInputValue(period.nominalNextPayday);
  if (period.paydayAdjusted) state.incomes[nominalKey] = items;
  if (period.nextPaydayKey.slice(0, 7) in state.incomes) delete state.incomes[period.nextPaydayKey.slice(0, 7)];
}

function saveState() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); }
  catch (_) { showToast('保存できませんでした。ブラウザの保存設定を確認してください。', true); }
}

function makeId() {
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function yen(value) {
  const rounded = Math.round(value || 0);
  return `${rounded < 0 ? '−' : ''}¥${new Intl.NumberFormat('ja-JP').format(Math.abs(rounded))}`;
}

// Expense lists show the paid amount without a sign. Future refunds/income can use separate formatters.
function formatExpenseAmount(value) {
  const amount = Number(value);
  return yen(Number.isFinite(amount) ? Math.abs(amount) : 0);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char]);
}

function expensesForPeriod(period = getPayPeriod()) {
  return state.expenses.filter((expense) => expense.date >= period.startKey && expense.date <= period.endKey);
}

function getPreviousPayPeriod() {
  const current = getPayPeriod();
  const reference = new Date(current.start);
  reference.setDate(reference.getDate() - 1);
  return getPayPeriod(reference);
}

function calculateSummary() {
  const period = getPayPeriod();
  const income = incomeEntriesForPeriod().reduce((sum, item) => sum + Number(item.amount), 0);
  const fixed = state.fixedCosts.reduce((sum, item) => sum + Number(item.amount), 0);
  const spent = expensesForPeriod().reduce((sum, item) => sum + Number(item.amount), 0);
  const remaining = income - fixed - spent;
  const usableBudget = Math.max(0, income - fixed);
  const usageRate = usableBudget > 0 ? Math.max(0, spent / usableBudget * 100) : 0;
  const days = period.days;
  return { income, fixed, spent, remaining, usableBudget, usageRate: Number.isFinite(usageRate) ? usageRate : 0, days, daily: days > 0 ? remaining / days : 0 };
}

function evaluatePace(summary) {
  if (summary.income <= 0) return { message: '設定から収入を登録すると、支出ペースを確認できます。', warning: false };
  const period = getPayPeriod();
  const totalDays = Math.round((period.end - period.start) / 86400000) + 1;
  const elapsedDays = Math.max(1, totalDays - summary.days + 1);
  const usableBudget = summary.income - summary.fixed;
  if (usableBudget <= 0) return { message: '固定費が収入を上回っています。設定内容を一度確認しましょう。', warning: true };
  if (summary.remaining < 0) return { message: `${yen(Math.abs(summary.remaining))}ほど予算を超えています。ここから少しずつ整えていきましょう。`, warning: true };
  const expectedSpend = usableBudget * elapsedDays / totalDays;
  const projectedSpend = summary.spent / elapsedDays * totalDays;
  if (projectedSpend > usableBudget) {
    return { message: `今のペースでは給料日前に${yen(projectedSpend - usableBudget)}ほど不足する可能性があります。`, warning: true };
  }
  const margin = Math.max(0, expectedSpend - summary.spent);
  return { message: margin >= 500 ? `予定より${yen(margin)}余裕があります。このペースなら給料日まで持ちそうです。` : 'ちょうどいいペースです。この調子で進められそうです。', warning: false };
}

function getPaceVisual(summary) {
  const period = getPayPeriod();
  const totalDays = Math.max(1, Math.round((period.end - period.start) / 86400000) + 1);
  const elapsedDays = Math.min(totalDays, Math.max(1, totalDays - summary.days + 1));
  const expectedRate = Math.min(100, Math.max(0, elapsedDays / totalDays * 100));
  const usageRate = Number.isFinite(summary.usageRate) ? Math.max(0, summary.usageRate) : 0;
  if (summary.usableBudget <= 0) return { tone: 'neutral', label: '収入設定後に表示', usageRate: 0, expectedRate, usageStatus: '収入を設定すると表示できます', detail: `経過${elapsedDays}日・残り${summary.days}日` };
  const difference = usageRate - expectedRate;
  let tone = 'good';
  let label = '順調';
  let usageStatus = 'まだ余裕があります';
  if (usageRate >= 100 || summary.remaining < 0 || difference >= 18) {
    tone = 'danger'; label = '使いすぎ注意'; usageStatus = usageRate >= 100 ? '予算超過しています' : '今のペースに注意しましょう';
  } else if (difference >= 7) {
    tone = 'caution'; label = '少し注意'; usageStatus = '少しペースに注意';
  }
  return { tone, label, usageRate, expectedRate, usageStatus, detail: `経過${elapsedDays}日・残り${summary.days}日・支出${yen(summary.spent)}` };
}

function renderVisualStatus(summary) {
  const visual = getPaceVisual(summary);
  const displayUsage = Math.min(100, Math.max(0, visual.usageRate));
  $('#usage-percent').textContent = `${Math.round(visual.usageRate)}%`;
  $('#usage-fill').style.width = `${displayUsage}%`;
  $('#usage-status').textContent = visual.usageStatus;
  $('#pace-status').textContent = visual.label;
  $('#pace-gauge-fill').style.width = `${displayUsage}%`;
  $('#pace-target').style.left = `${Math.min(100, Math.max(0, visual.expectedRate))}%`;
  $('#pace-detail').textContent = visual.detail;
  const hero = $('.hero-card');
  const glance = $('.glance-panel');
  ['good', 'caution', 'danger', 'neutral'].forEach((tone) => { hero.classList.remove(tone); glance.classList.remove(tone); });
  hero.classList.add(visual.tone);
  glance.classList.add(visual.tone);

  const categories = categoryTotals().slice(0, 3);
  $('#mini-category-chart').innerHTML = categories.length ? categories.map((item) => `
    <div class="mini-chart-row">
      <div><span>${escapeHtml(item.category)}</span><strong>${formatExpenseAmount(item.amount)} <small>${item.percentage.toFixed(0)}%</small></strong></div>
      <div class="mini-track"><i style="width:${Math.min(100, Math.max(0, item.percentage))}%"></i></div>
    </div>`).join('') : '<div class="mini-empty"><strong>まだ支出がありません</strong><span>支出を追加するとカテゴリ別に表示されます</span></div>';
}

function render() {
  const summary = calculateSummary();
  const pace = evaluatePace(summary);
  const period = getPayPeriod();
  $('#period-label').textContent = `${formatShortDate(period.start)}〜${formatShortDate(period.end)}`;
  $('#next-payday-label').textContent = formatShortDate(period.nextPayday);
  $('#payday-setting').value = String(state.settings.payday);
  $('#adjust-payday').checked = state.settings.adjustPayday !== false;
  $('#backup-reminder').hidden = state.settings.hasBackup === true;
  const adjustment = $('#payday-adjustment');
  adjustment.hidden = !period.paydayAdjusted;
  adjustment.textContent = period.paydayAdjusted ? `※通常の給料日${formatShortDate(period.nominalNextPayday)}（${formatWeekday(period.nominalNextPayday)}）が土日祝に当たるため前倒し` : '';

  const remaining = $('#remaining-amount');
  remaining.textContent = yen(summary.remaining);
  remaining.classList.toggle('negative', summary.remaining < 0);
  $('#daily-guide').textContent = summary.days ? yen(summary.daily) : '—';
  $('#spent-total').textContent = yen(summary.spent);
  $('#fixed-total').textContent = yen(summary.fixed);
  $('#income-total').textContent = yen(summary.income);
  $('#income-heading-total').textContent = yen(summary.income);
  $('#fixed-heading-total').textContent = yen(summary.fixed);
  $('#fixed-count').textContent = `${state.fixedCosts.length}件を登録`;
  $('#days-left').textContent = `給料日前日まで${summary.days}日`;
  $('#remaining-message').textContent = summary.income === 0 ? '収入を設定すると計算できます' : summary.remaining < 0 ? '予算を超えています' : `${formatShortDate(period.end)}までの残り`;
  $('#pace-message').textContent = pace.message;
  $('#pace-message').classList.toggle('warning', pace.warning);
  renderVisualStatus(summary);

  renderIncomeRows();
  renderFavorites();
  renderExpenses();
  renderFixedCosts();
  renderCategoryAnalysis();
}

function renderFavorites() {
  $('#favorite-list').innerHTML = state.favorites.length ? state.favorites.map((item) => `
    <div class="favorite-item">
      <button class="favorite-apply" type="button" data-apply-favorite="${item.id}"><b>${escapeHtml(item.name)}</b><span>${formatExpenseAmount(item.amount)}</span></button>
      <button class="favorite-edit" type="button" data-edit-favorite="${item.id}" aria-label="${escapeHtml(item.name)}を編集">編集</button>
      <button class="favorite-delete" type="button" data-delete-favorite="${item.id}" aria-label="${escapeHtml(item.name)}を削除">×</button>
    </div>`).join('') : '<span class="favorites-empty">まだありません。支出登録時に保存できます。</span>';
}

function applyFavorite(id) {
  const favorite = state.favorites.find((item) => item.id === id);
  if (!favorite) return;
  const now = Date.now();
  const expenseId = makeId();
  state.expenses.push({ id: expenseId, amount: favorite.amount, category: favorite.category, memo: favorite.name, date: toDateInputValue(), createdAt: now });
  saveState();
  resetExpenseForm();
  render();
  showToast(`✓ ${favorite.name}を追加しました。`, false, expenseId);
  playSuccessFeedback();
}

function editFavorite(id) {
  const favorite = state.favorites.find((item) => item.id === id);
  if (!favorite) return;
  editingExpenseId = null;
  editingFavoriteId = id;
  $('#expense-amount').value = favorite.amount;
  $('#expense-category').value = favorite.category;
  $('#expense-memo').value = favorite.name;
  $('#expense-date').value = toDateInputValue();
  $('#expense-form-title').textContent = 'よく使う支出を編集';
  $('#expense-submit').textContent = 'テンプレートを更新';
  $('#cancel-expense-edit').hidden = false;
  $('#save-favorite-label').hidden = true;
  activateTab('expense');
  $('#expense-amount').focus();
}

function incomeRowHtml(item) {
  return `<div class="income-row" data-income-id="${item.id}">
    <input class="income-name" type="text" maxlength="40" value="${escapeHtml(item.name)}" placeholder="収入名" aria-label="収入名">
    <div class="money-input"><span>¥</span><input class="income-amount" type="number" min="1" step="1" value="${item.amount || ''}" placeholder="金額" aria-label="収入金額" autocomplete="off"></div>
    <button class="income-delete" type="button" data-delete-income="${item.id}" aria-label="この収入を削除">×</button>
  </div>`;
}

function renderIncomeRows() {
  const saved = incomeEntriesForPeriod();
  const rows = saved.length ? saved : [
    { id: makeId(), name: '自分', amount: '' },
    { id: makeId(), name: '配偶者', amount: '' }
  ];
  $('#income-rows').innerHTML = rows.map(incomeRowHtml).join('');
}

function readIncomeRows() {
  const rows = [...document.querySelectorAll('.income-row')].map((row) => ({
    id: row.dataset.incomeId || makeId(),
    name: row.querySelector('.income-name').value.trim(),
    amount: Number(row.querySelector('.income-amount').value),
    amountEntered: row.querySelector('.income-amount').value !== ''
  }));
  const entered = rows.filter((item) => item.amountEntered).map(({ amountEntered, ...item }) => item);
  const invalid = entered.some((item) => !item.name || !Number.isInteger(item.amount) || item.amount < 1);
  return { entered, invalid };
}

function historyDateRange() {
  const today = new Date();
  if (historyFilters.period === 'today') { const key = toDateInputValue(today); return { start: key, end: key }; }
  if (historyFilters.period === 'week') {
    const start = new Date(today);
    const weekday = today.getDay() || 7;
    start.setDate(today.getDate() - weekday + 1);
    const end = new Date(start); end.setDate(start.getDate() + 6);
    return { start: toDateInputValue(start), end: toDateInputValue(end) };
  }
  if (historyFilters.period === 'period') { const period = getPayPeriod(); return { start: period.startKey, end: period.endKey }; }
  if (historyFilters.period === 'custom') return { start: historyFilters.start, end: historyFilters.end };
  return { start: '', end: '' };
}

function filteredHistoryExpenses() {
  const query = historyFilters.query.trim().toLocaleLowerCase('ja');
  const range = historyDateRange();
  const filtered = state.expenses.filter((item) => {
    if (historyFilters.category !== 'all' && item.category !== historyFilters.category) return false;
    if (range.start && item.date < range.start) return false;
    if (range.end && item.date > range.end) return false;
    if (query) {
      const searchable = `${item.memo || ''} ${item.category || ''} ${item.amount}`.toLocaleLowerCase('ja');
      if (!searchable.includes(query)) return false;
    }
    return true;
  });
  const newest = (a, b) => b.date.localeCompare(a.date) || Number(b.createdAt || 0) - Number(a.createdAt || 0);
  if (historyFilters.sort === 'oldest') filtered.sort((a, b) => -newest(a, b));
  else if (historyFilters.sort === 'highest') filtered.sort((a, b) => Number(b.amount) - Number(a.amount) || newest(a, b));
  else if (historyFilters.sort === 'lowest') filtered.sort((a, b) => Number(a.amount) - Number(b.amount) || newest(a, b));
  else filtered.sort(newest);
  return filtered;
}

function renderExpenses() {
  const expenses = filteredHistoryExpenses();
  const total = expenses.reduce((sum, item) => sum + Number(item.amount || 0), 0);
  $('#expense-count').textContent = `${expenses.length}件`;
  $('#history-count').textContent = `${expenses.length}件`;
  $('#history-total').textContent = yen(total);
  $('#expense-list').innerHTML = expenses.length ? expenses.map((item) => `
    <article class="list-item" data-view-expense="${item.id}">
      <span class="category-icon">${CATEGORY_ICONS[item.category] || '他'}</span>
      <div class="item-main"><b>${escapeHtml(item.memo || item.category)}</b><span>${escapeHtml(item.category)} · ${item.date.replaceAll('-', '.')}</span></div>
      <strong class="item-amount">${formatExpenseAmount(item.amount)}</strong>
      <div class="item-controls"><button type="button" data-view-expense="${item.id}" aria-label="${escapeHtml(item.memo || item.category)}の詳細を表示">詳細</button><button type="button" data-edit-expense="${item.id}">編集</button><button type="button" class="delete" data-delete-expense="${item.id}">削除</button></div>
    </article>`).join('') : '<div class="list-empty">該当する支出はありません</div>';
}

function openExpenseDetail(id) {
  const item = state.expenses.find((expense) => expense.id === id);
  if (!item) return;
  activeDetailExpenseId = id;
  $('#detail-title').textContent = item.memo || item.category;
  $('#detail-date').textContent = item.date.replaceAll('-', '.');
  $('#detail-category').textContent = item.category;
  $('#detail-amount').textContent = formatExpenseAmount(item.amount);
  $('#detail-memo').textContent = item.memo || '—';
  $('#expense-detail').hidden = false;
  $('#close-detail').focus();
}

function closeExpenseDetail() {
  $('#expense-detail').hidden = true;
  activeDetailExpenseId = null;
}

function categoryTotals(period = getPayPeriod()) {
  const expenses = expensesForPeriod(period);
  const total = expenses.reduce((sum, item) => sum + Number(item.amount), 0);
  const totals = new Map(CATEGORIES.map((category) => [category, 0]));
  expenses.forEach((item) => totals.set(item.category, (totals.get(item.category) || 0) + Number(item.amount)));
  return [...totals.entries()].map(([category, amount]) => ({ category, amount, percentage: total > 0 ? amount / total * 100 : 0 })).filter((item) => item.amount > 0).sort((a, b) => b.amount - a.amount);
}

function renderCategoryAnalysis() {
  const currentPeriod = getPayPeriod();
  const previousPeriod = getPreviousPayPeriod();
  const currentExpenses = expensesForPeriod(currentPeriod);
  const previousExpenses = expensesForPeriod(previousPeriod);
  const items = categoryTotals(currentPeriod);
  const previousItems = categoryTotals(previousPeriod);
  const previousByCategory = new Map(previousItems.map((item) => [item.category, item.amount]));
  const total = items.reduce((sum, item) => sum + item.amount, 0);
  const previousTotal = previousItems.reduce((sum, item) => sum + item.amount, 0);
  const average = currentExpenses.length ? total / currentExpenses.length : 0;
  const dailyTotals = new Map();
  currentExpenses.forEach((item) => {
    const day = dailyTotals.get(item.date) || { amount: 0, count: 0 };
    day.amount += Number(item.amount); day.count += 1; dailyTotals.set(item.date, day);
  });
  const busiest = [...dailyTotals.entries()].sort((a, b) => b[1].amount - a[1].amount || b[1].count - a[1].count)[0];
  $('#analysis-total').textContent = yen(total);
  $('#analysis-count').textContent = `${currentExpenses.length}件`;
  $('#analysis-average').textContent = yen(average);
  $('#analysis-top-category').textContent = items.length ? `${items[0].category} ${yen(items[0].amount)}` : '—';
  $('#analysis-busiest-day').textContent = busiest ? formatShortDate(new Date(`${busiest[0]}T00:00:00`)) : '—';
  $('#analysis-busiest-detail').textContent = busiest ? `${yen(busiest[1].amount)}・${busiest[1].count}件` : '';

  const comparison = $('#period-comparison');
  comparison.className = 'period-comparison';
  if (!previousExpenses.length) {
    comparison.textContent = '前回期間のデータがないため、比較は次回から表示されます。';
  } else {
    const difference = total - previousTotal;
    comparison.classList.add(difference > 0 ? 'positive' : difference < 0 ? 'negative' : 'same');
    comparison.innerHTML = difference === 0 ? `前回期間と同じ <strong>${yen(total)}</strong> です。` : `前回期間より <strong>${yen(Math.abs(difference))}</strong> ${difference > 0 ? '増えています' : '減っています'}。`;
  }

  $('#category-chart').innerHTML = items.length ? items.map((item) => `
    <div class="chart-row">
      <div><span>${escapeHtml(item.category)}</span><strong>${formatExpenseAmount(item.amount)} <small>${item.percentage.toFixed(1)}%</small>${previousExpenses.length ? categoryComparisonHtml(item.amount, previousByCategory.get(item.category) || 0) : ''}</strong></div>
      <div class="chart-track"><i style="width:${item.percentage}%"></i></div>
    </div>`).join('') : '<div class="analysis-empty">まだ支出がありません</div>';
  $('#category-ranking').innerHTML = items.length ? items.slice(0, 3).map((item, index) => `<li><b>${index + 1}位</b><span>${escapeHtml(item.category)}</span><strong>${formatExpenseAmount(item.amount)}</strong></li>`).join('') : '<li class="analysis-empty">ランキングはまだありません</li>';
}

function categoryComparisonHtml(current, previous) {
  const difference = current - previous;
  const className = difference > 0 ? 'up' : difference < 0 ? 'down' : 'same';
  const text = difference === 0 ? '前回比 ±¥0' : `前回比 ${difference > 0 ? '+' : '−'}${yen(Math.abs(difference))}`;
  return `<span class="chart-comparison ${className}">${text}</span>`;
}

function renderFixedCosts() {
  $('#fixed-list').innerHTML = state.fixedCosts.length ? state.fixedCosts.map((item) => `
    <article class="list-item">
      <div class="item-main"><b>${escapeHtml(item.name)}</b><span>毎月の固定費</span></div>
      <strong class="item-amount">${yen(item.amount)}</strong>
      <div class="item-controls"><button type="button" data-edit-fixed="${item.id}">編集</button><button type="button" class="delete" data-delete-fixed="${item.id}">削除</button></div>
    </article>`).join('') : '<div class="list-empty">固定費はまだありません。</div>';
}

function setError(elementId, message = '') {
  const element = $(elementId);
  element.textContent = message;
  element.classList.toggle('visible', Boolean(message));
}

function showToast(message, isError = false, undoExpenseId = null) {
  const toast = $('#toast');
  $('#toast-message').textContent = message;
  const undoButton = $('#toast-undo');
  lastUndoExpenseId = undoExpenseId;
  undoButton.hidden = !undoExpenseId;
  toast.style.borderColor = isError ? 'var(--red)' : '';
  toast.classList.add('visible');
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => { toast.classList.remove('visible'); lastUndoExpenseId = null; undoButton.hidden = true; }, undoExpenseId ? 3000 : 2400);
}

function playSuccessFeedback() {
  const button = $('#expense-submit');
  const panel = $('.expense-panel');
  button.classList.remove('success-pulse');
  panel.classList.remove('scan-success');
  void button.offsetWidth;
  button.classList.add('success-pulse');
  panel.classList.add('scan-success');
  setTimeout(() => { button.classList.remove('success-pulse'); panel.classList.remove('scan-success'); }, 650);
}

function activateTab(name) {
  document.querySelectorAll('[data-tab]').forEach((tab) => { const active = tab.dataset.tab === name; tab.classList.toggle('active', active); tab.setAttribute('aria-selected', String(active)); });
  document.querySelectorAll('.operation-panel').forEach((panel) => {
    const active = panel.id === `tab-${name}`;
    panel.classList.toggle('active', active);
    panel.hidden = !active;
  });
}

function resetExpenseForm() {
  editingExpenseId = null;
  editingFavoriteId = null;
  $('#expense-form').reset();
  $('#expense-date').value = toDateInputValue();
  $('#expense-category').value = state.settings.lastCategory || '食費';
  $('#date-field').hidden = true;
  $('#toggle-date').textContent = '日付を変更';
  $('#expense-form-title').textContent = '支出を追加';
  $('#expense-submit').textContent = '＋ 支出を追加';
  $('#cancel-expense-edit').hidden = true;
  $('#save-favorite-label').hidden = false;
  setError('#expense-error');
}

function editExpense(id) {
  const item = state.expenses.find((expense) => expense.id === id);
  if (!item) return;
  editingExpenseId = id;
  editingFavoriteId = null;
  $('#expense-amount').value = item.amount;
  $('#expense-category').value = item.category;
  $('#expense-memo').value = item.memo;
  $('#expense-date').value = item.date;
  $('#date-field').hidden = false;
  $('#toggle-date').textContent = '日付を隠す';
  $('#expense-form-title').textContent = '支出を編集';
  $('#expense-submit').textContent = '変更を保存';
  $('#cancel-expense-edit').hidden = false;
  $('#save-favorite-label').hidden = false;
  activateTab('expense');
  $('.expense-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
  setTimeout(() => $('#expense-amount').focus(), 350);
}

function resetFixedForm() {
  editingFixedId = null;
  $('#fixed-form').reset();
  $('#fixed-form-title').textContent = '固定費を管理';
  $('#fixed-submit').textContent = '＋ 固定費を追加';
  $('#cancel-fixed-edit').hidden = true;
  setError('#fixed-error');
}

function editFixed(id) {
  const item = state.fixedCosts.find((fixed) => fixed.id === id);
  if (!item) return;
  editingFixedId = id;
  $('#fixed-name').value = item.name;
  $('#fixed-amount').value = item.amount;
  $('#fixed-form-title').textContent = '固定費を編集';
  $('#fixed-submit').textContent = '変更を保存';
  $('#cancel-fixed-edit').hidden = false;
  $('#fixed-form').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function downloadBackup() {
  state.settings.hasBackup = true;
  saveState();
  $('#backup-reminder').hidden = true;
  const payload = { ...state, app: 'Money Pace', appVersion: APP_VERSION, exportedAt: new Date().toISOString() };
  const blobUrl = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = blobUrl;
  link.download = `money-pace-backup-${toDateInputValue()}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
}

document.addEventListener('DOMContentLoaded', () => {
  $('#expense-category').innerHTML = CATEGORIES.map((category) => `<option value="${category}">${category}</option>`).join('');
  $('#history-category').innerHTML = '<option value="all">すべて</option>' + CATEGORIES.map((category) => `<option value="${category}">${category}</option>`).join('');
  $('#payday-setting').innerHTML = [...Array(31)].map((_, index) => `<option value="${index + 1}">毎月${index + 1}日</option>`).join('') + '<option value="end">毎月末日</option>';
  resetExpenseForm();
  render();
  activateTab('expense');
  saveState(); // Persists any data migrated from the previous version.

  document.querySelectorAll('[data-tab]').forEach((button) => button.addEventListener('click', () => activateTab(button.dataset.tab)));

  $('#open-settings').addEventListener('click', () => { $('#settings-view').hidden = false; $('#close-settings').focus(); });
  $('#close-settings').addEventListener('click', () => { $('#settings-view').hidden = true; $('#open-settings').focus(); });
  $('#settings-view').addEventListener('click', (event) => { if (event.target === $('#settings-view')) $('#settings-view').hidden = true; });
  $('#backup-help-button').addEventListener('click', () => { $('#backup-help').hidden = false; $('#close-backup-help').focus(); });
  $('#close-backup-help').addEventListener('click', () => { $('#backup-help').hidden = true; $('#backup-help-button').focus(); });
  $('#backup-help').addEventListener('click', (event) => { if (event.target === $('#backup-help')) $('#backup-help').hidden = true; });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (!$('#backup-help').hidden) { $('#backup-help').hidden = true; $('#backup-help-button').focus(); }
    else if (!$('#expense-detail').hidden) closeExpenseDetail();
    else if (!$('#settings-view').hidden) { $('#settings-view').hidden = true; $('#open-settings').focus(); }
  });

  $('#history-query').addEventListener('input', (event) => { historyFilters.query = event.target.value; renderExpenses(); });
  $('#history-category').addEventListener('change', (event) => { historyFilters.category = event.target.value; renderExpenses(); });
  $('#history-sort').addEventListener('change', (event) => { historyFilters.sort = event.target.value; renderExpenses(); });
  $('#history-period').addEventListener('change', (event) => {
    historyFilters.period = event.target.value;
    const custom = historyFilters.period === 'custom';
    $('#history-custom-dates').hidden = !custom;
    if (custom && !historyFilters.start && !historyFilters.end) {
      const period = getPayPeriod();
      historyFilters.start = period.startKey; historyFilters.end = period.endKey;
      $('#history-start').value = historyFilters.start; $('#history-end').value = historyFilters.end;
    }
    renderExpenses();
  });
  $('#history-start').addEventListener('change', (event) => { historyFilters.start = event.target.value; renderExpenses(); });
  $('#history-end').addEventListener('change', (event) => { historyFilters.end = event.target.value; renderExpenses(); });

  $('#toggle-date').addEventListener('click', () => {
    $('#date-field').hidden = !$('#date-field').hidden;
    $('#toggle-date').textContent = $('#date-field').hidden ? '日付を変更' : '日付を隠す';
  });
  $('#expense-category').addEventListener('change', (event) => { state.settings.lastCategory = event.target.value; saveState(); });
  $('#toast-undo').addEventListener('click', () => {
    if (!lastUndoExpenseId) return;
    state.expenses = state.expenses.filter((item) => item.id !== lastUndoExpenseId);
    lastUndoExpenseId = null;
    saveState(); render(); showToast('追加を取り消しました。');
  });

  $('#payday-setting').addEventListener('change', (event) => {
    state.settings.payday = event.target.value === 'end' ? 'end' : Number(event.target.value);
    saveState(); resetExpenseForm(); render(); showToast('給料日を更新しました。');
  });
  $('#adjust-payday').addEventListener('change', (event) => {
    state.settings.adjustPayday = event.target.checked;
    saveState(); resetExpenseForm(); render(); showToast(event.target.checked ? '土日祝の前倒しを有効にしました。' : '土日祝の前倒しを停止しました。');
  });

  $('#add-income-row').addEventListener('click', () => {
    $('#income-rows').insertAdjacentHTML('beforeend', incomeRowHtml({ id: makeId(), name: '', amount: '' }));
    const inputs = document.querySelectorAll('.income-name');
    inputs[inputs.length - 1]?.focus();
  });

  $('#income-rows').addEventListener('click', (event) => {
    const deleteButton = event.target.closest('[data-delete-income]');
    if (!deleteButton) return;
    deleteButton.closest('.income-row')?.remove();
    const result = readIncomeRows();
    if (!result.invalid) {
      saveIncomeEntries(result.entered);
      saveState(); render(); showToast('収入を削除しました。');
    }
  });

  $('#income-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const result = readIncomeRows();
    if (result.invalid) { setError('#income-error', '収入名と1円以上の金額を入力してください。空欄の行は保存されません。'); return; }
    saveIncomeEntries(result.entered);
    saveState();
    setError('#income-error');
    render();
    showToast('今回の給料期間の収入を保存しました。');
  });

  $('#expense-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const amount = Number($('#expense-amount').value);
    const date = $('#expense-date').value;
    if (!Number.isInteger(amount) || amount < 1) { setError('#expense-error', '金額は1円以上の整数で入力してください。'); $('#expense-amount').focus(); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { setError('#expense-error', '日付を選択してください。'); return; }
    const memo = $('#expense-memo').value.trim();
    state.settings.lastCategory = $('#expense-category').value;
    if (editingFavoriteId) {
      if (!memo) { setError('#expense-error', 'よく使う支出の名称をメモ欄に入力してください。'); return; }
      state.favorites = state.favorites.map((item) => item.id === editingFavoriteId ? { id: item.id, name: memo, amount, category: $('#expense-category').value } : item);
      saveState(); showToast('よく使う支出を更新しました。'); resetExpenseForm(); render(); return;
    }
    if (!editingExpenseId && $('#save-favorite').checked && !memo) {
      setError('#expense-error', 'よく使う支出として保存する場合は、メモ欄に名称を入力してください。');
      $('#expense-memo').focus();
      return;
    }
    const original = state.expenses.find((item) => item.id === editingExpenseId);
    const expense = { id: editingExpenseId || makeId(), amount, category: $('#expense-category').value, memo, date, createdAt: original?.createdAt || Date.now() };
    state.expenses = editingExpenseId ? state.expenses.map((item) => item.id === editingExpenseId ? expense : item) : [...state.expenses, expense];
    if (!editingExpenseId && $('#save-favorite').checked) {
      state.favorites.push({ id: makeId(), name: memo, amount, category: $('#expense-category').value });
    }
    saveState();
    const wasEditing = Boolean(editingExpenseId);
    showToast(wasEditing ? '支出を更新しました。' : '✓ 支出を追加しました。', false, wasEditing ? null : expense.id);
    resetExpenseForm();
    render();
    if (!wasEditing) playSuccessFeedback();
    setTimeout(() => $('#expense-amount').focus(), 0);
  });

  $('#cancel-expense-edit').addEventListener('click', resetExpenseForm);
  $('#favorite-list').addEventListener('click', (event) => {
    const applyButton = event.target.closest('[data-apply-favorite]');
    const editButton = event.target.closest('[data-edit-favorite]');
    const deleteButton = event.target.closest('[data-delete-favorite]');
    if (applyButton) applyFavorite(applyButton.dataset.applyFavorite);
    if (editButton) editFavorite(editButton.dataset.editFavorite);
    if (deleteButton && confirm('この「よく使う支出」を削除しますか？')) {
      state.favorites = state.favorites.filter((item) => item.id !== deleteButton.dataset.deleteFavorite);
      if (editingFavoriteId === deleteButton.dataset.deleteFavorite) resetExpenseForm();
      saveState(); render(); showToast('よく使う支出を削除しました。');
    }
  });
  $('#expense-list').addEventListener('click', (event) => {
    const editButton = event.target.closest('[data-edit-expense]');
    const deleteButton = event.target.closest('[data-delete-expense]');
    if (editButton) { editExpense(editButton.dataset.editExpense); return; }
    if (deleteButton) {
      if (confirm('この支出だけを削除しますか？')) {
        state.expenses = state.expenses.filter((item) => item.id !== deleteButton.dataset.deleteExpense);
        if (editingExpenseId === deleteButton.dataset.deleteExpense) resetExpenseForm();
        saveState(); render(); showToast('支出を削除しました。');
      }
      return;
    }
    const detailTarget = event.target.closest('[data-view-expense]');
    if (detailTarget) openExpenseDetail(detailTarget.dataset.viewExpense);
  });
  $('#close-detail').addEventListener('click', closeExpenseDetail);
  $('#expense-detail').addEventListener('click', (event) => { if (event.target === $('#expense-detail')) closeExpenseDetail(); });
  $('#detail-edit').addEventListener('click', () => {
    const id = activeDetailExpenseId;
    closeExpenseDetail();
    if (id) editExpense(id);
  });
  $('#detail-delete').addEventListener('click', () => {
    const id = activeDetailExpenseId;
    if (!id || !confirm('この支出だけを削除しますか？')) return;
    state.expenses = state.expenses.filter((item) => item.id !== id);
    if (editingExpenseId === id) resetExpenseForm();
    closeExpenseDetail(); saveState(); render(); showToast('支出を削除しました。');
  });

  $('#fixed-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const name = $('#fixed-name').value.trim();
    const amount = Number($('#fixed-amount').value);
    if (!name) { setError('#fixed-error', '固定費の名称を入力してください。'); return; }
    if (!Number.isInteger(amount) || amount < 1) { setError('#fixed-error', '金額は1円以上の整数で入力してください。'); return; }
    const fixed = { id: editingFixedId || makeId(), name, amount };
    state.fixedCosts = editingFixedId ? state.fixedCosts.map((item) => item.id === editingFixedId ? fixed : item) : [...state.fixedCosts, fixed];
    saveState();
    showToast(editingFixedId ? '固定費を更新しました。' : '固定費を追加しました。');
    resetFixedForm();
    render();
  });

  $('#cancel-fixed-edit').addEventListener('click', resetFixedForm);
  $('#fixed-list').addEventListener('click', (event) => {
    const editButton = event.target.closest('[data-edit-fixed]');
    const deleteButton = event.target.closest('[data-delete-fixed]');
    if (editButton) editFixed(editButton.dataset.editFixed);
    if (deleteButton && confirm('この固定費を削除しますか？')) {
      state.fixedCosts = state.fixedCosts.filter((item) => item.id !== deleteButton.dataset.deleteFixed);
      if (editingFixedId === deleteButton.dataset.deleteFixed) resetFixedForm();
      saveState(); render(); showToast('固定費を削除しました。');
    }
  });

  $('#export-json').addEventListener('click', () => { downloadBackup(); showToast('データを保存しました。'); });
  $('#import-json').addEventListener('click', () => $('#json-file').click());
  $('#json-file').addEventListener('change', async (event) => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    try {
      if (file.size > MAX_BACKUP_FILE_SIZE) throw new Error('backup too large');
      const imported = JSON.parse(await file.text());
      const normalized = normalizeState(imported);
      if (!normalized) throw new Error('invalid backup');
      if (!confirm('現在のデータを、選択したバックアップで置き換えますか？')) return;
      state = normalized;
      saveState(); resetExpenseForm(); resetFixedForm(); render(); showToast('データを読み込みました。');
    } catch (_) { alert('データを読み込めませんでした。Money Paceの「データを保存」で作成したファイルを選んでください。'); }
  });

  $('#reset-all').addEventListener('click', () => {
    if (!confirm('すべてのデータを削除します。元に戻せません。本当にリセットしますか？')) return;
    try {
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(PREVIOUS_STORAGE_KEY);
      localStorage.removeItem(LEGACY_RECORDS_KEY);
      localStorage.removeItem(LEGACY_FIXED_KEY);
    } catch (_) { /* The in-memory reset still works if browser storage is blocked. */ }
    state = createEmptyState();
    resetExpenseForm();
    resetFixedForm();
    setError('#income-error');
    render();
    showToast('すべてのデータをリセットしました。');
  });
});
