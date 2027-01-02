const express = require('express');
const path = require('path');
const fs = require('fs');
const cors = require('cors');
const admin = require('firebase-admin');
const { Telegraf, Markup } = require('telegraf');
const { ethers } = require('ethers');
const crypto = require('crypto');
const config = require('./config');

const app = express();
const PORT = process.env.PORT || 3000;

// ==========================================
// 1. INITIALIZATION & SECRETS
// ==========================================
const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_ID = process.env.ADMIN_ID ? process.env.ADMIN_ID.toString() : null;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const WITHDRAWAL_GROUP_ID = process.env.WITHDRAWAL_GROUP_ID;
const OWNER_WALLET = process.env.OWNER_WALLET;
const APP_URL = (process.env.APP_URL || 'https://ali4697.onrender.com').replace(/\/$/, '');
let TON_API_KEY = process.env.TON_API_KEY || '';
try { if (!TON_API_KEY) TON_API_KEY = fs.readFileSync('/etc/secrets/ton-api-key.txt', 'utf8').trim(); } catch {}

let db = null;
try {
    const serviceAccount = JSON.parse(fs.readFileSync('/etc/secrets/firebase-admin-key.json', 'utf8'));
    if (!admin.apps.length) {
        admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    }
    db = admin.firestore();
    console.log('✅ Firebase connected');
} catch (error) {
    console.error('❌ Firebase error:', error.message);
}

let hotWallet = null;
let provider = null;
let tokenContract = null;

const ERC20_ABI = [
    "function transfer(address to, uint256 amount) returns (bool)",
    "function balanceOf(address account) view returns (uint256)",
    "function decimals() view returns (uint8)"
];

try {
    const mnemonic = fs.readFileSync('/etc/secrets/wallet-secret.txt', 'utf8').trim();
    provider = new ethers.JsonRpcProvider(process.env.BSC_RPC_URL || 'https://bsc-dataseed.binance.org');
    hotWallet = ethers.Wallet.fromPhrase(mnemonic, provider);
    tokenContract = new ethers.Contract(config.APP_CONFIG.tokenContract, ERC20_ABI, hotWallet);
    console.log('✅ Hot Wallet Initialized:', hotWallet.address);
} catch (error) {
    console.error('❌ Wallet Error:', error.message);
}

if (!BOT_TOKEN) process.exit(1);
const bot = new Telegraf(BOT_TOKEN);

// ==========================================
// 2. SMART CACHE & UTILS
// ==========================================
const userCache = new Map();
const userSessions = new Map();
const adminSessions = new Map();
const spamProtection = new Map();
const lastBotMessage = new Map();
const verifyingUsers = new Set();
const pendingLargeWithdrawals = new Map();

const USERS_COLLECTION = 'users';
const STATS_COLLECTION = 'stats';
const TASKS_COLLECTION = 'tasks';
const TON_INTENTS_COLLECTION = 'ton_intents';
const PENDING_WITHDRAWALS_COLLECTION = 'pending_withdrawals';

const formatAmount = (amt) => `${parseFloat(amt).toFixed(2)} $DAR`;
const formatUSD = (amt) => `~$${(parseFloat(amt) * config.APP_CONFIG.tokenPrice).toFixed(2)}`;
const escapeHtml = (text) => text ? text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') : '';

const kb = (rows) => Markup.keyboard(rows).resize().persistent();

const mainKeyboard = kb([
    ['💰 Balance'],
    ['🔗 Referral', '💸 Withdraw'],
    ['📜 History', '⚙️ Settings']
]);
const settingsKeyboard = kb([['💾 Save/Change Wallet', '🔙 Back to Menu']]);
const backKeyboard = kb([['🔙 Back to Menu']]);
const withdrawKeyboard = kb([['🔙 Cancel']]);
const adminKeyboard = kb([
    ['📊 Statistics', '👥 Find User'],
    ['💵 Add Balance', '📢 Broadcast'],
    ['📋 Tasks', '🔙 Exit Admin']
]);
const verifyKeyboard = kb([['✅ Verify Membership']]);

async function sendTracked(chatId, text, keyboard) {
    const key = chatId.toString();
    const msg = await bot.telegram.sendMessage(chatId, text, {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...(keyboard || {})
    });
    lastBotMessage.set(key, msg.message_id);
    return msg;
}
const smartSend = (ctx, text, keyboard) => sendTracked(ctx.chat.id, text, keyboard);
async function cleanUserMsg(ctx) { return; }

async function getUser(userId) {
    userId = userId.toString();
    if (userCache.has(userId)) return userCache.get(userId);
    if (!db) return null;
    const doc = await db.collection(USERS_COLLECTION).doc(userId).get();
    if (doc.exists) {
        const data = doc.data();
        userCache.set(userId, data);
        return data;
    }
    return null;
}

async function updateCacheAndDb(userId, data, immediate = false) {
    userId = userId.toString();
    const user = userCache.get(userId);
    if (user) Object.assign(user, data);
    if (db && immediate) {
        await db.collection(USERS_COLLECTION).doc(userId).update(data);
    }
}

async function getMissingChannels(userId) {
    const missing = [];
    for (const ch of config.REQUIRED_CHANNELS) {
        try {
            const member = await bot.telegram.getChatMember(ch.username, Number(userId));
            if (!['member', 'administrator', 'creator'].includes(member.status)) missing.push(ch);
        } catch (e) { missing.push(ch); }
    }
    return missing;
}

async function getHotWalletBalance() {
    if (!hotWallet || !provider) return 0;
    try {
        const balance = await provider.getBalance(hotWallet.address);
        return parseFloat(ethers.formatEther(balance));
    } catch { return 0; }
}

async function getTokenBalance() {
    if (!tokenContract || !hotWallet) return 0;
    try {
        const balance = await tokenContract.balanceOf(hotWallet.address);
        const decimals = await tokenContract.decimals();
        return parseFloat(ethers.formatUnits(balance, decimals));
    } catch { return 0; }
}

async function sendPayout(toAddress, amountDAR) {
    if (!hotWallet || !tokenContract) return { success: false, error: 'Wallet not initialized' };
    try {
        const decimals = await tokenContract.decimals();
        const amountWei = ethers.parseUnits(amountDAR.toString(), decimals);
        const tx = await tokenContract.transfer(toAddress, amountWei);
        const receipt = await tx.wait(1);
        return { success: true, txHash: tx.hash, blockNumber: receipt.blockNumber };
    } catch (error) {
        console.error('Token Transfer Error:', error);
        return { success: false, error: error.message };
    }
}

// ==========================================
// 3.1 WITHDRAWAL REQUIREMENTS (v6)
// ==========================================
// Referral requirements per withdrawal count:
// 1st → 3 referrals, 2nd → 13, 3rd → 23, 4th+ → Level 5
function getWithdrawRequirement(withdrawCount, level) {
    const count = Number(withdrawCount) || 0;
    const lvl = Number(level) || 0;
    if (count === 0) return { type: 'referrals', required: 3,  label: 'first withdrawal' };
    if (count === 1) return { type: 'referrals', required: 13, label: 'second withdrawal' };
    if (count === 2) return { type: 'referrals', required: 23, label: 'third withdrawal' };
    return { type: 'level', required: 5, label: 'fourth+ withdrawal' };
}

function checkWithdrawRequirement(user) {
    const req = getWithdrawRequirement(user.withdrawCount, user.level);
    if (req.type === 'referrals') {
        const have = Number(user.inviteCount) || 0;
        if (have < req.required) {
            return {
                ok: false,
                type: 'referrals',
                have,
                required: req.required,
                label: req.label,
                error: `You need ${req.required} referrals for your ${req.label}. You have ${have}.`
            };
        }
    } else {
        const lvl = Number(user.level) || 0;
        if (lvl < req.required) {
            return {
                ok: false,
                type: 'level',
                have: lvl,
                required: req.required,
                label: req.label,
                error: `Reach Level ${req.required} for your ${req.label}.`
            };
        }
    }
    return { ok: true };
}

// ==========================================
// 3. TON PAYMENT VERIFICATION (v4 — Groyper-style, no boc verify)
// ==========================================
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function tonGet(p) {
    const r = await fetch('https://tonapi.io/v2' + p, {
        headers: TON_API_KEY ? { Authorization: 'Bearer ' + TON_API_KEY } : {},
        signal: AbortSignal.timeout(10000)
    });
    return { status: r.status, json: await r.json().catch(() => null) };
}

async function createTonIntent(userId, type, payload) {
    const requestId = `${type}_${Date.now()}_${userId}_${crypto.randomBytes(4).toString('hex')}`;
    const intent = {
        userId: String(userId),
        type,
        payload: payload || {},
        createdAt: Date.now(),
        expiresAt: Date.now() + 15 * 60 * 1000,
        status: 'pending'
    };
    if (db) {
        await db.collection(TON_INTENTS_COLLECTION).doc(requestId).set(intent);
    }
    return { requestId, intent };
}

async function getTonIntent(requestId) {
    if (!db) return null;
    const doc = await db.collection(TON_INTENTS_COLLECTION).doc(requestId).get();
    if (!doc.exists) return null;
    return { requestId, ...doc.data() };
}

async function markTonIntentConfirmed(requestId) {
    if (!db) return;
    await db.collection(TON_INTENTS_COLLECTION).doc(requestId).update({
        status: 'confirmed',
        confirmedAt: Date.now()
    });
}

