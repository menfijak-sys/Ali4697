// ==========================================
// DAR HUB - MINI APP LOGIC (v2.0 - LEGENDARY)
// ==========================================
'use strict';

const tg = window.Telegram?.WebApp;
if (tg) {
  try { tg.ready(); } catch {}
  try { tg.expand(); } catch {}
  try { tg.setHeaderColor('#0b0703'); tg.setBackgroundColor('#0b0703'); } catch {}
  try { tg.disableVerticalSwipes?.(); } catch {}
}

// ==========================================
// LEVELS (0 → 25)
// ==========================================
const LEVELS = [
  { level: 0,  rate: 5,   price: 0 },
  { level: 1,  rate: 6,   price: 0.2 },
  { level: 2,  rate: 7,   price: 0.3 },
  { level: 3,  rate: 8,   price: 0.4 },
  { level: 4,  rate: 16,  price: 0.5 },
  { level: 5,  rate: 18,  price: 0.6 },
  { level: 6,  rate: 20,  price: 0.7 },
  { level: 7,  rate: 22,  price: 0.8 },
  { level: 8,  rate: 44,  price: 0.9 },
  { level: 9,  rate: 48,  price: 1.0 },
  { level: 10, rate: 52,  price: 10 },
  { level: 11, rate: 56,  price: 1.2 },
  { level: 12, rate: 112, price: 1.3 },
  { level: 13, rate: 120, price: 1.4 },
  { level: 14, rate: 128, price: 1.5 },
  { level: 15, rate: 136, price: 1.6 },
  { level: 16, rate: 272, price: 1.7 },
  { level: 17, rate: 288, price: 1.8 },
  { level: 18, rate: 304, price: 1.9 },
  { level: 19, rate: 320, price: 2.0 },
  { level: 20, rate: 640, price: 2.1 },
  { level: 21, rate: 672, price: 2.2 },
  { level: 22, rate: 704, price: 2.3 },
  { level: 23, rate: 736, price: 2.4 },
  { level: 24, rate: 1472, price: 2.5 },
  { level: 25, rate: 1504, price: 2.6 },
];

// ==========================================
// CONFIG
// ==========================================
const CONFIG = {
  tokenSymbol: 'DAR',
  tokenPrice: 0.217,
  referralBonus: 25,
  ADS_BATCH: 10,
  ADS_REWARD: 20,
  ADS_COOLDOWN: 6 * 60 * 60 * 1000,
  ADS_MIN_GAP: 18,
  MINING_COOLDOWN: 60 * 60 * 1000,
  DAILY_CHALLENGES: [
    { count: 50,  reward: 25  },
    { count: 75,  reward: 50  },
    { count: 100, reward: 100 },
    { count: 250, reward: 300 },
  ],
  WHEEL_PRIZES: [
    [1, 'DAR'], [1, 'USDT'], [10, 'DAR'], [5, 'USDT'],
    [50, 'DAR'], [25, 'USDT'], [100, 'DAR'], [50, 'USDT'],
    [500, 'DAR'], [100, 'USDT'], [1000, 'DAR'], [500, 'USDT']
  ],
  WHEEL_MULTS: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  TICKET_PACKAGES: [
    { tickets: 10, price: 5   },
    { tickets: 20, price: 7.5 },
    { tickets: 40, price: 15  },
  ],
  MIN_WITHDRAW: 250,
};

// ==========================================
// STATE
// ==========================================
let currentUser = null;
let userId = null;
let serverOffset = 0;
let miningBalance = 0;
let activeLevel = 0;
let adWatchedLocal = 0;
let lastAdTime = 0;
let isSpinning = false;
let lastSaveTime = 0;
let bigAngle = 0, smallAngle = 0;
let tonConnected = false;
let tonWalletAddress = null;