async function cleanupExpiredIntents() {
    if (!db) return;
    try {
        const snap = await db.collection(TON_INTENTS_COLLECTION)
            .where('status', '==', 'pending')
            .where('expiresAt', '<', Date.now())
            .limit(50)
            .get();
        const batch = db.batch();
        snap.docs.forEach(d => batch.update(d.ref, { status: 'expired' }));
        if (!snap.empty) await batch.commit();
    } catch {}
}

// v4: Groyper-style — trust the client's boc (no chain verification)
async function verifyTonPayment(intent, boc) {
    if (!boc) throw new Error('No signature');
    return boc;
}

// ==========================================
// 4. DYNAMIC TASKS (v2 — Firestore)
// ==========================================
async function loadAllTasks() {
    if (!db) return [];
    try {
        const snap = await db.collection(TASKS_COLLECTION).where('active', '==', true).get();
        const tasks = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        tasks.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        return tasks;
    } catch (e) {
        console.error('loadAllTasks error:', e.message, e.code);
        return [];
    }
}

async function getTaskById(taskId) {
    if (!db) return null;
    try {
        const doc = await db.collection(TASKS_COLLECTION).doc(taskId).get();
        if (!doc.exists) return null;
        return { id: doc.id, ...doc.data() };
    } catch { return null; }
}

// ==========================================
// 5. TELEGRAM BOT
// ==========================================
async function getVerificationMessage(userId, firstName) {
    const missing = await getMissingChannels(userId);
    if (missing.length === 0) return null;
    let channelList = '';
    config.REQUIRED_CHANNELS.forEach(ch => {
        const isMissing = missing.find(m => m.username === ch.username);
        const icon = isMissing ? '❌' : '✅';
        const link = `https://t.me/${ch.username.replace('@', '')}`;
        channelList += `${icon} <a href="${link}">${ch.name}</a>\n`;
    });
    return `🚀 <b>Welcome to DAR Open Network Airdrop!</b> 🚀\n━━━━━━━━━━━━━━━━━━━━\n🎁 Join our channels and get:\n└ <b>Activated Account</b>\n\n👥 Earn for every successful referral:\n└ <b>+${formatAmount(config.APP_CONFIG.referralBonus)}</b> (${formatUSD(config.APP_CONFIG.referralBonus)})\n\n⚡ Withdrawals are 100% FREE and FAST!\n━━━━━━━━━━━━━━━━━━━━\n⚠️ <b>Please join these channels to activate:</b>\n\n${channelList}\n<i>After joining, click "✅ Verify Membership" below.</i>`;
}

async function completeVerification(ctx, userId) {
    const cur = await getUser(userId);
    if (cur.isVerified) {
        await cleanUserMsg(ctx);
        return smartSend(ctx, `👋 Welcome back, <b>${escapeHtml(ctx.from.first_name)}</b>!\n━━━━━━━━━━━━━━━━━━━━\n💳 Balance: <b>${formatAmount(cur.balance)}</b> (${formatUSD(cur.balance)})\n👥 Referrals: <b>${cur.inviteCount}</b>\n━━━━━━━━━━━━━━━━━━━━\nSelect an option below:`, mainKeyboard);
    }
    const newBalance = cur.balance + config.APP_CONFIG.welcomeBonus;
    await updateCacheAndDb(userId, {
        isVerified: true,
        balance: newBalance,
        totalEarned: (cur.totalEarned || 0) + config.APP_CONFIG.welcomeBonus,
        history: [...(cur.history || []), { type: 'Join Bonus', amount: config.APP_CONFIG.welcomeBonus, date: Date.now() }]
    }, true);
    if (cur.referredBy && !cur.referralRewarded) {
        const refUser = await getUser(cur.referredBy);
        if (refUser) {
            const refNewBalance = refUser.balance + config.APP_CONFIG.referralBonus;
            await updateCacheAndDb(cur.referredBy, {
                balance: refNewBalance,
                totalEarned: (refUser.totalEarned || 0) + config.APP_CONFIG.referralBonus,
                inviteCount: (refUser.inviteCount || 0) + 1,
                dailyReferrals: (refUser.dailyReferrals || 0) + 1,  // v3: increment dailyReferrals
                referralEarnings: (refUser.referralEarnings || 0) + config.APP_CONFIG.referralBonus,  // v4: referralEarnings
                tickets: (refUser.tickets || 0) + 1,
                history: [...(refUser.history || []), { type: 'Referral Bonus', amount: config.APP_CONFIG.referralBonus, date: Date.now() }]
            }, true);
            await updateCacheAndDb(userId, { referralRewarded: true }, true);
            bot.telegram.sendMessage(cur.referredBy, `🎉 <b>New Referral!</b>\nYou earned <b>${formatAmount(config.APP_CONFIG.referralBonus)}</b> (${formatUSD(config.APP_CONFIG.referralBonus)}) + 1 🎟️ ticket.`, { parse_mode: 'HTML' }).catch(() => {});
        }
    }
    await cleanUserMsg(ctx);
    await smartSend(ctx, `👋 Welcome <b>${escapeHtml(ctx.from.first_name)}</b>!\n━━━━━━━━━━━━━━━━━━━━\n✅ Your account is now verified.\n💳 Balance: <b>${formatAmount(newBalance)}</b> (${formatUSD(newBalance)})\n━━━━━━━━━━━━━━━━━━━━\nSelect an option below:`, mainKeyboard);
}

bot.use(async (ctx, next) => {
    if (!ctx.from || ctx.chat?.type !== 'private') return next();
    const id = ctx.from.id.toString();
    const text = ctx.message?.text || '';
    if (id === ADMIN_ID || text.startsWith('/start')) return next();
    const user = await getUser(id);
    if (!user) return smartSend(ctx, 'Please send /start first.', mainKeyboard);
    if (!user.isVerified) {
        if (text === '✅ Verify Membership') return next();
        await cleanUserMsg(ctx);
        const msg = await getVerificationMessage(id, ctx.from.first_name);
        return msg ? smartSend(ctx, msg, verifyKeyboard) : completeVerification(ctx, id);
    }
    const menuButtons = ['💰 Balance', '🔗 Referral', '💸 Withdraw', '📜 History', '⚙️ Settings', '🔙 Back to Menu'];
    if (menuButtons.includes(text)) userSessions.delete(id);
    return next();
});

bot.start(async (ctx) => {
    await cleanUserMsg(ctx);
    const userId = ctx.from.id.toString();
    const referrerId = ctx.startPayload;
    let user = await getUser(userId);
    if (!user) {
        const validReferrer = (referrerId && referrerId !== userId && /^\d+$/.test(referrerId)) ? referrerId : null;
        user = {
            userId, username: ctx.from.username || '', firstName: ctx.from.first_name || 'User',
            balance: 0, totalEarned: 0, inviteCount: 0, withdrawCount: 0,
            referredBy: validReferrer, isVerified: false, walletAddress: null,
            lastWithdrawAt: 0, history: [], createdAt: Date.now(), referralRewarded: false,
            level: 0, miningBalance: 0, usdtBalance: 0, tickets: 0,
            totalWithdrawn: 0,
            lastMiningClaim: Date.now(),
            dailyReferrals: 0, dailyChallengeStart: Date.now(),
            referralEarnings: 0,        // v4: referralEarnings
            claimedChallenges: []       // v4: claimedChallenges
        };
        if (db) await db.collection(USERS_COLLECTION).doc(userId).set(user);
        userCache.set(userId, user);
        if (db) await db.collection(STATS_COLLECTION).doc('counters').set({ totalUsers: admin.firestore.FieldValue.increment(1) }, { merge: true });
        if (ADMIN_ID) bot.telegram.sendMessage(ADMIN_ID, `👤 <b>New User:</b> ${escapeHtml(ctx.from.first_name)} (@${ctx.from.username || 'None'})\nID: <code>${userId}</code>`, { parse_mode: 'HTML' }).catch(() => {});
    }
    const verifyMsg = await getVerificationMessage(userId, ctx.from.first_name);
    if (!verifyMsg) { await completeVerification(ctx, userId); return; }
    smartSend(ctx, verifyMsg, verifyKeyboard);
});

bot.hears('✅ Verify Membership', async (ctx) => {
    const userId = ctx.from.id.toString();
    if (verifyingUsers.has(userId)) return ctx.reply('⏳ Please wait...');
    verifyingUsers.add(userId);
    await cleanUserMsg(ctx);
    try {
        const missing = await getMissingChannels(userId);
        if (missing.length > 0) {
            const verifyMsg = await getVerificationMessage(userId, ctx.from.first_name);
            smartSend(ctx, `⚠️ You still need to join the missing channels.\n\n${verifyMsg}`, verifyKeyboard);
        } else {
            await completeVerification(ctx, userId);
        }
    } catch (e) { console.error('Verify error:', e); smartSend(ctx, '⚠️ Error verifying, please try again.', verifyKeyboard); }
    finally { verifyingUsers.delete(userId); }
});

bot.hears('💰 Balance', async (ctx) => {
    await cleanUserMsg(ctx);
    const user = await getUser(ctx.from.id.toString());
    smartSend(ctx, `👋 Hello, <b>${escapeHtml(user.firstName)}</b>!\n🆔 ID: <code>${user.userId}</code>\n━━━━━━━━━━━━━━━━━━━━\n💳 Balance: <b>${formatAmount(user.balance)}</b> (${formatUSD(user.balance)})\n💵 Total Earned: <b>${formatAmount(user.totalEarned || 0)}</b> (${formatUSD(user.totalEarned || 0)})\n👥 Referrals: <b>${user.inviteCount}</b>\n💵 USDT Balance: <b>0.00 USDT</b>\n\n━━━━━━━━━━━━━━━━━━━━\n🎁 <b>Referral Milestones:</b>\n👥 50 Referrals → <b>25 USDT</b>\n👥 100 Referrals → <b>75 USDT</b>\n👥 250 Referrals → <b>200 USDT</b>\n👥 500 Referrals → <b>500 USDT</b>\n\n🚀 <b>Invite more friends and unlock bigger rewards!</b>`, mainKeyboard);
});

bot.hears('📜 History', async (ctx) => {
    await cleanUserMsg(ctx);
    const user = await getUser(ctx.from.id.toString());
    const hist = user.history || [];
    if (hist.length === 0) return smartSend(ctx, '📭 <b>No transactions found.</b>', mainKeyboard);
    let text = `📜 <b>Transaction History</b>\n━━━━━━━━━━━━━━━━━━━━\n`;
    hist.slice(-5).reverse().forEach(tx => {
        const date = new Date(tx.date).toLocaleDateString('en-GB');
        const icon = tx.amount > 0 ? '🟢' : '🔴';
        text += `${icon} ${tx.type}: <b>${formatAmount(tx.amount)}</b> (${date})\n`;
    });
    smartSend(ctx, text, mainKeyboard);
});

bot.hears('🔗 Referral', async (ctx) => {
    await cleanUserMsg(ctx);
    const link = `https://t.me/${ctx.botInfo.username}?start=${ctx.from.id}`;
    smartSend(ctx, `🔗 <b>Your Referral Link</b>\n━━━━━━━━━━━━━━━━━━━━\n<code>${link}</code>\n\nEarn <b>${formatAmount(config.APP_CONFIG.referralBonus)}</b> (${formatUSD(config.APP_CONFIG.referralBonus)}) for each verified user!\n💵 USDT Balance: <b>0.00 USDT</b>\n\n━━━━━━━━━━━━━━━━━━━━\n🎁 <b>Referral Milestones:</b>\n👥 50 Referrals → <b>25 USDT</b>\n👥 100 Referrals → <b>75 USDT</b>\n👥 250 Referrals → <b>200 USDT</b>\n👥 500 Referrals → <b>500 USDT</b>\n\n🚀 <b>Invite more friends and unlock bigger rewards!</b>`, backKeyboard);
});

bot.hears('⚙️ Settings', async (ctx) => {
    await cleanUserMsg(ctx);
    const user = await getUser(ctx.from.id.toString());
    smartSend(ctx, `⚙️ <b>Settings</b>\n━━━━━━━━━━━━━━━━━━━━\n💳 Current Wallet:\n<code>${user.walletAddress || 'Not set'}</code>\n\n🔐 Status: ${user.isVerified ? 'Verified ✅' : 'Not Verified ❌'}`, settingsKeyboard);
});

bot.hears('💾 Save/Change Wallet', async (ctx) => {
    await cleanUserMsg(ctx);
    userSessions.set(ctx.from.id.toString(), { action: 'awaiting_wallet_update' });
    smartSend(ctx, `💳 Please send your new BEP-20 (BSC) wallet address:`, backKeyboard);
});