const now = () => Date.now() + serverOffset;
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ==========================================
// UTILS
// ==========================================
function showToast(msg, dur = 3000) {
  let t = $('toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; document.body.appendChild(t); }
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(t._t);
  t._t = setTimeout(() => t.classList.remove('show'), dur);
}

function formatAmount(amt) { return `${parseFloat(amt).toFixed(4)} ${CONFIG.tokenSymbol}`; }
function formatUSD(amt) { return `~$${(parseFloat(amt) * CONFIG.tokenPrice).toFixed(2)}`; }
function formatTimeLeft(ms) {
  if (ms <= 0) return '00:00:00';
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return [h, m, sec].map(x => String(x).padStart(2, '0')).join(':');
}
function vibrate(type = 'light') {
  if (!tg?.HapticFeedback) return;
  try {
    if (type === 'light') tg.HapticFeedback.impactOccurred('light');
    else if (type === 'medium') tg.HapticFeedback.impactOccurred('medium');
    else if (type === 'success') tg.HapticFeedback.notificationOccurred('success');
    else if (type === 'error') tg.HapticFeedback.notificationOccurred('error');
  } catch {}
}
async function copyToClipboard(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
  } catch {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch { return false; }
}

// ==========================================
// ADS
// ==========================================
async function showAd() {
  if (typeof show_12562579 !== 'function') return true;
  try { await show_12562579(); return true; }
  catch (e) { console.error('Ad error:', e); return false; }
}

// ==========================================
// TON CONNECT (v2 — improved)
// ==========================================
function isWalletReady() {
  return !!(window.tonConnectUI && window.tonConnectUI.connected && window.tonConnectUI.wallet);
}

function classifyTonError(e) {
  const code = e?.code ?? e?.errorCode ?? null;
  const msg = String(e?.message || '');
  if (code === 300 || /reject/i.test(msg) || /cancel/i.test(msg))
    return { type: 'rejected', msg: 'Payment cancelled' };
  if (code === 100 || /unknown app/i.test(msg) || /session/i.test(msg))
    return { type: 'session', msg: 'Wallet session lost. Please reconnect your wallet and try again.' };
  return { type: 'generic', msg: msg || 'Transaction failed' };
}

function initTonConnect() {
  if (typeof window.TON_CONNECT_UI === 'undefined') {
    console.warn('TON_CONNECT_UI not loaded');
    return;
  }
  try {
    window.tonConnectUI = new window.TON_CONNECT_UI.TonConnectUI({
      manifestUrl: location.origin + '/tonconnect-manifest.json',
      language: 'en'
    });

    window.tonConnectUI.onStatusChange(async (wallet) => {
      if (!wallet) {
        tonConnected = false;
        tonWalletAddress = null;
        updateTonBtn();
        return;
      }
      let friendly = wallet.account.address;
      try {
        friendly = window.TON_CONNECT_UI.toUserFriendlyAddress(wallet.account.address, false);
      } catch {}
      tonConnected = true;
      tonWalletAddress = friendly;
      updateTonBtn();
      await apiRequest('/ton/connect', { method: 'POST', body: { wallet: friendly } });
    });
  } catch (e) {
    console.error('TonConnectUI init error:', e);
  }
}

function updateTonBtn() {
  const btn = $('tonBtn');
  if (!btn) return;
  if (tonConnected) {
    btn.textContent = 'Disconnect';
    btn.classList.add('connected');
  } else {
    btn.textContent = 'Connect TON';
    btn.classList.remove('connected');
  }
}

async function onTonBtnClick() {
  if (!window.tonConnectUI) return showToast('TON Connect not available');
  try {
    if (tonConnected) {
      await window.tonConnectUI.disconnect();
      vibrate('light');
    } else {
      await window.tonConnectUI.connectWallet();
      vibrate('medium');
    }
  } catch (e) {
    console.error('TON toggle failed:', e);
    showToast('Wallet action failed');
  }
  updateTonBtn();
}

async function sendTonTransaction(address, amountTon) {
  if (!isWalletReady()) throw new Error('Wallet not connected');
  const tx = {
    validUntil: Math.floor(Date.now() / 1000) + 360,
    messages: [{
      address,
      amount: String(Math.floor(amountTon * 1e9))
    }]
  };
  const result = await window.tonConnectUI.sendTransaction(tx);
  if (!result?.boc) throw new Error('No signature');
  return result.boc;
}

// ==========================================
// API
// ==========================================
async function apiRequest(path, { method = 'GET', body } = {}) {
  try {
    let url = '/api' + path;
    if (!tg?.initData && userId) url += (url.includes('?') ? '&' : '?') + 'userId=' + userId;
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: 'tma ' + (tg?.initData || '') },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) return { success: false, error: data.error || 'Request failed' };
    return { success: true, ...data };
  } catch (e) { console.error('API Error:', e); return { success: false, error: 'Network error' }; }
}

// ==========================================
// v3: accurate user merge (no stale fields)
// ==========================================
function mergeUser(resUser) {
  if (!resUser) return;
  const prev = currentUser || {};
  currentUser = { ...prev, ...resUser };
  // Force-update critical numeric fields (never keep stale values)
  if (typeof resUser.balance === 'number') currentUser.balance = resUser.balance;
  if (typeof resUser.usdtBalance === 'number') currentUser.usdtBalance = resUser.usdtBalance;
  if (typeof resUser.tickets === 'number') currentUser.tickets = resUser.tickets;
  if (typeof resUser.totalEarned === 'number') currentUser.totalEarned = resUser.totalEarned;
  if (typeof resUser.totalWithdrawn === 'number') currentUser.totalWithdrawn = resUser.totalWithdrawn;
  if (typeof resUser.lastMiningClaim === 'number') currentUser.lastMiningClaim = resUser.lastMiningClaim;
  if (typeof resUser.level === 'number') currentUser.level = resUser.level;
  if (typeof resUser.inviteCount === 'number') currentUser.inviteCount = resUser.inviteCount;
  if (typeof resUser.dailyReferrals === 'number') currentUser.dailyReferrals = resUser.dailyReferrals;
  if (typeof resUser.referralEarnings === 'number') currentUser.referralEarnings = resUser.referralEarnings;
  miningBalance = currentUser.balance || 0;
  activeLevel = currentUser.level || 0;
}

// ==========================================
// BOOT (v2 — merge user, don't replace)
// ==========================================
async function boot() {
  const res = await apiRequest('/init', { method: 'POST' });
  if (!res.success) showToast(res.error || 'Connection failed');
  serverOffset = (res.serverTime || Date.now()) - Date.now();

  const baseUser = { balance: 0, level: 0, firstName: 'User', tickets: 0, lastMiningClaim: 0 };
  currentUser = currentUser
    ? Object.assign({}, currentUser, res.user || {})
    : Object.assign({}, baseUser, res.user || {});

  userId = currentUser.userId || userId;
  miningBalance = currentUser.balance || 0;
  activeLevel = currentUser.level || 0;

  if (Array.isArray(res.tasks)) tasks = res.tasks;

  renderAll();
  const appEl = document.getElementById('app');
  if (appEl) appEl.classList.remove('hidden');
  startFrame();
}

// ==========================================
// SPLASH
// ==========================================
let splashP = 0;
let splashReady = false;

function initSplash() {
  const loader = $('loader'), fill = $('fill'), msg = $('msg'), canvas = $('fx');
  if (canvas) {
    const c = canvas.getContext('2d'), R = Math.random;
    let W, H;
    function size() {
      const d = Math.min(devicePixelRatio, 2);
      W = innerWidth; H = innerHeight;
      canvas.width = W * d; canvas.height = H * d;
      c.setTransform(d, 0, 0, d, 0, 0);
    }
    size(); addEventListener('resize', size);
    const dots = Array.from({ length: 60 }, () => ({ x: R() * W, y: R() * H, r: R() * 2 + 0.6, v: R() * 0.6 + 0.2, t: R() * 6 }));
    const wind = Array.from({ length: 7 }, () => ({ x: R() * W, y: R() * H, l: R() * 90 + 60, v: R() * 3 + 2 }));
    (function draw(t) {
      if (getComputedStyle(loader).visibility === 'hidden') return;
      c.clearRect(0, 0, W, H); c.globalCompositeOperation = 'lighter'; c.lineWidth = 1.2;
      wind.forEach(w => {
        w.x -= w.v; if (w.x < -w.l) { w.x = W + w.l; w.y = R() * H; }
        const g = c.createLinearGradient(w.x, 0, w.x + w.l, 0);
        g.addColorStop(0, '#ffd24a55'); g.addColorStop(1, '#ff7a0000');
        c.strokeStyle = g; c.beginPath(); c.moveTo(w.x, w.y);
        c.quadraticCurveTo(w.x + w.l / 2, w.y - 8, w.x + w.l, w.y); c.stroke();
      });
      dots.forEach(p => {
        p.y -= p.v; if (p.y < -5) { p.y = H + 5; p.x = R() * W; }
        const x = p.x + Math.sin((t || 0) / 900 + p.t) * 10;
        const a = 0.5 + 0.5 * Math.sin((t || 0) / 300 + p.t);
        c.fillStyle = `rgba(255,190,60,${a * 0.18})`; c.beginPath(); c.arc(x, p.y, p.r * 4, 0, 7); c.fill();
        c.fillStyle = `rgba(255,236,170,${a})`; c.beginPath(); c.arc(x, p.y, p.r, 0, 7); c.fill();
      });
      requestAnimationFrame(draw);
    })();
  }
  const timer = setInterval(() => {
    splashP = Math.min(splashP + (splashReady ? 6 : 2), splashReady ? 100 : 90);
    if (fill) fill.style.width = splashP + '%';
    if (msg) msg.textContent = (splashP < 45 ? 'Starting turbines... ' : splashP < 90 ? 'Loading your balance... ' : 'Almost there... ') + splashP + '%';
    if (splashP === 100) { clearInterval(timer); setTimeout(() => loader.classList.add('done'), 300); }
  }, 60);
}

// ==========================================
// MINING
// ==========================================
const rotors = [];
let rotorSpeed = 18;

function initRotors() {
  const far = $('far'), near = $('near');
  if (!far || !near) return;
  const list = [[far, 42, 142, 0.38, 1.18, 0.6],[far, 135, 150, 0.32, 1.26, 0.55],[far, 322, 134, 0.42, 1.12, 0.65],[near, 88, 112, 0.82, 1.06, 1],[near, 254, 102, 1, 1, 1]];
  list.forEach(([layer, x, y, s, k, o], i) => {
    const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    g.setAttribute('transform', `translate(${x} ${y}) scale(${s})`);
    g.setAttribute('opacity', o);
    g.innerHTML = `<path d="M-2 3 L-5 150 H5 L2 3Z" fill="url(#pole)"/><path d="M-5 -5 H9 Q14 -4 14 1 Q13 6 8 6 H-5Z" fill="url(#pole)"/><g><use href="#b"/><use href="#b" transform="rotate(120)"/><use href="#b" transform="rotate(240)"/></g><circle r="5.5" fill="#ffd666"/><circle cx="-1" cy="-1" r="2.5" fill="#fff"/><circle class="lamp" cx="9" cy="-7" r="2" fill="#ff5d52"/>`;
    layer.appendChild(g);
    rotors.push({ el: g.querySelector('g'), lamp: g.querySelector('.lamp'), a: i * 47, k, turn: 0, front: layer === near });
  });
}

function dropCoin(rotor) {
  const bal = $('bal'); if (!bal) return;
  const from = new DOMPoint(0, -96).matrixTransform(rotor.getScreenCTM());
  const box = bal.getBoundingClientRect();
  const dx = box.left + box.width / 2 - from.x, dy = box.top + box.height / 2 - from.y;
  const coin = document.createElement('i');
  coin.className = 'coin';
  coin.style.left = (from.x - 10) + 'px'; coin.style.top = (from.y - 10) + 'px';
  document.body.appendChild(coin);
  coin.animate([{ transform: 'translate(0,0) scale(.3) rotateY(0)', opacity: 0 },{ transform: `translate(${dx * .15}px, -18px) scale(1.15) rotateY(360deg)`, opacity: 1, offset: .2 },{ transform: `translate(${dx}px, ${dy}px) scale(.6) rotateY(1080deg)`, opacity: .9 }], { duration: 1200, easing: 'cubic-bezier(.45,0,.8,.6)' }).onfinish = () => { coin.remove(); bal.animate([{ transform: 'scale(1.12)', color: '#fff0b8' }, { transform: 'scale(1)' }], 250); };
}

function getMiningData() {
  if (!currentUser) return { canClaim: false, remainingMs: 0, progress: 0, reward: 0, liveAccrued: 0 };
  const lvl = LEVELS[activeLevel] || LEVELS[0];
  const lastClaim = Number(currentUser.lastMiningClaim || 0);
  const cooldown = CONFIG.MINING_COOLDOWN;
  const elapsed = Math.max(0, now() - lastClaim);
  const capped = Math.min(elapsed, cooldown);
  const progress = cooldown > 0 ? capped / cooldown : 1;
  const ready = elapsed >= cooldown;
  const fullReward = lvl.rate;
  return {
    canClaim: ready,
    remainingMs: Math.max(0, cooldown - capped),
    progress,
    reward: fullReward,
    liveAccrued: fullReward * progress
  };
}