bot.hears('💸 Withdraw', async (ctx) => {
    await cleanUserMsg(ctx);
    const userId = ctx.from.id.toString();
    const user = await getUser(userId);
    const missing = await getMissingChannels(userId);
    if (missing.length > 0) return smartSend(ctx, `⚠️ <b>Access Denied</b>\nYou must join all channels to withdraw.`, verifyKeyboard);
    // v6: referral requirements per withdrawal count (1st→3, 2nd→13, 3rd→23, 4th+→Level 5)
    const wdReq = checkWithdrawRequirement(user);
    if (!wdReq.ok) {
        if (wdReq.type === 'referrals') {
            const remaining = wdReq.required - wdReq.have;
            return smartSend(ctx,
                `🔒 <b>Referral Required</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
                `Your <b>${wdReq.label}</b> requires <b>${wdReq.required}</b> referrals.\n` +
                `You have: <b>${wdReq.have}/${wdReq.required}</b>\n` +
                `Invite <b>${remaining}</b> more friend(s) to unlock.`,
                mainKeyboard
            );
        }
        return smartSend(ctx,
            `🔒 <b>Level Required</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
            `Your <b>${wdReq.label}</b> requires <b>Level ${wdReq.required}</b>.\n` +
            `Your Level: <b>${wdReq.have}/${wdReq.required}</b>`,
            mainKeyboard
        );
    }
    const now = Date.now();
    if (now - user.lastWithdrawAt < config.APP_CONFIG.withdrawCooldown) {
        const left = config.APP_CONFIG.withdrawCooldown - (now - user.lastWithdrawAt);
        return smartSend(ctx, `⏰ <b>Cooldown Active</b>\nWait <b>${Math.floor(left / 3600000)}h ${Math.floor((left % 3600000) / 60000)}m</b>`, mainKeyboard);
    }
    if (user.balance < config.APP_CONFIG.minWithdrawAmount) return smartSend(ctx, `❌ <b>Insufficient Balance</b>\nMinimum: <b>${formatAmount(config.APP_CONFIG.minWithdrawAmount)}</b> (${formatUSD(config.APP_CONFIG.minWithdrawAmount)})\nYour Balance: <b>${formatAmount(user.balance)}</b> (${formatUSD(user.balance)})`, mainKeyboard);
    userSessions.set(userId, { action: 'awaiting_amount' });
    smartSend(ctx, `💸 <b>Withdrawal Request</b>\n━━━━━━━━━━━━━━━━━━━━\n💳 Your Balance: <b>${formatAmount(user.balance)}</b> (${formatUSD(user.balance)})\n📉 Minimum: <b>${formatAmount(config.APP_CONFIG.minWithdrawAmount)}</b> (${formatUSD(config.APP_CONFIG.minWithdrawAmount)})\n\n✏️ Please enter the <b>amount of $DAR</b> you want to withdraw:`, withdrawKeyboard);
});

bot.hears('🔙 Back to Menu', async (ctx) => {
    await cleanUserMsg(ctx);
    const user = await getUser(ctx.from.id.toString());
    if (!user.isVerified) {
        const msg = await getVerificationMessage(ctx.from.id.toString(), ctx.from.first_name);
        return msg ? smartSend(ctx, msg, verifyKeyboard) : completeVerification(ctx, ctx.from.id.toString());
    }
    smartSend(ctx, `👋 Hello, <b>${escapeHtml(user.firstName)}</b>!\n━━━━━━━━━━━━━━━━━━━━\n💳 Balance: <b>${formatAmount(user.balance)}</b> (${formatUSD(user.balance)})\n👥 Referrals: <b>${user.inviteCount}</b>\n━━━━━━━━━━━━━━━━━━━━\nSelect an option below:`, mainKeyboard);
});

bot.command('admin', async (ctx) => {
    if (ctx.from.id.toString() !== ADMIN_ID) return;
    adminSessions.set(ctx.from.id.toString(), { waitingPass: true });
    ctx.replyWithHTML(`🔐 <b>Admin Access</b>\nEnter password:`);
});

bot.command('app', async (ctx) => {
    if (ctx.from.id.toString() !== ADMIN_ID) return;
    const url = `${APP_URL}/app?userId=${ADMIN_ID}`;
    ctx.replyWithHTML(`🔐 <b>Mini App (Admin Only)</b>\n\n<a href="${url}">Open Mini App</a>\n\n<i>This link is for admin testing only.</i>`);
});

// ==========================================
// 5.1 ADMIN TASK COMMANDS
// ==========================================
bot.command('tasks', async (ctx) => {
    if (ctx.from.id.toString() !== ADMIN_ID) return;
    const tasks = await loadAllTasks();
    if (!tasks.length) return ctx.replyWithHTML(`📋 <b>No tasks yet.</b>\n\nUse /addtask to create one.`);
    let msg = `📋 <b>Active Tasks (${tasks.length})</b>\n━━━━━━━━━━━━━━━━━━━━\n`;
    tasks.forEach((t, i) => {
        msg += `${i + 1}. <b>${escapeHtml(t.name)}</b>\n`;
        msg += `   🆔 <code>${t.id}</code>\n`;
        msg += `   💰 ${t.reward} DAR · ${t.verify === 'chat' ? '📢 ' + (t.chat || '') : '🔗 link only'}\n`;
        msg += `   🔗 ${t.url}\n\n`;
    });
    msg += `<i>Use /addtask to add, /deltask &lt;id&gt; to remove, /toggletask &lt;id&gt; to toggle.</i>`;
    ctx.replyWithHTML(msg);
});

bot.command('addtask', async (ctx) => {
    if (ctx.from.id.toString() !== ADMIN_ID) return;
    adminSessions.set(ctx.from.id.toString(), { loggedIn: true, addTask: { step: 'name' } });
    ctx.replyWithHTML(`📝 <b>Add New Task</b>\n━━━━━━━━━━━━━━━━━━━━\n<b>Step 1/6:</b> Send the task <b>name</b>:`);
});

bot.command('deltask', async (ctx) => {
    if (ctx.from.id.toString() !== ADMIN_ID) return;
    const args = ctx.message.text.split(' ');
    const taskId = args[1];
    if (!taskId) return ctx.replyWithHTML(`📝 Usage: <code>/deltask &lt;taskId&gt;</code>`);
    if (!db) return ctx.reply('⚠️ DB not connected');
    try {
        await db.collection(TASKS_COLLECTION).doc(taskId).delete();
        ctx.replyWithHTML(`✅ Task <code>${taskId}</code> deleted.`);
    } catch (e) { ctx.reply('❌ Error: ' + e.message); }
});

bot.command('toggletask', async (ctx) => {
    if (ctx.from.id.toString() !== ADMIN_ID) return;
    const args = ctx.message.text.split(' ');
    const taskId = args[1];
    if (!taskId) return ctx.replyWithHTML(`📝 Usage: <code>/toggletask &lt;taskId&gt;</code>`);
    if (!db) return ctx.reply('⚠️ DB not connected');
    try {
        const doc = await db.collection(TASKS_COLLECTION).doc(taskId).get();
        if (!doc.exists) return ctx.reply('❌ Task not found.');
        const cur = doc.data().active !== false;
        await db.collection(TASKS_COLLECTION).doc(taskId).update({ active: !cur });
        ctx.replyWithHTML(`✅ Task <code>${taskId}</code> is now <b>${!cur ? 'ACTIVE' : 'INACTIVE'}</b>.`);
    } catch (e) { ctx.reply('❌ Error: ' + e.message); }
});

async function startBroadcast(adminId, messageObj) {
    if (!db) return;
    const usersSnap = await db.collection(USERS_COLLECTION).get();
    const users = usersSnap.docs.map(d => d.id);
    let success = 0;
    adminSessions.set(adminId, { loggedIn: true });
    const statusMsg = await bot.telegram.sendMessage(adminId, `🚀 Broadcasting to ${users.length} users...`);
    for (let i = 0; i < users.length; i += 20) {
        const batch = users.slice(i, i + 20);
        await Promise.all(batch.map(async (uid) => {
            try {
                if (messageObj.photo) {
                    if (messageObj.caption) await bot.telegram.sendPhoto(uid, messageObj.photo, { caption: messageObj.caption, parse_mode: 'HTML' });
                    else await bot.telegram.sendPhoto(uid, messageObj.photo);
                } else {
                    await bot.telegram.sendMessage(uid, messageObj.text, { parse_mode: 'HTML' });
                }
                success++;
            } catch (e) {}
        }));
        if (i % 100 === 0 && i > 0) bot.telegram.editMessageText(adminId, statusMsg.message_id, null, `⏳ Progress: ${i}/${users.length}...`).catch(() => {});
        await new Promise(r => setTimeout(r, 1000));
    }
    bot.telegram.editMessageText(adminId, statusMsg.message_id, null, `✅ <b>Broadcast Complete!</b>\nSent to ${success} users.`, { parse_mode: 'HTML' });
}

bot.on('text', async (ctx) => {
    const userId = ctx.from.id.toString();
    const text = ctx.message.text;
    const session = userSessions.get(userId);
    const adminSession = adminSessions.get(userId);

    if (text === '🔙 Cancel') {
        await cleanUserMsg(ctx);
        userSessions.delete(userId);
        const user = await getUser(userId);
        return smartSend(ctx, `👋 Hello, <b>${escapeHtml(user.firstName)}</b>!\n💳 Balance: <b>${formatAmount(user.balance)}</b> (${formatUSD(user.balance)})`, mainKeyboard);
    }

    if (adminSession?.waitingPass) {
        if (text === ADMIN_PASSWORD) {
            adminSessions.set(userId, { loggedIn: true });
            return ctx.replyWithHTML(`✅ <b>Welcome Admin</b>`, adminKeyboard);
        } else {
            adminSessions.delete(userId);
            return ctx.reply('❌ Wrong password.');
        }
    }

    if (adminSession?.loggedIn) {
        if (text === '🔙 Exit Admin') { adminSessions.delete(userId); return ctx.reply('Exited.', mainKeyboard); }
        if (text === '📢 Broadcast') { adminSessions.set(userId, { loggedIn: true, waitingBroadcast: true }); return ctx.replyWithHTML(`📢 Send your message (Text or Image + Caption):`); }
        if (text === '👥 Find User') { adminSessions.set(userId, { loggedIn: true, findUser: true }); return ctx.replyWithHTML(`👤 Send User ID:`); }
        if (text === '💵 Add Balance') { adminSessions.set(userId, { loggedIn: true, addBalance: true }); return ctx.replyWithHTML(`💵 Send User ID and Amount (Example: 123456789 50):`); }
        if (text === '📋 Tasks') {
            const tasks = await loadAllTasks();
            adminSessions.set(userId, { loggedIn: true });
            if (!tasks.length) return ctx.replyWithHTML(`📋 <b>No tasks yet.</b>\n\nUse /addtask to create one.`, adminKeyboard);
            let msg = `📋 <b>Active Tasks (${tasks.length})</b>\n━━━━━━━━━━━━━━━━━━━━\n`;
            tasks.forEach((t, i) => {
                msg += `${i + 1}. <b>${escapeHtml(t.name)}</b> · <code>${t.id}</code> · ${t.reward} DAR\n`;
            });
            msg += `<i>Use /addtask to add, /deltask &lt;id&gt; to remove, /toggletask &lt;id&gt; to toggle.</i>`;
            return ctx.replyWithHTML(msg, adminKeyboard);
        }
        if (text === '📊 Statistics') {
            if (db) {
                const doc = await db.collection(STATS_COLLECTION).doc('counters').get();
                const count = doc.exists ? doc.data().totalUsers : 0;
                const bnbBal = await getHotWalletBalance();
                const darBal = await getTokenBalance();
                return ctx.replyWithHTML(`📊 <b>Total Users:</b> ${count}\n⛽ <b>BNB (Gas):</b> ${bnbBal.toFixed(4)}\n💎 <b>DAR (Treasury):</b> ${darBal.toFixed(2)}`, adminKeyboard);
            }
        }
    }

    if (adminSession?.addTask) {
        const at = adminSession.addTask;
        const step = at.step;

        if (step === 'name') {
            adminSessions.set(userId, { loggedIn: true, addTask: { step: 'url', name: text } });
            return ctx.replyWithHTML(`<b>Step 2/6:</b> Send the task <b>URL</b> (where user goes):`);
        }
        if (step === 'url') {
            if (!/^https?:\/\//.test(text)) return ctx.reply('❌ Invalid URL. Start with http:// or https://');
            adminSessions.set(userId, { loggedIn: true, addTask: { ...at, step: 'reward', url: text } });
            return ctx.replyWithHTML(`<b>Step 3/6:</b> Send the <b>reward</b> in DAR (number):`);
        }
        if (step === 'reward') {
            const reward = parseFloat(text);
            if (isNaN(reward) || reward <= 0) return ctx.reply('❌ Invalid number.');
            adminSessions.set(userId, { loggedIn: true, addTask: { ...at, step: 'verify', reward } });
            return ctx.replyWithHTML(`<b>Step 4/6:</b> Verification type?\nSend <code>chat</code> for channel membership, or <code>none</code> for link-only:`);
        }
        if (step === 'verify') {
            const v = text.trim().toLowerCase();
            if (!['chat', 'none'].includes(v)) return ctx.reply('❌ Send "chat" or "none".');
            adminSessions.set(userId, { loggedIn: true, addTask: { ...at, step: v === 'chat' ? 'chat' : 'icon', verify: v } });
            if (v === 'chat') return ctx.replyWithHTML(`<b>Step 5/6:</b> Send the channel <b>@username</b> (e.g. @TheDarNetwork):`);
            return ctx.replyWithHTML(`<b>Step 5/6:</b> Send an <b>icon</b> emoji (or "none"):`);
        }
        if (step === 'chat') {
            if (!text.startsWith('@')) return ctx.reply('❌ Must start with @');
            adminSessions.set(userId, { loggedIn: true, addTask: { ...at, step: 'icon', chat: text } });
            return ctx.replyWithHTML(`<b>Step 6/6:</b> Send an <b>icon</b> emoji (or "none"):`);
        }
        if (step === 'icon') {
            const icon = text.trim() === 'none' ? '📋' : text.trim();
            const taskData = {
                name: at.name,
                url: at.url,
                reward: at.reward,
                verify: at.verify,
                chat: at.chat || null,
                icon,
                active: true,
                createdAt: Date.now()
            };
            if (!db) return ctx.reply('⚠️ DB not connected');
            try {
                const ref = await db.collection(TASKS_COLLECTION).add(taskData);
                adminSessions.set(userId, { loggedIn: true });
                ctx.replyWithHTML(`✅ <b>Task Created!</b>\n🆔 <code>${ref.id}</code>\n📝 ${escapeHtml(taskData.name)}\n💰 ${taskData.reward} DAR\n🔗 ${taskData.url}`, adminKeyboard);
            } catch (e) { ctx.reply('❌ Error: ' + e.message); }
            return;
        }
    }

    if (adminSession?.waitingBroadcast) {
        adminSessions.set(userId, { loggedIn: true });
        if (ctx.message.photo) {
            const photo = ctx.message.photo[ctx.message.photo.length - 1].file_id;
            startBroadcast(userId, { photo, caption: ctx.message.caption || '' });
        } else {
            startBroadcast(userId, { text });
        }
        return;
    }

    if (adminSession?.findUser) {
        const target = await getUser(text);
        adminSessions.set(userId, { loggedIn: true });
        if (target) return ctx.replyWithHTML(`👤 <b>User Found:</b>\nName: ${target.firstName}\nID: <code>${target.userId}</code>\nBalance: ${formatAmount(target.balance)} (${formatUSD(target.balance)})\nReferrals: ${target.inviteCount}\nWallet: <code>${target.walletAddress || 'None'}</code>`, adminKeyboard);
        return ctx.reply(`❌ User not found.`, adminKeyboard);
    }

    if (adminSession?.addBalance) {
        const parts = text.split(' ');
        if (parts.length === 2) {
            const targetId = parts[0];
            const amount = parseFloat(parts[1]);
            const target = await getUser(targetId);
            if (target) {
                const newBalance = target.balance + amount;
                await updateCacheAndDb(targetId, { balance: newBalance }, true);
                adminSessions.set(userId, { loggedIn: true });
                bot.telegram.sendMessage(targetId, `🎁 <b>Congratulations!</b>\n\nYou received a gift of <b>${amount} $DAR</b> (${formatUSD(amount)}) from the Admin!\nYour new balance: <b>${formatAmount(newBalance)}</b> (${formatUSD(newBalance)})`, { parse_mode: 'HTML' }).catch(() => {});
                return ctx.reply(`✅ Added ${amount} DAR to user ${targetId}. User notified.`, adminKeyboard);
            }
        }
        return ctx.reply('❌ Invalid format. Use: ID Amount', adminKeyboard);
    }

    if (session?.action === 'awaiting_amount') {
        await cleanUserMsg(ctx);
        const amount = parseFloat(text);
        const user = await getUser(userId);
        if (isNaN(amount) || amount < config.APP_CONFIG.minWithdrawAmount) return smartSend(ctx, `❌ <b>Invalid Amount</b>\nMinimum withdrawal is <b>${formatAmount(config.APP_CONFIG.minWithdrawAmount)}</b> (${formatUSD(config.APP_CONFIG.minWithdrawAmount)}). Please try again.`, withdrawKeyboard);
        if (amount > user.balance) return smartSend(ctx, `❌ <b>Insufficient Balance</b>\nYour balance is <b>${formatAmount(user.balance)}</b> (${formatUSD(user.balance)}). Please try again.`, withdrawKeyboard);
        userSessions.set(userId, { action: 'awaiting_wallet', amount: amount });
        smartSend(ctx, `✅ Amount set to: <b>${formatAmount(amount)}</b> (${formatUSD(amount)})\n\n📤 Now, please send your <b>BEP-20 (BSC)</b> wallet address from trust wallet:\n<i>Example: 0x8fB2...2067</i>`, withdrawKeyboard);
        return;
    }

    if (session?.action === 'awaiting_wallet' || session?.action === 'awaiting_wallet_update') {
        await cleanUserMsg(ctx);
        if (!/^0x[a-fA-F0-9]{40}$/.test(text)) return smartSend(ctx, `❌ <b>Invalid Address</b>\nPlease send a valid BEP-20 address.`, backKeyboard);
        const user = await getUser(userId);
        if (session.action === 'awaiting_wallet_update') {
            await updateCacheAndDb(userId, { walletAddress: text }, true);
            userSessions.delete(userId);
            return smartSend(ctx, `✅ Wallet updated successfully!`, mainKeyboard);
        }
        const amount = session.amount;
        userSessions.delete(userId);

        if (amount > 1000) {
            const requestId = Date.now().toString();
            pendingLargeWithdrawals.set(requestId, { userId, userName: user.firstName, amount, wallet: text });
            if (ADMIN_ID) {
                const adminMsg = `🚨 <b>Large Withdrawal Request</b> 🚨\n━━━━━━━━━━━━━━━━━━━━\n👤 User: ${escapeHtml(user.firstName)} (@${user.username || 'None'})\n🆔 ID: <code>${userId}</code>\n💵 Amount: <b>${formatAmount(amount)}</b> (${formatUSD(amount)})\n💳 Wallet: <code>${text}</code>\n📊 Referrals: <b>${user.inviteCount}</b> | Withdraws: <b>${user.withdrawCount || 0}</b>\n━━━━━━━━━━━━━━━━━━━━\nDo you approve this payout?`;
                const keyboard = Markup.inlineKeyboard([[Markup.button.callback('✅ Approve', `approve_${requestId}`), Markup.button.callback('❌ Reject', `reject_${requestId}`)]]);
                bot.telegram.sendMessage(ADMIN_ID, adminMsg, { parse_mode: 'HTML', ...keyboard }).catch(() => {});
            }
            return smartSend(ctx, `⏳ <b>Pending Approval</b>\n\nYour withdrawal request for <b>${formatAmount(amount)}</b> (${formatUSD(amount)}) has been sent to the admin for manual review. Please wait.`, mainKeyboard);
        }

        await smartSend(ctx, `⏳ <b>Processing your withdrawal...</b>\nPlease wait a moment.`, backKeyboard);
        const tokenBal = await getTokenBalance();
        const bnbBal = await getHotWalletBalance();
        if (tokenBal < amount || bnbBal < 0.0001) return smartSend(ctx, `⚠️ <b>System Maintenance</b>\nThe treasury is currently being refilled. Please try again later.`, mainKeyboard);
        const payout = await sendPayout(text, amount);
        if (!payout.success) {
            if (ADMIN_ID) bot.telegram.sendMessage(ADMIN_ID, `❌ Payout Failed for ${userId}\nError: ${payout.error}`).catch(() => {});
            return smartSend(ctx, `❌ <b>Processing Error</b>\nNo funds were deducted. Please try again later.`, mainKeyboard);
        }
        const newCount = (user.withdrawCount || 0) + 1;
        const newBalance = user.balance - amount;
        const newTotalWithdrawn = (user.totalWithdrawn || 0) + amount;
        await updateCacheAndDb(userId, {
            balance: newBalance,
            lastWithdrawAt: Date.now(),
            walletAddress: text,
            withdrawCount: newCount,
            totalWithdrawn: newTotalWithdrawn,
            history: [...(user.history || []), { type: 'Withdrawal', amount: -amount, date: Date.now(), txHash: payout.txHash }]
        }, true);
        if (WITHDRAWAL_GROUP_ID) {
            const groupMsg = `🚨 <b>NEW WITHDRAWAL</b> 🚨\n━━━━━━━━━━━━━━━━━━━━\n👤 User: ${escapeHtml(user.firstName)}\n🆔 ID: <code>${userId}</code>\n💵 Amount: <b>${formatAmount(amount)}</b> (${formatUSD(amount)})\n💳 Wallet: <code>${text}</code>\n📊 Referrals: <b>${user.inviteCount}</b> | Withdraws: <b>${newCount}</b>\n🔗 <a href="https://bscscan.com/tx/${payout.txHash}">View on BscScan</a>\n✅ Status: Confirmed\n🤖 <b>Start Earning Now:</b> @DarNetworkAirdropbot`;
            bot.telegram.sendMessage(WITHDRAWAL_GROUP_ID, groupMsg, { parse_mode: 'HTML', disable_web_page_preview: true }).catch(() => {});
        }
        smartSend(ctx, `✅ <b>Withdrawal Successful!</b>\n\n💸 Amount: <b>${formatAmount(amount)}</b> (${formatUSD(amount)})\n💳 Wallet: <code>${text}</code>\n\n🔗 <b>Transaction Hash:</b>\n<code>${payout.txHash}</code>\n\n<a href="https://bscscan.com/tx/${payout.txHash}">View on BscScan</a>\n\n━━━━━━━━━━━━━━━━━━━━\n📌 <b>How to add DAR in Trust Wallet:</b>\n1. Open Trust Wallet → Manage Crypto.\n2. Click (+) and paste Contract:\n<code>${config.APP_CONFIG.tokenContract}</code>\n3. The Symbol (DAR) will appear automatically.`, mainKeyboard);
        return;
    }
});

bot.action(/^approve_(.+)$/, async (ctx) => {
    if (ctx.from.id.toString() !== ADMIN_ID) return ctx.answerCbQuery('Not authorized').catch(() => {});
    const requestId = ctx.match[1];
    const request = pendingLargeWithdrawals.get(requestId);
    if (!request) return ctx.answerCbQuery('❌ Request expired or already processed.').catch(() => {});
    await ctx.answerCbQuery('⏳ Processing...').catch(() => {});
    await ctx.editMessageText(`⏳ Processing payout for ${request.userName}...`).catch(() => {});
    const tokenBal = await getTokenBalance();
    const bnbBal = await getHotWalletBalance();
    if (tokenBal < request.amount || bnbBal < 0.0001) return ctx.editMessageText(`❌ <b>Insufficient Balance.</b>\nPlease refill the wallet and try again.`, { parse_mode: 'HTML' }).catch(() => {});
    const payout = await sendPayout(request.wallet, request.amount);
    if (!payout.success) return ctx.editMessageText(`❌ <b>Payout Failed!</b>\nError: ${payout.error}`, { parse_mode: 'HTML' }).catch(() => {});
    const user = await getUser(request.userId);
    const newCount = (user.withdrawCount || 0) + 1;
    const newBalance = user.balance - request.amount;
    const newTotalWithdrawn = (user.totalWithdrawn || 0) + request.amount;
    await updateCacheAndDb(request.userId, { balance: newBalance, lastWithdrawAt: Date.now(), walletAddress: request.wallet, withdrawCount: newCount, totalWithdrawn: newTotalWithdrawn, history: [...(user.history || []), { type: 'Withdrawal', amount: -request.amount, date: Date.now(), txHash: payout.txHash }] }, true);
    pendingLargeWithdrawals.delete(requestId);
    if (WITHDRAWAL_GROUP_ID) {
        const groupMsg = `🚨 <b>NEW WITHDRAWAL (APPROVED)</b> 🚨\n━━━━━━━━━━━━━━━━━━━━\n👤 User: ${escapeHtml(request.userName)}\n🆔 ID: <code>${request.userId}</code>\n💵 Amount: <b>${formatAmount(request.amount)}</b> (${formatUSD(request.amount)})\n💳 Wallet: <code>${request.wallet}</code>\n📊 Referrals: <b>${user.inviteCount}</b> | Withdraws: <b>${newCount}</b>\n🔗 <a href="https://bscscan.com/tx/${payout.txHash}">View on BscScan</a>\n✅ Status: Confirmed\n🤖 <b>Start Earning Now:</b> @DarNetworkAirdropbot`;
        bot.telegram.sendMessage(WITHDRAWAL_GROUP_ID, groupMsg, { parse_mode: 'HTML', disable_web_page_preview: true }).catch(() => {});
    }
    bot.telegram.sendMessage(request.userId, `✅ <b>Withdrawal Approved!</b>\n\n💸 Amount: <b>${formatAmount(request.amount)}</b> (${formatUSD(request.amount)})\n💳 Wallet: <code>${request.wallet}</code>\n\n🔗 <b>Transaction Hash:</b>\n<code>${payout.txHash}</code>\n\n<a href="https://bscscan.com/tx/${payout.txHash}">View on BscScan</a>`, { parse_mode: 'HTML' }).catch(() => {});
    await ctx.editMessageText(`✅ <b>Approved & Paid!</b>\nUser: ${request.userName}\nAmount: ${formatAmount(request.amount)} (${formatUSD(request.amount)})\nTx: ${payout.txHash}`, { parse_mode: 'HTML' }).catch(() => {});
});

bot.action(/^reject_(.+)$/, async (ctx) => {
    if (ctx.from.id.toString() !== ADMIN_ID) return ctx.answerCbQuery('Not authorized').catch(() => {});
    const requestId = ctx.match[1];
    const request = pendingLargeWithdrawals.get(requestId);
    if (!request) return ctx.answerCbQuery('❌ Request expired.').catch(() => {});
    pendingLargeWithdrawals.delete(requestId);
    bot.telegram.sendMessage(request.userId, `❌ <b>Withdrawal Rejected</b>\n\nYour request for <b>${formatAmount(request.amount)}</b> (${formatUSD(request.amount)}) was rejected by the admin. Your funds remain in your balance.`, { parse_mode: 'HTML' }).catch(() => {});
    await ctx.answerCbQuery('Rejected').catch(() => {});
    await ctx.editMessageText(`❌ <b>Request Rejected.</b>\nUser: ${request.userName}\nAmount: ${formatAmount(request.amount)} (${formatUSD(request.amount)})`, { parse_mode: 'HTML' }).catch(() => {});
});

bot.on('photo', async (ctx) => {
    const userId = ctx.from.id.toString();
    const adminSession = adminSessions.get(userId);
    if (adminSession?.loggedIn && adminSession?.waitingBroadcast) {
        adminSessions.set(userId, { loggedIn: true });
        const photo = ctx.message.photo[ctx.message.photo.length - 1].file_id;
        startBroadcast(userId, { photo, caption: ctx.message.caption || '' });
    }
});

bot.catch((err, ctx) => console.error('Bot error:', ctx.updateType, err));

// ==========================================
// 12. MINI APP API
// ==========================================
app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(express.static(__dirname));

function verifyInitData(raw) {
    if (!raw) return null;
    try {
        const p = new URLSearchParams(raw);
        const hash = p.get('hash');
        if (!hash) return null;
        p.delete('hash');
        const str = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => k + '=' + v).join('\n');
        const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
        const computed = crypto.createHmac('sha256', secret).update(str).digest('hex');
        if (computed !== hash) return null;
        const ad = +p.get('auth_date');
        if (!ad || Date.now() / 1000 - ad > 86400) return null;
        let u; try { u = JSON.parse(p.get('user') || 'null'); } catch { return null; }
        if (!u?.id) return null;
        return { id: String(u.id), username: u.username || '', first_name: u.first_name || 'User' };
    } catch { return null; }
}

async function authMw(req, res, next) {
    const hdr = req.headers.authorization || '';
    const tg = hdr.startsWith('tma ') ? verifyInitData(hdr.slice(4)) : null;
    if (!tg) return res.status(401).json({ success: false, error: 'Unauthorized' });
    req.tg = tg;
    next();
}

app.post('/api/init', authMw, async (req, res) => {
    try {
        const user = await getUser(req.tg.id);
        if (!user) return res.json({ success: false, error: 'Please open the bot first' });
        // v4: fix referralEarnings for existing users
        if (user.inviteCount > 0 && !user.referralEarnings) {
            const refEarnings = user.inviteCount * config.APP_CONFIG.referralBonus;
            await updateCacheAndDb(req.tg.id, { referralEarnings: refEarnings }, true);
            user.referralEarnings = refEarnings;
        }
        // v3: reset dailyReferrals + claimedChallenges every 24h
        const DAY = 24 * 60 * 60 * 1000;
        if (user.dailyChallengeStart && Date.now() - user.dailyChallengeStart >= DAY) {
            const newDailyReferrals = 0;
            const newDailyChallengeStart = Date.now();
            await updateCacheAndDb(req.tg.id, {
                dailyReferrals: newDailyReferrals,
                dailyChallengeStart: newDailyChallengeStart,
                claimedChallenges: []  // v4: reset claimedChallenges
            }, true);
            user.dailyReferrals = newDailyReferrals;
            user.dailyChallengeStart = newDailyChallengeStart;
            user.claimedChallenges = [];
        }
        const tasks = await loadAllTasks();
        res.json({
            success: true,
            user: { ...user },
            tasks,
            serverTime: Date.now(),
            config: {
                tokenSymbol: config.APP_CONFIG.tokenSymbol,
                tokenPrice: config.APP_CONFIG.tokenPrice,
                minWithdrawAmount: config.APP_CONFIG.minWithdrawAmount,
                referralBonus: config.APP_CONFIG.referralBonus,
                miningReward: config.APP_CONFIG.miningReward || 5,
                miningCooldown: config.APP_CONFIG.miningCooldown || 60 * 60 * 1000
            }
        });
    } catch (e) { res.status(500).json({ success: false, error: 'Server error' }); }
});

app.post('/api/ton/connect', authMw, async (req, res) => {
    try {
        const { wallet } = req.body || {};
        const user = await getUser(req.tg.id);
        if (!user) return res.json({ success: false, error: 'User not found' });
        await updateCacheAndDb(req.tg.id, { tonWallet: wallet || null }, true);
        res.json({ success: true });
    } catch (e) { res.status(500).json({ success: false, error: 'Server error' }); }
});

app.post('/api/ads/claim', authMw, async (req, res) => {
    try {
        const { watchedCount } = req.body || {};
        const count = Math.min(Math.max(parseInt(watchedCount || 0, 10), 0), 10);
        if (count < 10) return res.json({ success: false, error: 'Watch all ads first' });
        const user = await getUser(req.tg.id);
        if (!user) return res.json({ success: false, error: 'User not found' });
        const reward = 20;
        // v3: حساب القيم الجديدة أولاً
        const newBalance = (user.balance || 0) + reward;
        const newTotalEarned = (user.totalEarned || 0) + reward;
        await updateCacheAndDb(req.tg.id, {
            balance: newBalance,
            totalEarned: newTotalEarned,
            adsCooldownUntil: Date.now() + 6 * 60 * 60 * 1000,
            history: [...(user.history || []), { type: 'Ad Reward', amount: reward, date: Date.now() }]
        }, true);
        res.json({ success: true, reward, user: { ...user, balance: newBalance, totalEarned: newTotalEarned } });
    } catch (e) { res.status(500).json({ success: false, error: 'Server error' }); }
});

app.post('/api/tasks/verify', authMw, async (req, res) => {
    try {
        const { taskId } = req.body || {};
        const task = await getTaskById(taskId);
        if (!task || task.active === false) return res.json({ success: false, error: 'Task not found' });
        const user = await getUser(req.tg.id);
        if (!user) return res.json({ success: false, error: 'User not found' });
        const done = new Set(user.completedTasks || []);
        if (done.has(taskId)) return res.json({ success: false, error: 'Task already completed' });
        if (task.verify === 'chat' && task.chat) {
            try { const member = await bot.telegram.getChatMember(task.chat, Number(req.tg.id)); if (!['member', 'administrator', 'creator'].includes(member.status)) return res.json({ success: false, error: 'Please join the channel first' }); }
            catch { return res.json({ success: false, error: 'Verification failed' }); }
        }
        done.add(taskId);
        // v3: حساب القيم الجديدة أولاً
        const newBalance = (user.balance || 0) + task.reward;
        const newTotalEarned = (user.totalEarned || 0) + task.reward;
        await updateCacheAndDb(req.tg.id, {
            balance: newBalance,
            totalEarned: newTotalEarned,
            completedTasks: [...done],
            history: [...(user.history || []), { type: 'Task Reward', amount: task.reward, date: Date.now() }]
        }, true);
        res.json({ success: true, reward: task.reward, user: { ...user, balance: newBalance, totalEarned: newTotalEarned } });
    } catch (e) { res.status(500).json({ success: false, error: 'Server error' }); }
});

app.post('/api/wheel/spin', authMw, async (req, res) => {
    try {
        const { reward, type } = req.body || {};
        const user = await getUser(req.tg.id);
        if (!user) return res.json({ success: false, error: 'User not found' });
        if ((user.tickets || 0) <= 0) return res.json({ success: false, error: 'No tickets' });
        const amt = parseFloat(reward) || 0;
        if (amt <= 0) return res.json({ success: false, error: 'Invalid reward' });
        const newTickets = (user.tickets || 0) - 1;
        // v3: حساب القيم الجديدة أولاً
        if (type === 'USDT') {
            const newUsdt = (user.usdtBalance || 0) + amt;
            await updateCacheAndDb(req.tg.id, {
                tickets: newTickets,
                usdtBalance: newUsdt,
                history: [...(user.history || []), { type: 'Lucky Wheel (USDT)', amount: amt, date: Date.now() }]
            }, true);
            return res.json({ success: true, reward: amt, user: { ...user, tickets: newTickets, usdtBalance: newUsdt } });
        }
        const newBalance = (user.balance || 0) + amt;
        const newTotalEarned = (user.totalEarned || 0) + amt;
        await updateCacheAndDb(req.tg.id, {
            tickets: newTickets,
            balance: newBalance,
            totalEarned: newTotalEarned,
            history: [...(user.history || []), { type: 'Lucky Wheel', amount: amt, date: Date.now() }]
        }, true);
        return res.json({ success: true, reward: amt, user: { ...user, tickets: newTickets, balance: newBalance, totalEarned: newTotalEarned } });
    } catch (e) { res.status(500).json({ success: false, error: 'Server error' }); }
});

app.post('/api/tickets/intent', authMw, async (req, res) => {
    try {
        const { tickets } = req.body || {};
        const packages = { 10: 5, 20: 7.5, 40: 15 };
        if (!(tickets in packages)) return res.json({ success: false, error: 'Invalid package' });
        if (!OWNER_WALLET) return res.json({ success: false, error: 'OWNER_WALLET not set' });
        const { requestId } = await createTonIntent(req.tg.id, 'tickets', { tickets: parseInt(tickets, 10) });
        res.json({ success: true, requestId, address: OWNER_WALLET, amountTon: packages[tickets] });
    } catch (e) { res.status(500).json({ success: false, error: 'Server error' }); }
});

app.post('/api/tickets/confirm', authMw, async (req, res) => {
    try {
        const { requestId, boc } = req.body || {};
        const intentDoc = await getTonIntent(requestId);
        if (!intentDoc) return res.json({ success: false, error: 'Intent expired' });
        if (intentDoc.status !== 'pending') return res.json({ success: false, error: 'Intent already used' });
        if (intentDoc.userId !== String(req.tg.id)) return res.json({ success: false, error: 'Intent does not belong to you' });
        if (Date.now() > intentDoc.expiresAt) return res.json({ success: false, error: 'Intent expired' });

        const intent = { ...intentDoc, amountTon: { 10: 5, 20: 7.5, 40: 15 }[intentDoc.payload.tickets] || 0 };
        if (!intent.amountTon) return res.json({ success: false, error: 'Invalid package' });

        try { await verifyTonPayment(intent, boc); } catch (e) { return res.json({ success: false, error: e.message }); }
        await markTonIntentConfirmed(requestId);

        const user = await getUser(req.tg.id);
        if (!user) return res.json({ success: false, error: 'User not found' });
        const newTickets = (user.tickets || 0) + intentDoc.payload.tickets;
        await updateCacheAndDb(req.tg.id, { tickets: newTickets, history: [...(user.history || []), { type: 'Tickets Purchase', amount: intentDoc.payload.tickets, date: Date.now() }] }, true);
        res.json({ success: true, user: { ...user, tickets: newTickets } });
    } catch (e) { res.status(500).json({ success: false, error: 'Server error' }); }
});

app.post('/api/mining/upgrade-intent', authMw, async (req, res) => {
    try {
        const { level } = req.body || {};
        const user = await getUser(req.tg.id);
        if (!user) return res.json({ success: false, error: 'User not found' });
        const curLevel = user.level || 0;
        const target = parseInt(level, 10);
        if (isNaN(target) || target !== curLevel + 1) return res.json({ success: false, error: 'You can only upgrade to next level' });
        const LEVELS = [0, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 10, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 2.0, 2.1, 2.2, 2.3, 2.4, 2.5, 2.6];
        const price = LEVELS[target] || 0;
        if (price <= 0) return res.json({ success: false, error: 'Level is free' });
        if (!OWNER_WALLET) return res.json({ success: false, error: 'OWNER_WALLET not set' });
        const { requestId } = await createTonIntent(req.tg.id, 'level', { level: target });
        res.json({ success: true, requestId, address: OWNER_WALLET, amountTon: price });
    } catch (e) { res.status(500).json({ success: false, error: 'Server error' }); }
});

app.post('/api/mining/upgrade', authMw, async (req, res) => {
    try {
        const { level, requestId, boc } = req.body || {};
        const user = await getUser(req.tg.id);
        if (!user) return res.json({ success: false, error: 'User not found' });
        const curLevel = user.level || 0;
        const target = parseInt(level, 10);
        if (isNaN(target) || target !== curLevel + 1) return res.json({ success: false, error: 'You can only upgrade to next level' });

        if (boc) {
            let intentDoc = null;
            if (requestId) {
                intentDoc = await getTonIntent(requestId);
                if (!intentDoc) return res.json({ success: false, error: 'Intent expired' });
                if (intentDoc.status !== 'pending') return res.json({ success: false, error: 'Intent already used' });
                if (intentDoc.userId !== String(req.tg.id)) return res.json({ success: false, error: 'Intent does not belong to you' });
                if (Date.now() > intentDoc.expiresAt) return res.json({ success: false, error: 'Intent expired' });
                const LEVELS = [0, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 10, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 2.0, 2.1, 2.2, 2.3, 2.4, 2.5, 2.6];
                const intent = { ...intentDoc, amountTon: LEVELS[target] || 0 };
                try { await verifyTonPayment(intent, boc); } catch (e) { return res.json({ success: false, error: e.message }); }
                await markTonIntentConfirmed(requestId);
            }
        }
        await updateCacheAndDb(req.tg.id, { level: target }, true);
        res.json({ success: true, user: { ...user, level: target } });
    } catch (e) { res.status(500).json({ success: false, error: 'Server error' }); }
});

app.post('/api/mining/claim', authMw, async (req, res) => {
    try {
        const user = await getUser(req.tg.id);
        if (!user) return res.json({ success: false, error: 'User not found' });

        const LEVELS_RATE = [5, 6, 7, 8, 16, 18, 20, 22, 44, 48, 52, 56, 112, 120, 128, 136, 272, 288, 304, 320, 640, 672, 704, 736, 1472, 1504];
        const lvl = parseInt(user.level || 0, 10);
        const rate = LEVELS_RATE[lvl] || LEVELS_RATE[0];
        const cooldown = config.APP_CONFIG.miningCooldown || 60 * 60 * 1000;
        const lastClaim = Number(user.lastMiningClaim || 0);
        const elapsed = Date.now() - lastClaim;

        if (elapsed < cooldown) {
            const left = cooldown - elapsed;
            return res.json({ success: false, error: `Wait ${Math.ceil(left / 60000)} min` });
        }
        const reward = rate;
        // v3: حساب القيم الجديدة أولاً
        const newBalance = (user.balance || 0) + reward;
        const newTotalEarned = (user.totalEarned || 0) + reward;
        const newLastMiningClaim = Date.now();
        await updateCacheAndDb(req.tg.id, {
            balance: newBalance,
            totalEarned: newTotalEarned,
            miningBalance: 0,
            lastMiningClaim: newLastMiningClaim,
            history: [...(user.history || []), { type: 'Mining Claim', amount: reward, date: newLastMiningClaim }]
        }, true);
        res.json({ success: true, reward, user: { ...user, balance: newBalance, totalEarned: newTotalEarned, miningBalance: 0, lastMiningClaim: newLastMiningClaim } });
    } catch (e) { res.status(500).json({ success: false, error: 'Server error' }); }
});

app.post('/api/withdraw/intent', authMw, async (req, res) => {
    try {
        const { amount, address, currency = 'DAR' } = req.body || {};
        const user = await getUser(req.tg.id);
        if (!user) return res.json({ success: false, error: 'User not found' });
        const cur = String(currency).toUpperCase();

        if (cur === 'USDT') {
            if ((user.level || 0) < 10) return res.json({ success: false, error: 'Reach Level 10 to withdraw USDT' });
            if (!amount || amount < 10) return res.json({ success: false, error: 'Minimum USDT is 10' });
            if (amount > (user.usdtBalance || 0)) return res.json({ success: false, error: 'Insufficient USDT' });
            if (db) {
                await db.collection(PENDING_WITHDRAWALS_COLLECTION).add({
                    userId: String(req.tg.id),
                    userName: user.firstName || 'User',
                    amount,
                    currency: 'USDT',
                    address: address || null,
                    status: 'pending',
                    createdAt: Date.now()
                });
            }
            // v3: حساب القيم الجديدة أولاً
            const newUsdtBalance = (user.usdtBalance || 0) - amount;
            const newTotalWithdrawn = (user.totalWithdrawn || 0) + amount;
            await updateCacheAndDb(req.tg.id, {
                usdtBalance: newUsdtBalance,
                totalWithdrawn: newTotalWithdrawn,
                history: [...(user.history || []), { type: 'USDT Withdrawal (Pending)', amount: -amount, date: Date.now() }]
            }, true);
            return res.json({ success: true, pending: true, user: { ...user, usdtBalance: newUsdtBalance, totalWithdrawn: newTotalWithdrawn } });
        }

        // v6: referral requirements per withdrawal count (1st→3, 2nd→13, 3rd→23, 4th+→Level 5)
        const wdReq = checkWithdrawRequirement(user);
        if (!wdReq.ok) {
            return res.json({ success: false, error: wdReq.error });
        }

        // v3: Mini App DAR withdrawal limits
        if (!amount || amount < config.APP_CONFIG.minWithdrawAmount) return res.json({ success: false, error: `Minimum ${config.APP_CONFIG.minWithdrawAmount}` });
        if (amount > 2000) return res.json({ success: false, error: 'Maximum 2000 DAR per withdrawal' });
        if (amount > (user.balance || 0)) return res.json({ success: false, error: 'Insufficient balance' });
        if (!/^0x[a-fA-F0-9]{40}$/.test(address || '')) return res.json({ success: false, error: 'Invalid address' });

        // v3: 12h cooldown for Mini App DAR withdrawals
        const cooldown = config.APP_CONFIG.withdrawCooldown || 12 * 60 * 60 * 1000;
        if (user.lastWithdrawAt && Date.now() - user.lastWithdrawAt < cooldown) {
            const left = cooldown - (Date.now() - user.lastWithdrawAt);
            const h = Math.floor(left / 3600000);
            const m = Math.floor((left % 3600000) / 60000);
            return res.json({ success: false, error: `Cooldown active. Wait ${h}h ${m}m` });
        }

        const payout = await sendPayout(address, amount);
        if (!payout.success) return res.json({ success: false, error: payout.error });
        const newCount = (user.withdrawCount || 0) + 1;
        // v3: حساب القيم الجديدة أولاً
        const newBalance = (user.balance || 0) - amount;
        const newTotalWithdrawn = (user.totalWithdrawn || 0) + amount;
        await updateCacheAndDb(req.tg.id, {
            balance: newBalance,
            lastWithdrawAt: Date.now(),
            walletAddress: address,
            withdrawCount: newCount,
            totalWithdrawn: newTotalWithdrawn,
            history: [...(user.history || []), { type: 'Withdrawal', amount: -amount, date: Date.now(), txHash: payout.txHash }]
        }, true);
        if (WITHDRAWAL_GROUP_ID) {
            const groupMsg = `🚨 <b>NEW WITHDRAWAL (Mini App)</b> 🚨\n━━━━━━━━━━━━━━━━━━━━\n👤 User: ${escapeHtml(user.firstName)}\n🆔 ID: <code>${req.tg.id}</code>\n💵 Amount: <b>${formatAmount(amount)}</b> (${formatUSD(amount)})\n💳 Wallet: <code>${address}</code>\n📊 Referrals: <b>${user.inviteCount}</b> | Withdraws: <b>${newCount}</b>\n🔗 <a href="https://bscscan.com/tx/${payout.txHash}">View on BscScan</a>\n✅ Status: Confirmed\n🤖 <b>Start Earning Now:</b> @DarNetworkAirdropbot`;
            bot.telegram.sendMessage(WITHDRAWAL_GROUP_ID, groupMsg, { parse_mode: 'HTML', disable_web_page_preview: true }).catch(() => {});
        }
        res.json({ success: true, user: { ...user, balance: newBalance, totalWithdrawn: newTotalWithdrawn }, txHash: payout.txHash });
    } catch (e) { res.status(500).json({ success: false, error: 'Server error' }); }
});

app.get('/api/withdrawals', authMw, async (req, res) => {
    try {
        const user = await getUser(req.tg.id);
        if (!user) return res.json({ success: false, error: 'User not found' });
        const items = (user.history || []).filter(h => h.type.includes('Withdrawal')).slice(-20).map(h => ({ amount: Math.abs(h.amount), status: h.txHash ? 'confirmed' : 'pending', createdAt: h.date }));
        res.json({ success: true, items });
    } catch (e) { res.status(500).json({ success: false, error: 'Server error' }); }
});

app.get('/api/referrals', authMw, async (req, res) => {
    try {
        if (!db) return res.json({ success: true, items: [] });
        const snap = await db.collection(USERS_COLLECTION).doc(req.tg.id).collection('referrals').get();
        const items = snap.docs.map(d => {
            const v = d.data() || {};
            return { username: v.username || 'user', active: !!v.active };
        });
        res.json({ success: true, items });
    } catch (e) { res.status(500).json({ success: false, error: 'Server error' }); }
});

app.post('/api/swap', authMw, async (req, res) => {
    try {
        const { amount, from = 'DAR', to = 'USDT' } = req.body || {};
        const user = await getUser(req.tg.id);
        if (!user) return res.json({ success: false, error: 'User not found' });
        const lvl = user.level || 0;
        if (lvl < 10) return res.json({ success: false, error: 'Reach Level 10 to unlock swap' });
        const amt = parseFloat(amount) || 0;
        if (amt <= 0) return res.json({ success: false, error: 'Invalid amount' });
        if (from === 'DAR' && to === 'USDT') {
            if (amt > (user.balance || 0)) return res.json({ success: false, error: 'Insufficient DAR' });
            const price = config.APP_CONFIG.tokenPrice || 0.217;
            const usdt = amt * price;
            // v3: حساب القيم الجديدة أولاً
            const newBalance = (user.balance || 0) - amt;
            const newUsdtBalance = (user.usdtBalance || 0) + usdt;
            await updateCacheAndDb(req.tg.id, { balance: newBalance, usdtBalance: newUsdtBalance }, true);
            res.json({ success: true, user: { ...user, balance: newBalance, usdtBalance: newUsdtBalance } });
        } else {
            res.json({ success: false, error: 'Unsupported pair' });
        }
    } catch (e) { res.status(500).json({ success: false, error: 'Server error' }); }
});

// ==========================================
// 12.1 REFERRAL CHALLENGE CLAIM (v4 — NEW)
// ==========================================
app.post('/api/referrals/challenge-claim', authMw, async (req, res) => {
    try {
        const { count } = req.body || {};
        const user = await getUser(req.tg.id);
        if (!user) return res.json({ success: false, error: 'User not found' });
        const challenges = [
            { count: 50,  reward: 25  },
            { count: 75,  reward: 50  },
            { count: 100, reward: 100 },
            { count: 250, reward: 300 }
        ];
        const ch = challenges.find(c => c.count === parseInt(count, 10));
        if (!ch) return res.json({ success: false, error: 'Invalid challenge' });
        if ((user.dailyReferrals || 0) < ch.count) return res.json({ success: false, error: 'Challenge not completed yet' });
        const claimed = new Set(user.claimedChallenges || []);
        if (claimed.has(ch.count)) return res.json({ success: false, error: 'Already claimed' });
        claimed.add(ch.count);
        const newUsdt = (user.usdtBalance || 0) + ch.reward;
        await updateCacheAndDb(req.tg.id, {
            usdtBalance: newUsdt,
            claimedChallenges: [...claimed],
            history: [...(user.history || []), { type: 'Daily Challenge Reward', amount: ch.reward, date: Date.now() }]
        }, true);
        res.json({ success: true, reward: ch.reward, user: { ...user, usdtBalance: newUsdt, claimedChallenges: [...claimed] } });
    } catch (e) { res.status(500).json({ success: false, error: 'Server error' }); }
});

// ==========================================
// 13. SERVER
// ==========================================
app.get('/', async (req, res) => {
    let totalUsers = 0;
    try {
        if (db) { const doc = await db.collection(STATS_COLLECTION).doc('counters').get(); totalUsers = doc.exists ? doc.data().totalUsers : 0; }
    } catch (e) {}
    res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>DAR Open Network Airdrop</title><style>body { font-family: 'Segoe UI', sans-serif; background-color: #0f172a; color: #fff; text-align: center; padding: 50px 20px; margin: 0; } .card { background: #1e293b; max-width: 500px; margin: auto; padding: 40px; border-radius: 16px; box-shadow: 0 10px 25px rgba(0,0,0,0.5); } h1 { color: #38bdf8; margin-bottom: 10px; } .status { color: #22c55e; font-weight: bold; font-size: 20px; margin: 20px 0; } .counter { font-size: 36px; font-weight: bold; color: #facc15; margin: 10px 0; } .btn { display: inline-block; margin-top: 30px; padding: 14px 28px; background-color: #0088cc; color: white; text-decoration: none; border-radius: 8px; font-size: 18px; font-weight: bold; transition: 0.3s; } .btn:hover { background-color: #006699; }</style></head><body><div class="card"><h1>🌐 DAR Open Network</h1><p>Official Airdrop Bot Dashboard</p><div class="status">🟢 System Status: Online</div><p>Total Registered Users:</p><div class="counter">${totalUsers}</div><a href="https://t.me/DarNetworkAirdropbot" class="btn">Launch Bot</a></div></body></html>`);
});

app.get('/health', (req, res) => res.status(200).send('OK'));
app.get('/app', (req, res) => { res.sendFile(path.join(__dirname, 'index.html')); });

app.listen(PORT, () => console.log(`🚀 Server on port ${PORT}`));
bot.launch().then(() => console.log('🤖 Bot Started'));

process.on('unhandledRejection', (err) => console.error('Unhandled:', err));
process.on('uncaughtException', (err) => console.error('Uncaught:', err));