function renderMiningStatus() {
  const lvl = LEVELS[activeLevel] || LEVELS[0];
  const set = (id, v) => { const e = $(id); if (e) e.textContent = v; };

  const state = $('state');
  if (state) state.textContent = 'Turbines Active';

  const rate = $('rate');
  if (rate) rate.textContent = `+${lvl.rate.toFixed(2)} /hr`;

  const belt = $('fireBelt');
  if (belt) {
    const md = getMiningData();
    const hasBalance = (currentUser?.balance || 0) > 0;
    if (md.canClaim && hasBalance) {
      belt.textContent = `🔥 Ready to Claim! (${lvl.rate} DAR)`;
      belt.className = 'fire-belt ready';
      belt.onclick = claimMining;
    } else {
      belt.textContent = `Next claim in ${formatTimeLeft(md.remainingMs)}`;
      belt.className = 'fire-belt idle';
      belt.onclick = null;
    }
  }

  const barWrap = $('miningProgressBar');
  if (barWrap) {
    const md = getMiningData();
    const inner = barWrap.querySelector('i');
    if (inner) inner.style.width = `${(md.progress * 100).toFixed(1)}%`;
    barWrap.classList.toggle('ready', md.canClaim);
  }

  set('currentPlan', lvl.level);
  set('currentRate', `${lvl.rate} ${CONFIG.tokenSymbol}/hr`);
  set('totalMined', `${(currentUser?.balance || 0).toFixed(2)} ${CONFIG.tokenSymbol}`);
  set('levelNum', lvl.level);
  set('levelRate', `${lvl.rate} DAR/hr`);
  const next = LEVELS[lvl.level + 1];
  set('nextPrice', next ? `${next.price} TON` : 'MAX');
}

let lastFrame = performance.now();
function startFrame() { requestAnimationFrame(frame); }
function frame(t) {
  const dt = Math.min((t - lastFrame) / 1000, 0.1);
  lastFrame = t;
  const lvl = LEVELS[activeLevel] || LEVELS[0];
  const targetSpeed = 20 + lvl.level * 6;
  rotorSpeed += (targetSpeed - rotorSpeed) * Math.min(dt * 0.7, 1);
  const blink = t % 2000 < 250 ? 1 : 0.2;
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  rotors.forEach(r => {
    if (!calm) {
      r.a = (r.a + rotorSpeed * r.k * dt) % 360;
      r.el.setAttribute('transform', `rotate(${r.a})`);
      if (r.front && (r.turn += rotorSpeed * r.k * dt) >= 360) { r.turn -= 360; dropCoin(r.el); }
    }
    if (r.lamp) r.lamp.setAttribute('opacity', blink);
  });
  const bal = $('bal'); if (bal) bal.textContent = (currentUser?.balance || 0).toFixed(4);
  renderMiningStatus();
  requestAnimationFrame(frame);
}

async function claimMining() {
  if (!currentUser) return;
  const md = getMiningData();
  if (!md.canClaim) return showToast('Not ready yet');
  if ((currentUser?.balance || 0) <= 0) return showToast('Nothing to claim');
  const adOk = await showAd();
  if (!adOk) return showToast('Ad not available');
  const res = await apiRequest('/mining/claim', { method: 'POST' });
  if (!res.success) return showToast(res.error || 'Claim failed');
  mergeUser(res.user);
  renderAll();
  showToast(`+${res.reward || 0} ${CONFIG.tokenSymbol}`);
}

// ==========================================
// ADS
// ==========================================
function loadAdsState() {
  try {
    adWatchedLocal = parseInt(localStorage.getItem('adWatchedLocal') || '0', 10) || 0;
    adWatchedLocal = Math.min(adWatchedLocal, CONFIG.ADS_BATCH);
    lastAdTime = parseInt(localStorage.getItem('lastAdTime') || '0', 10) || 0;
  } catch { adWatchedLocal = 0; lastAdTime = 0; }
}
function saveAdsState() {
  try { localStorage.setItem('adWatchedLocal', String(adWatchedLocal)); localStorage.setItem('lastAdTime', String(lastAdTime)); } catch {}
}
function resetAdsState() { adWatchedLocal = 0; try { localStorage.removeItem('adWatchedLocal'); } catch {} }

function renderAds() {
  if (!currentUser) return;
  const perAd = CONFIG.ADS_REWARD / CONFIG.ADS_BATCH;
  const watched = Math.min(adWatchedLocal, CONFIG.ADS_BATCH);
  const seg = $('adsSegments');
  if (seg) {
    if (seg.children.length !== CONFIG.ADS_BATCH) seg.innerHTML = '<div class="ads-segment"></div>'.repeat(CONFIG.ADS_BATCH);
    [...seg.children].forEach((c, i) => c.classList.toggle('active', i < watched));
  }
  const counter = $('adsCounter'), acc = $('adsAccumulated');
  if (counter) counter.textContent = `${watched}/${CONFIG.ADS_BATCH}`;
  if (acc) acc.textContent = `${Math.floor(watched * perAd)} ${CONFIG.tokenSymbol}`;
  const cd = Math.max(0, (currentUser.adsCooldownUntil || 0) - now());
  const watchBtn = $('watchAdBtn'), claimBtn = $('claimAdsBtn'), cdEl = $('adsCooldown');
  const complete = watched >= CONFIG.ADS_BATCH;
  if (watchBtn) watchBtn.classList.toggle('hidden', complete || cd > 0);
  if (claimBtn) claimBtn.classList.toggle('hidden', !(complete && cd <= 0));
  if (cdEl) { cdEl.classList.toggle('hidden', cd <= 0); const timer = $('adsTimer'); if (timer) timer.textContent = formatTimeLeft(cd); }
}

async function watchAd() {
  if (adWatchedLocal >= CONFIG.ADS_BATCH) return showToast('Claim your reward first');
  if (lastAdTime && now() - lastAdTime < 30000) return showToast(`Wait ${Math.ceil((30000 - (now() - lastAdTime)) / 1000)}s`);
  const adOk = await showAd();
  if (!adOk) return showToast('Ad not available');
  lastAdTime = now();
  adWatchedLocal = Math.min(adWatchedLocal + 1, CONFIG.ADS_BATCH);
  saveAdsState();
  vibrate('success');
  renderAds();
  showToast(`+${CONFIG.ADS_REWARD / CONFIG.ADS_BATCH} ${CONFIG.tokenSymbol}`);
}

async function claimAdsReward() {
  if (adWatchedLocal < CONFIG.ADS_BATCH) return showToast('Watch all ads first');
  const res = await apiRequest('/ads/claim', { method: 'POST', body: { watchedCount: adWatchedLocal } });
  if (!res.success) return showToast(res.error || 'Claim failed');
  mergeUser(res.user);
  resetAdsState();
  vibrate('success');
  showToast(`+${res.reward} ${CONFIG.tokenSymbol}`);
  renderAll();
}

// ==========================================
// TASKS
// ==========================================
let tasks = [];
function renderTasks() {
  const list = $('taskList');
  if (!list) return;
  if (!tasks.length) { list.innerHTML = '<div class="card-sub">No tasks available</div>'; return; }
  const done = new Set(currentUser?.completedTasks || []);
  list.innerHTML = tasks.map(t => {
    const d = done.has(t.id);
    return `<div class="task-item ${d ? 'done' : ''}" data-task-id="${t.id}">
      <div class="task-icon">${t.icon || '📋'}</div>
      <div class="task-info">
        <div class="task-name">${t.name}</div>
        <div class="task-reward">+${t.reward} ${CONFIG.tokenSymbol}</div>
      </div>
      <button class="task-btn ${d ? 'completed' : ''}" ${d ? 'disabled' : ''} data-act="${d ? 'done' : 'start'}">
        ${d ? '✓ DONE' : 'START'}
      </button>
    </div>`;
  }).join('');
}

async function taskAction(taskId, action) {
  const task = tasks.find(t => t.id === taskId);
  if (!task) return;
  if (action === 'start') {
    if (task.url) {
      if (/^https:\/\/t\.me\//.test(task.url)) tg?.openTelegramLink?.(task.url);
      else tg?.openLink?.(task.url);
    }
    const item = document.querySelector(`[data-task-id="${taskId}"]`);
    const btn = item?.querySelector('.task-btn');
    if (btn) { btn.textContent = 'VERIFY'; btn.dataset.act = 'verify'; }
    return;
  }
  if (action === 'verify') {
    const res = await apiRequest('/tasks/verify', { method: 'POST', body: { taskId } });
    if (!res.success) return showToast(res.error || 'Verification failed');
    mergeUser(res.user);
    vibrate('success');
    showToast(`+${res.reward} ${CONFIG.tokenSymbol}`);
    renderAll();
  }
}

// ==========================================
// LUCKY WHEEL
// ==========================================
function buildWheel(el, items, r, colors, draw) {
  const step = 360 / items.length;
  const h = step * Math.PI / 360;
  const x = (r * Math.sin(h)).toFixed(2);
  const y = (-r * Math.cos(h)).toFixed(2);
  el.innerHTML = items.map((it, i) => `<g transform="rotate(${i * step})">
    <path d="M0 0 L${-x} ${y} A${r} ${r} 0 0 1 ${x} ${y}Z" fill="${colors[i % colors.length]}" stroke="#ffd24a" stroke-width="1"/>${draw(it)}</g>`).join('');
}

const mod360 = a => ((a % 360) + 360) % 360;

function initWheel() {
  const big = document.getElementById('bigWheel');
  const small = document.getElementById('smallWheel');
  const bulbs = document.getElementById('bulbs');
  if (!big || !small || !bulbs) return;

  buildWheel(big, CONFIG.WHEEL_PRIZES, 164, ['#e65100', '#3a1203', '#ff8a00', '#5a1d02'],
    ([v, cur]) => `<text y="-137" font-size="17" fill="#fff4dc">${v}</text><text y="-118" font-size="10" fill="${cur === 'USDT' ? '#7dffc4' : '#ffe27a'}">${cur}</text>`);

  buildWheel(small, CONFIG.WHEEL_MULTS, 84, ['#ffc21a', '#a63c00'],
    m => `<text y="-60" font-size="15" fill="#fff" stroke="#3a1203" stroke-width="3" paint-order="stroke">×${m}</text>`);

  bulbs.innerHTML = Array.from({ length: 24 }, (_, i) => {
    const a = i * Math.PI / 12;
    return `<circle class="bulb" cx="${170 * Math.cos(a)}" cy="${170 * Math.sin(a)}" r="3.5" fill="#fff6d0"/>`;
  }).join('');
}

function pickSpin() {
  const roll = Math.random();
  const rand = list => list[Math.floor(Math.random() * list.length)];
  const prizes = roll < 0.90 ? [0, 2, 4, 6, 8, 10]
               : roll < 0.95 ? [1, 3, 5]
               :               [7, 9, 11];
  const mults = roll < 0.95 ? [0, 1, 2] : [3, 4, 5, 6, 7, 8, 9];
  return [rand(prizes), rand(mults)];
}

async function spinWheel() {
  if (isSpinning) return;
  const tickets = currentUser?.tickets || 0;
  if (tickets <= 0) return showToast('No tickets. Invite friends or buy tickets');
  isSpinning = true;
  const btn = document.getElementById('spinWheelBtn');
  const result = document.getElementById('wheelResult');
  const big = document.getElementById('bigWheel');
  const small = document.getElementById('smallWheel');
  if (btn) btn.disabled = true;
  if (result) result.textContent = 'Good luck…';

  const [p, m] = pickSpin();
  bigAngle += 2160 + mod360(-p * 30 - bigAngle);
  smallAngle -= 1800 + mod360(smallAngle + m * 36);
  if (big) big.style.transform = `rotate(${bigAngle}deg)`;
  if (small) small.style.transform = `rotate(${smallAngle}deg)`;

  await sleep(5600);

  const [v, cur] = CONFIG.WHEEL_PRIZES[p];
  const mult = CONFIG.WHEEL_MULTS[m];
  const total = v * mult;

  const apiBody = cur === 'DAR'
    ? { reward: total, type: 'DAR' }
    : { reward: total, type: 'USDT' };

  const res = await apiRequest('/wheel/spin', { method: 'POST', body: apiBody });
  if (res.success) {
    mergeUser(res.user);
    if (result) result.textContent = `🎉 ${v} × ${mult} = ${total.toLocaleString('en')} ${cur}`;
    vibrate('success');
    confettiFx();
    renderAll();
  } else {
    if (result) result.textContent = res.error || 'Spin failed';
    showToast(res.error || 'Spin failed');
  }
  isSpinning = false;
  if (btn) btn.disabled = false;
}

function confettiFx() {
  const canvas = document.getElementById('confettiFx');
  if (!canvas) return;
  const c = canvas.getContext('2d');
  const W = canvas.width = innerWidth;
  const H = canvas.height = innerHeight;
  const bits = Array.from({ length: 160 }, () => ({
    x: W / 2, y: H * .4, vx: (Math.random() - .5) * 14, vy: -Math.random() * 13 - 2,
    col: ['#ffd24a', '#ff8a00', '#fff6d0', '#e65100'][Math.random() * 4 | 0], a: Math.random() * 6
  }));
  let n = 0;
  (function draw() {
    c.clearRect(0, 0, W, H);
    if (++n > 150) return;
    bits.forEach(b => {
      b.x += b.vx; b.y += b.vy; b.vy += .3; b.vx *= .98; b.a += .2;
      c.save(); c.translate(b.x, b.y); c.rotate(b.a); c.fillStyle = b.col;
      c.fillRect(-4, -2, 8, 4 + 3 * Math.sin(b.a)); c.restore();
    });
    requestAnimationFrame(draw);
  })();
}

// ==========================================
// TICKETS (v3 — send requestId + real error)
// ==========================================
function renderTickets() {
  const el = $('ticketsCount');
  if (el) el.textContent = currentUser?.tickets || 0;
}

async function buyTickets(pkg) {
  if (!isWalletReady()) return showToast('Connect TON wallet first');
  const res = await apiRequest('/tickets/intent', { method: 'POST', body: { tickets: pkg.tickets } });
  if (!res.success) return showToast(res.error || 'Intent failed');
  try {
    const boc = await sendTonTransaction(res.address, res.amountTon);
    const confirm = await apiRequest('/tickets/confirm', { method: 'POST', body: { requestId: res.requestId, boc } });
    if (!confirm.success) {
      console.error('Tickets confirm failed:', confirm.error);
      return showToast(confirm.error || 'Confirm failed', 5000);
    }
    mergeUser(confirm.user);
    showToast(`+${pkg.tickets} tickets!`);
    vibrate('success');
    renderAll();
  } catch (e) {
    const c = classifyTonError(e);
    showToast(c.msg);
  }
}

// ==========================================
// WALLET (v2 — USDT open, no lock)
// ==========================================
function renderWallet() {
  const set = (id, v) => { const e = $(id); if (e) e.textContent = v; };
  set('walletDar', `${(currentUser?.balance || 0).toFixed(2)}`);
  set('walletUsdt', `${(currentUser?.usdtBalance || 0).toFixed(2)}`);

  const usdtLock = $('usdtLock');
  if (usdtLock) usdtLock.style.display = 'none';

  const swapLock = $('swapLock');
  if (swapLock) swapLock.style.display = 'none';

  const withdrawLock = $('withdrawLock');
  if (withdrawLock) withdrawLock.classList.add('hidden');
}

async function submitWithdraw() {
  const amount = parseFloat($('withdrawAmount')?.value || '0');
  const address = ($('withdrawAddress')?.value || '').trim();
  const currency = ($('withdrawCurrency')?.value || 'DAR').toUpperCase();
  if (!amount || amount <= 0) return showToast('Enter amount');
  if (!/^0x[a-fA-F0-9]{40}$/.test(address)) return showToast('Invalid address');
  if (currency === 'USDT' && (currentUser?.level || 0) < 10) return showToast('Reach Level 10 to withdraw USDT');
  const adOk = await showAd();
  if (!adOk) return showToast('Ad not available');
  const btn = $('withdrawBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Processing...'; }
  const res = await apiRequest('/withdraw/intent', { method: 'POST', body: { amount, address, currency } });
  if (res.success) {
    showToast('Withdrawal submitted!');
    vibrate('success');
    mergeUser(res.user);
    renderAll();
  } else {
    showToast(res.error || 'Withdrawal failed');
  }
  if (btn) { btn.disabled = false; btn.textContent = 'WITHDRAW'; }
}

async function loadWithdrawHistory() {
  const res = await apiRequest('/withdrawals');
  const list = $('withdrawHistory');
  if (!list) return;
  if (!res.success || !res.items?.length) { list.innerHTML = '<div class="card-sub">No withdrawals yet</div>'; return; }
  list.innerHTML = res.items.slice(0, 10).map(w => `
    <div class="history-item">
      <div>
        <div class="history-amount">${w.amount.toFixed(2)} ${CONFIG.tokenSymbol}</div>
        <small style="font-size:11px;color:#888">${new Date(w.createdAt).toLocaleDateString()}</small>
      </div>
      <span class="history-status ${w.status}">${w.status.toUpperCase()}</span>
    </div>
  `).join('');
}

// ==========================================
// DEX SWAP
// ==========================================
function updateSwapPreview() {
  const amt = parseFloat($('swapAmount')?.value || '0');
  const preview = $('swapPreview');
  if (preview) preview.textContent = `${(amt * CONFIG.tokenPrice).toFixed(2)} USDT`;
}

async function swap() {
  const amount = parseFloat($('swapAmount')?.value || '0');
  if (!amount || amount <= 0) return showToast('Enter amount');
  const lvl = currentUser?.level || 0;
  if (lvl < 10) return showToast('Reach Level 10 to unlock swap');
  const res = await apiRequest('/swap', { method: 'POST', body: { amount, from: 'DAR', to: 'USDT' } });
  if (!res.success) return showToast(res.error || 'Swap failed');
  mergeUser(res.user);
  showToast(`Swapped ${amount} DAR → USDT`);
  renderAll();
}

// ==========================================
// REFERRAL (v3 — Active = inviteCount + Earnings + Claim button)
// ==========================================
function renderReferral() {
  const set = (id, v) => { const e = $(id); if (e) e.textContent = v; };
  // v3: Active = inviteCount, Earnings = referralEarnings (or inviteCount × 25 fallback)
  set('activeReferrals', currentUser?.inviteCount || 0);
  set('inactiveReferrals', currentUser?.inactiveReferrals || 0);
  const refEarnings = (typeof currentUser?.referralEarnings === 'number')
    ? currentUser.referralEarnings
    : ((currentUser?.inviteCount || 0) * CONFIG.referralBonus);
  set('referralEarnings', Math.floor(refEarnings).toLocaleString());
  const linkInput = $('referralLinkInput');
  if (linkInput && userId) linkInput.value = `https://t.me/DarNetworkAirdropbot?start=${userId}`;

  const list = $('challengeList');
  if (list) {
    const dailyCount = currentUser?.dailyReferrals || 0;
    const claimed = new Set(currentUser?.claimedChallenges || []);
    list.innerHTML = CONFIG.DAILY_CHALLENGES.map(ch => {
      const done = dailyCount >= ch.count;
      const isClaimed = claimed.has(ch.count);
      const progress = Math.min(dailyCount, ch.count);
      const pct = Math.min(100, (progress / ch.count) * 100);
      let btn;
      if (isClaimed) {
        btn = '<div class="challenge-reward claimed">✅ CLAIMED</div>';
      } else if (done) {
        btn = `<button class="claim-challenge-btn" data-challenge="${ch.count}">CLAIM ${ch.reward} USDT</button>`;
      } else {
        btn = `<div class="challenge-reward">${ch.reward} USDT</div>`;
      }
      return `<div class="challenge-item ${isClaimed ? 'done' : done ? 'ready' : ''}">
        <div class="challenge-progress">
          <div class="challenge-progress-text">
            <span>Invite <b>${ch.count}</b> friends</span>
            <span><b>${progress}/${ch.count}</b></span>
          </div>
          <div class="challenge-bar"><i style="width:${pct}%"></i></div>
        </div>
        ${btn}
      </div>`;
    }).join('');
  }
}

async function claimChallenge(count) {
  if (!count) return;
  const res = await apiRequest('/referrals/challenge-claim', { method: 'POST', body: { count } });
  if (!res.success) return showToast(res.error || 'Claim failed');
  mergeUser(res.user);
  vibrate('success');
  showToast(`+${res.reward} USDT`);
  confettiFx();
  renderAll();
}

async function copyReferral() {
  const linkInput = $('referralLinkInput');
  if (!linkInput?.value) return;
  const ok = await copyToClipboard(linkInput.value);
  vibrate(ok ? 'success' : 'error');
  showToast(ok ? 'Link copied!' : 'Copy failed');
}

async function loadReferralList() {
  const res = await apiRequest('/referrals');
  const list = $('referralList');
  if (!list) return;
  if (!res.success || !res.items?.length) { list.innerHTML = '<div class="card-sub">No referrals yet</div>'; return; }
  list.innerHTML = res.items.slice(0, 20).map(r => `
    <div class="referral-item">
      <img src="https://ui-avatars.com/api/?name=${encodeURIComponent(r.username || 'U')}&background=ff8a00&color=fff" alt="">
      <span class="referral-item-name">@${r.username || 'user'}</span>
      <span class="referral-status ${r.active ? 'active' : 'inactive'}">${r.active ? 'ACTIVE' : 'INACTIVE'}</span>
    </div>
  `).join('');
}

// ==========================================
// LEVELS (UPDATED — show ALL 0 → 25)
// ==========================================
function renderLevelsScroll() {
  const container = $('levelsScroll');
  if (!container) return;
  container.innerHTML = LEVELS.map((p, i) => `
    <div class="level-chip ${i === activeLevel ? 'current' : ''}" data-level="${p.level}">
      <div class="lv-name">Level ${p.level}</div>
      <div class="lv-rate">${p.rate} DAR/hr</div>
      <div class="lv-price">${p.price > 0 ? p.price + ' TON' : 'FREE'}</div>
    </div>
  `).join('');
  container.querySelectorAll('[data-level]').forEach(el => {
    el.onclick = () => {
      const lvl = LEVELS.find(l => l.level === parseInt(el.dataset.level, 10));
      if (lvl && lvl.price > 0 && lvl.level !== activeLevel) upgradePlan(lvl);
    };
  });
  const current = container.querySelector('.level-chip.current');
  if (current) current.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
}

function renderMiningPlans() {
  const container = $('miningPlans');
  if (!container) return;
  container.innerHTML = LEVELS.map((p, i) => `
    <div class="plan-card ${i === activeLevel ? 'current' : ''}" data-plan-index="${i}">
      <div class="plan-info">
        <div class="plan-icon">${i === 0 ? '⚙️' : '⭐'}</div>
        <div>
          <div class="plan-name">Level ${p.level}</div>
          <div class="plan-rate">${p.rate} ${CONFIG.tokenSymbol}/hr</div>
        </div>
      </div>
      <div class="plan-price">${p.price > 0 ? p.price + ' TON' : 'FREE'}</div>
    </div>
  `).join('');
  container.querySelectorAll('[data-plan-index]').forEach(el => {
    el.onclick = () => {
      const idx = parseInt(el.dataset.planIndex, 10);
      const lvl = LEVELS[idx];
      if (lvl.price > 0 && idx !== activeLevel) upgradePlan(lvl);
    };
  });
}

// ==========================================
// v3: upgradePlan — sends requestId + real error from server
// ==========================================
async function upgradePlan(plan) {
  if (!isWalletReady()) return showToast('Connect TON wallet first');
  const res = await apiRequest('/mining/upgrade-intent', { method: 'POST', body: { level: plan.level } });
  if (!res.success) return showToast(res.error || 'Intent failed');
  try {
    const boc = await sendTonTransaction(res.address, res.amountTon);
    const confirm = await apiRequest('/mining/upgrade', {
      method: 'POST',
      body: { level: plan.level, requestId: res.requestId, boc }
    });
    if (!confirm.success) {
      console.error('Upgrade failed:', confirm.error);
      return showToast(confirm.error || 'Upgrade failed', 5000);
    }
    mergeUser(confirm.user);
    activeLevel = plan.level;
    showToast(`Upgraded to Level ${plan.level}!`);
    vibrate('success');
    renderAll();
  } catch (e) {
    const c = classifyTonError(e);
    showToast(c.msg);
  }
}

// ==========================================
// NAVIGATION
// ==========================================
function switchPage(name) {
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  const page = $('page' + name.charAt(0).toUpperCase() + name.slice(1));
  if (page) page.classList.add('active');
  document.querySelectorAll('.nav-item').forEach(i => i.classList.toggle('active', i.dataset.page === name));
  vibrate('light');
  scrollTo({ top: 0 });
  if (name === 'wallet') loadWithdrawHistory();
  if (name === 'referral') loadReferralList();
  if (name === 'mining') renderMiningPlans();
}

// ==========================================
// RENDER ALL
// ==========================================
function renderAll() {
  const u = tg?.initDataUnsafe?.user;
  if (u) {
    if ($('userAvatar')) $('userAvatar').src = u.photo_url || 'https://ui-avatars.com/api/?name=' + encodeURIComponent(u.first_name || 'U') + '&background=ff8a00&color=fff';
    if ($('userName')) $('userName').textContent = u.first_name || currentUser?.firstName || 'User';
    if ($('userHandle')) $('userHandle').textContent = '@' + (u.username || 'user');
  }
  const set = (id, v) => { const e = $(id); if (e) e.textContent = v; };
  set('headerBalance', formatAmount(currentUser?.balance || 0));
  set('headerValue', formatUSD(currentUser?.balance || 0));
  renderAds();
  renderTasks();
  renderTickets();
  renderWallet();
  renderReferral();
  renderMiningStatus();
  renderMiningPlans();
  renderLevelsScroll();
  updateTonBtn();
  set('settingsUserId', userId || '—');
  set('settingsStatus', currentUser?.isVerified ? 'Verified ✅' : 'Not Verified');
  set('settingsWithdrawn', `${(currentUser?.totalWithdrawn || 0).toFixed(2)} DAR`);
  updateSwapPreview();
}

// ==========================================
// EVENTS
// ==========================================
function bindEvents() {
  document.querySelectorAll('.nav-item').forEach(i => i.addEventListener('click', () => switchPage(i.dataset.page)));
  const on = (id, fn) => { const e = $(id); if (e) e.onclick = fn; };
  on('tonBtn', onTonBtnClick);
  on('watchAdBtn', watchAd);
  on('claimAdsBtn', claimAdsReward);
  on('withdrawBtn', submitWithdraw);
  on('copyReferralBtn', copyReferral);
  on('spinWheelBtn', spinWheel);
  on('swapBtn', swap);
  on('buyTicketsBtn', () => $('buyTicketsModal')?.classList.remove('hidden'));
  on('closeBuyModal', () => $('buyTicketsModal')?.classList.add('hidden'));
  const swapInp = $('swapAmount');
  if (swapInp) swapInp.addEventListener('input', updateSwapPreview);
  const curSel = $('withdrawCurrency');
  if (curSel) curSel.addEventListener('change', () => renderWallet());
  document.addEventListener('click', e => {
    const tb = e.target.closest('.task-btn[data-act]');
    if (tb) {
      const id = tb.closest('[data-task-id]')?.dataset.taskId;
      if (id) taskAction(id, tb.dataset.act);
      return;
    }
    const pkg = e.target.closest('.package-item[data-pkg]');
    if (pkg) {
      const tickets = parseInt(pkg.dataset.pkg, 10);
      const p = CONFIG.TICKET_PACKAGES.find(x => x.tickets === tickets);
      if (p) { $('buyTicketsModal')?.classList.add('hidden'); buyTickets(p); }
    }
    // v3: claim challenge
    const ccb = e.target.closest('.claim-challenge-btn');
    if (ccb) {
      const count = parseInt(ccb.dataset.challenge, 10);
      if (count) claimChallenge(count);
      return;
    }
  });
}

// ==========================================
// INIT
// ==========================================
async function init() {
  userId = tg?.initDataUnsafe?.user?.id?.toString();
  if (!userId) {
    const params = new URLSearchParams(location.search);
    userId = params.get('userId');
  }
  if (!userId) {
    console.error('No userId found');
    showToast('Please open from Telegram');
    return;
  }
  initSplash();
  initRotors();
  initWheel();
  initTonConnect();
  bindEvents();
  loadAdsState();
  try { await boot(); } catch (e) { console.error('Boot error:', e); }
  splashReady = true;
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
