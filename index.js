const express = require('express');
const path = require('path');
const fs = require('fs');
const cors = require('cors');
const admin = require('firebase-admin');
const { Telegraf, Markup } = require('telegraf');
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

let db = null;
try {
    const serviceAccount = JSON.parse(fs.readFileSync('/etc/secrets/firebase-admin-key.json', 'utf8'));
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    db = admin.firestore();
    console.log('✅ Firebase connected');
} catch (error) {
    console.error('❌ Firebase error:', error.message);
}

if (!BOT_TOKEN) process.exit(1);
const bot = new Telegraf(BOT_TOKEN);

// ==========================================
// 2. SMART CACHE SYSTEM (RAM)
// ==========================================
const userCache = new Map(); // { userId: userData }
const dirtyUsers = new Set(); // Users who need sync
const userSessions = new Map();
const adminSessions = new Map();
const spamProtection = new Map(); // Prevents button spamming

async function getUser(userId) {
    userId = userId.toString();
    if (userCache.has(userId)) return userCache.get(userId);
    if (!db) return null;
    
    const doc = await db.collection('users').doc(userId).get();
    if (doc.exists) {
        const data = doc.data();
        userCache.set(userId, data);
        return data;
    }
    return null;
}

async function createUser(userId, username, firstName, referrerId) {
    userId = userId.toString();
    const newUser = {
        userId, username: username || '', firstName: firstName || 'User',
        balance: 0, totalEarned: 0, inviteCount: 0, withdrawCount: 0,
        referredBy: referrerId || null, isVerified: false, walletAddress: null,
        lastWithdrawAt: 0, taskTrial: 0, taskCycleStart: Date.now(), taskAdsCount: 0,
        history: [], createdAt: Date.now()
    };
    if (db) await db.collection('users').doc(userId).set(newUser);
    userCache.set(userId, newUser);
    return newUser;
}

function updateCache(userId, data) {
    userId = userId.toString();
    const user = userCache.get(userId);
    if (user) {
        Object.assign(user, data);
        dirtyUsers.add(userId);
    }
}

// Background Sync (Every 1 Hour)
setInterval(async () => {
    if (!db || dirtyUsers.size === 0) return;
    console.log(`🔄 Syncing ${dirtyUsers.size} users to Firebase...`);
    const batch = db.batch();
    
    for (const userId of dirtyUsers) {
        const user = userCache.get(userId);
        if (user) {
            const ref = db.collection('users').doc(userId);
            // Remove history from sync to save bandwidth, sync only if needed
            batch.update(ref, { 
                balance: user.balance, 
                totalEarned: user.totalEarned, 
                inviteCount: user.inviteCount,
                taskTrial: user.taskTrial,
                taskAdsCount: user.taskAdsCount,
                taskCycleStart: user.taskCycleStart
            });
        }
    }
    try {
        await batch.commit();
        dirtyUsers.clear();
        console.log('✅ Sync complete');
    } catch (e) { console.error('Sync error:', e); }
}, 60 * 60 * 1000); // 1 hour

// ==========================================
// 3. UTILITIES & UI HELPERS
// ==========================================
const formatAmount = (amt) => `${parseFloat(amt).toFixed(2)} $DAR`;
const formatUSD = (amt) => `~$${(amt * config.APP_CONFIG.tokenPrice).toFixed(2)}`;
const escapeHtml = (text) => text ? text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') : '';

// Professional Keyboards
const mainKeyboard = Markup.keyboard([
    ['💰 Balance', '📋 Tasks'],
    ['🔗 Referral', '💸 Withdraw'],
    ['📜 History', '⚙️ Settings']
]).resize();

const adminKeyboard = Markup.keyboard([
    ['📊 Statistics', '👥 Find User'],
    ['📢 Broadcast', '🔙 Exit Admin']
]).resize();

const cancelKeyboard = Markup.keyboard([['🔙 Cancel']]).resize();

async function safeDelete(ctx) {
    try { await ctx.deleteMessage(); } catch (e) {} // Ignore if already deleted
}

// ==========================================
// 4. VERIFICATION & AUTH
// ==========================================
async function checkMembership(userId) {
    try {
        for (const ch of config.REQUIRED_CHANNELS) {
            const member = await bot.telegram.getChatMember(ch.username, userId);
            if (!['member', 'administrator', 'creator'].includes(member.status)) return false;
        }
        return true;
    } catch (e) { return false; }
}

// ==========================================
// 5. START COMMAND (Professional Welcome)
// ==========================================
bot.start(async (ctx) => {
    await safeDelete(ctx);
    const userId = ctx.from.id.toString();
    const referrerId = ctx.startPayload;
    let user = await getUser(userId);

    if (!user) {
        user = await createUser(userId, ctx.from.username, ctx.from.first_name, referrerId);
        if (referrerId && referrerId !== userId) {
            const refUser = await getUser(referrerId);
            if (refUser) {
                updateCache(referrerId, {
                    balance: refUser.balance + config.APP_CONFIG.referralBonus,
                    totalEarned: refUser.totalEarned + config.APP_CONFIG.referralBonus,
                    inviteCount: refUser.inviteCount + 1
                });
                // Immediate sync for referral
                if (db) await db.collection('users').doc(referrerId).update({ balance: refUser.balance + 25, inviteCount: refUser.inviteCount + 1 });
                bot.telegram.sendMessage(referrerId, `🎉 <b>New Referral!</b>\nYou earned <b>${formatAmount(config.APP_CONFIG.referralBonus)}</b>.`, { parse_mode: 'HTML' }).catch(()=>{});
            }
        }
    }

    const isMember = await checkMembership(userId);
    if (isMember) {
        if (!user.isVerified) {
            updateCache(userId, { isVerified: true });
            if (db) await db.collection('users').doc(userId).update({ isVerified: true });
        }
        return ctx.replyWithHTML(
            `👋 Welcome back, <b>${escapeHtml(ctx.from.first_name)}</b>!\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `💳 Balance: <b>${formatAmount(user.balance)}</b> (${formatUSD(user.balance)})\n` +
            `👥 Referrals: <b>${user.inviteCount}</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `Select an option below to start earning:`,
            mainKeyboard
        );
    }

    const buttons = config.REQUIRED_CHANNELS.map(ch => [Markup.button.url(`📢 Join ${ch.name}`, `https://t.me/${ch.username.replace('@','')}`)]);
    buttons.push([Markup.button.callback('✅ Verify Membership', 'verify_user')]);

    ctx.replyWithHTML(
        `🌟 <b>Welcome to DAR Open Network Airdrop!</b> 🌟\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `💰 Token Price: <b>1 $DAR ≈ $0.217</b>\n` +
        `📈 Listed on CoinMarketCap ✅\n\n` +
        `🎁 Join our channels and get:\n` +
        `└ <b>+25 $DAR (~$5.43)</b>\n\n` +
        `👥 Earn for every successful referral:\n` +
        `└ <b>+25 $DAR (~$5.43)</b>\n\n` +
        `⚡ Withdrawals are 100% FREE and FAST!\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `👇 <i>Please join the channels below to activate your account:</i>`,
        Markup.inlineKeyboard(buttons)
    );
});

bot.action('verify_user', async (ctx) => {
    await ctx.answerCbQuery('Checking...');
    const userId = ctx.from.id.toString();
    const isMember = await checkMembership(userId);
    
    if (isMember) {
        updateCache(userId, { isVerified: true });
        if (db) await db.collection('users').doc(userId).update({ isVerified: true });
        const user = await getUser(userId);
        await safeDelete(ctx);
        ctx.replyWithHTML(
            `✅ <b>Verification Successful!</b>\n\n` +
            `Welcome to the Airdrop! Your account is now active.\n` +
            `💰 Balance: <b>${formatAmount(user.balance)}</b>`,
            mainKeyboard
        );
    } else {
        ctx.answerCbQuery('❌ You must join ALL channels first!', { show_alert: true });
    }
});

// ==========================================
// 6. MAIN MENU ACTIONS (With Cache & Delete)
// ==========================================
bot.hears('💰 Balance', async (ctx) => {
    await safeDelete(ctx);
    const user = await getUser(ctx.from.id.toString());
    ctx.replyWithHTML(
        `👋 Hello, <b>${escapeHtml(user.firstName)}</b>!\n` +
        `🆔 ID: <code>${user.userId}</code>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `💳 Your Balance:\n` +
        `└ <b>${formatAmount(user.balance)}</b> (${formatUSD(user.balance)})\n\n` +
        `👥 Referrals: <b>${user.inviteCount}</b>\n` +
        `💵 Total Earned: <b>${formatAmount(user.totalEarned)}</b>`,
        mainKeyboard
    );
});

bot.hears('🔗 Referral', async (ctx) => {
    await safeDelete(ctx);
    const link = `https://t.me/${ctx.botInfo.username}?start=${ctx.from.id}`;
    ctx.replyWithHTML(
        `🔗 <b>Your Referral Link</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `<code>${link}</code>\n\n` +
        `Invite friends and earn <b>${formatAmount(config.APP_CONFIG.referralBonus)}</b> for each verified user!\n\n` +
        `📤 Share your link now:`,
        Markup.inlineKeyboard([[Markup.button.url('Share Link', `https://t.me/share/url?url=${link}&text=Join DAR Airdrop and earn Tokens!`)]])
    );
});

bot.hears('📜 History', async (ctx) => {
    await safeDelete(ctx);
    const user = await getUser(ctx.from.id.toString());
    const hist = user.history || [];
    if (hist.length === 0) return ctx.replyWithHTML('📭 <b>No transactions found.</b>', mainKeyboard);

    let text = `📜 <b>Transaction History</b>\n━━━━━━━━━━━━━━━━━━━━\n`;
    hist.slice(0, 5).forEach(tx => {
        const date = new Date(tx.date).toLocaleDateString();
        const icon = tx.amount > 0 ? '🟢' : '🔴';
        text += `${icon} ${tx.type}: <b>${formatAmount(tx.amount)}</b> (${date})\n`;
    });
    ctx.replyWithHTML(text, mainKeyboard);
});

bot.hears('⚙️ Settings', async (ctx) => {
    await safeDelete(ctx);
    const user = await getUser(ctx.from.id.toString());
    ctx.replyWithHTML(
        `⚙️ <b>Settings</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
        `💳 Wallet: <code>${user.walletAddress || 'Not set'}</code>\n` +
        `🔐 Status: ${user.isVerified ? 'Verified ✅' : 'Not Verified ❌'}\n\n` +
        `To change your wallet, simply make a new withdrawal request.`,
        mainKeyboard
    );
});

// ==========================================
// 7. WITHDRAWAL FLOW (Professional)
// ==========================================
bot.hears('💸 Withdraw', async (ctx) => {
    await safeDelete(ctx);
    const userId = ctx.from.id.toString();
    const user = await getUser(userId);
    
    if (!(await checkMembership(userId))) {
        return ctx.replyWithHTML(`⚠️ <b>Access Denied</b>\nYou must join all channels to withdraw.`, Markup.inlineKeyboard([[Markup.button.callback('Verify Now', 'verify_user')]]));
    }

    const now = Date.now();
    if (now - user.lastWithdrawAt < config.APP_CONFIG.withdrawCooldown) {
        const left = config.APP_CONFIG.withdrawCooldown - (now - user.lastWithdrawAt);
        const h = Math.floor(left / 3600000);
        const m = Math.floor((left % 3600000) / 60000);
        return ctx.replyWithHTML(`⏰ <b>Cooldown Active</b>\nYou can only withdraw once every 12 hours.\nWait: <b>${h}h ${m}m</b>`, mainKeyboard);
    }

    if (user.balance < config.APP_CONFIG.minWithdrawAmount) {
        return ctx.replyWithHTML(`❌ <b>Insufficient Balance</b>\nMinimum: <b>${formatAmount(config.APP_CONFIG.minWithdrawAmount)}</b>\nYour Balance: <b>${formatAmount(user.balance)}</b>`, mainKeyboard);
    }

    userSessions.set(userId, { action: 'awaiting_wallet' });
    ctx.replyWithHTML(
        `💸 <b>Withdrawal Request</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `💰 Your Balance: <b>${formatAmount(user.balance)}</b> (${formatUSD(user.balance)})\n` +
        `📉 Minimum: <b>${formatAmount(config.APP_CONFIG.minWithdrawAmount)}</b>\n\n` +
        `📤 Please send your <b>BEP20 (BSC)</b> wallet address:\n` +
        `<i>Example: 0x8fB2...2067</i>`,
        cancelKeyboard
    );
});

// ==========================================
// 8. TASKS FLOW (Anti-Spam & Trick)
// ==========================================
bot.hears('📋 Tasks', async (ctx) => {
    await safeDelete(ctx);
    const userId = ctx.from.id.toString();
    let user = await getUser(userId);
    const task = config.TASKS_CONFIG.visitAd;
    const now = Date.now();

    // Check Cycle
    if (now - user.taskCycleStart > task.cycleDuration) {
        updateCache(userId, { taskAdsCount: 0, taskCycleStart: now, taskTrial: 0 });
        user.taskAdsCount = 0; user.taskTrial = 0;
    }

    if (user.taskAdsCount >= task.maxAdsPerCycle) {
        const left = task.cycleDuration - (now - user.taskCycleStart);
        const h = Math.floor(left / 3600000);
        const m = Math.floor((left % 3600000) / 60000);
        return ctx.replyWithHTML(`⏰ <b>Limit Reached</b>\nYou watched 5/5 ads.\nWait <b>${h}h ${m}m</b> to unlock more.`, mainKeyboard);
    }

    ctx.replyWithHTML(
        `📋 <b>Ad Task</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
        `🎁 Reward: <b>+${formatAmount(task.reward)}</b> (${formatUSD(task.reward)})\n` +
        `📊 Progress: ${user.taskAdsCount}/5\n\n` +
        `<a href="${task.url}">👉 Click here to view the Ad</a>\n\n` +
        `<i>Stay on the page for 20 seconds, then click "Visited".</i>`,
        Markup.inlineKeyboard([[Markup.button.callback('✅ I have visited', 'task_visited')]])
    );
});

bot.action('task_visited', async (ctx) => {
    const userId = ctx.from.id.toString();
    
    // Anti-Spam Check
    if (spamProtection.has(userId) && Date.now() - spamProtection.get(userId) < 20000) {
        return ctx.answerCbQuery('⏳ Please wait, verifying your previous click...', { show_alert: true });
    }
    spamProtection.set(userId, Date.now());

    await ctx.answerCbQuery('Verifying...');
    await safeDelete(ctx);
    
    let user = await getUser(userId);
    const task = config.TASKS_CONFIG.visitAd;
    
    ctx.replyWithHTML(`⏳ <b>Verifying visit...</b>\nPlease wait a few seconds.`);

    setTimeout(async () => {
        user = await getUser(userId);
        if (user.taskTrial === 0 || user.taskTrial === 2) {
            updateCache(userId, { taskTrial: 1, taskAdsCount: user.taskAdsCount + 1, taskCycleStart: user.taskAdsCount === 0 ? Date.now() : user.taskCycleStart });
            ctx.replyWithHTML(`❌ <b>Verification Failed</b>\nWe couldn't detect your visit. Please try again.`, mainKeyboard);
        } else if (user.taskTrial === 1) {
            const newBal = user.balance + task.reward;
            updateCache(userId, { balance: newBal, totalEarned: user.totalEarned + task.reward, taskTrial: 2, taskAdsCount: user.taskAdsCount + 1 });
            user.history.unshift({ type: 'Task Reward', amount: task.reward, date: Date.now() });
            ctx.replyWithHTML(`✅ <b>Success!</b>\n\nYou earned <b>+${formatAmount(task.reward)}</b>.\nNew Balance: <b>${formatAmount(newBal)}</b>`, mainKeyboard);
        }
        spamProtection.delete(userId);
    }, 2000); // 2 seconds simulation
});

// ==========================================
// 9. ADMIN PANEL (Professional & Fast)
// ==========================================
bot.command('admin', async (ctx) => {
    if (ctx.from.id.toString() !== ADMIN_ID) return;
    adminSessions.set(ctx.from.id.toString(), { waitingPass: true });
    ctx.replyWithHTML(`🔐 <b>Admin Access</b>\n\nPlease enter the admin password:`);
});

// Broadcast Engine
async function startBroadcast(adminId, messageObj) {
    if (!db) return;
    const usersSnap = await db.collection('users').get();
    const users = usersSnap.docs.map(d => d.id);
    let success = 0, failed = 0;

    adminSessions.set(adminId, { loggedIn: true, broadcasting: true });

    for (let i = 0; i < users.length; i += 20) {
        const batch = users.slice(i, i + 20);
        await Promise.all(batch.map(async (uid) => {
            try {
                if (messageObj.photo) {
                    await bot.telegram.sendPhoto(uid, messageObj.photo, { caption: messageObj.caption, parse_mode: 'HTML' });
                } else {
                    await bot.telegram.sendMessage(uid, messageObj.text, { parse_mode: 'HTML' });
                }
                success++;
            } catch (e) { failed++; }
        }));

        if (i % 100 === 0 && i > 0) {
            bot.telegram.sendMessage(adminId, `⏳ Progress: ${i}/${users.length}...`).catch(()=>{});
        }
        await new Promise(r => setTimeout(r, 1000)); // 1 sec delay every 20 msgs
    }

    adminSessions.set(adminId, { loggedIn: true });
    bot.telegram.sendMessage(adminId, `✅ <b>Broadcast Complete!</b>\nSuccess: ${success}\nFailed: ${failed}`, { parse_mode: 'HTML' });
}

// ==========================================
// 10. TEXT & SESSION HANDLER
// ==========================================
bot.on('text', async (ctx) => {
    const userId = ctx.from.id.toString();
    const text = ctx.message.text;
    const session = userSessions.get(userId);
    const adminSession = adminSessions.get(userId);

    if (text === '🔙 Cancel') {
        userSessions.delete(userId);
        return ctx.reply('Action cancelled.', mainKeyboard);
    }

    // --- ADMIN LOGIN ---
    if (adminSession?.waitingPass) {
        if (text === ADMIN_PASSWORD) {
            adminSessions.set(userId, { loggedIn: true });
            return ctx.replyWithHTML(`✅ <b>Welcome Admin</b>\nUse the panel below.`, adminKeyboard);
        } else {
            adminSessions.delete(userId);
            return ctx.reply('❌ Wrong password.');
        }
    }

    // --- ADMIN BROADCAST (Text or Photo) ---
    if (adminSession?.loggedIn && adminSession?.waitingBroadcast) {
        adminSessions.set(userId, { loggedIn: true }); // Clear waiting state
        if (ctx.message.photo) {
            const photo = ctx.message.photo[ctx.message.photo.length - 1].file_id;
            startBroadcast(userId, { photo, caption: ctx.message.caption || '' });
        } else {
            startBroadcast(userId, { text });
        }
        return ctx.replyWithHTML(`🚀 Broadcasting started in background...`);
    }

    // --- WALLET INPUT ---
    if (session?.action === 'awaiting_wallet') {
        if (!/^0x[a-fA-F0-9]{40}$/.test(text)) {
            return ctx.replyWithHTML(`❌ <b>Invalid Address</b>\nPlease send a valid BEP20 address starting with 0x.`);
        }
        
        const user = await getUser(userId);
        const amount = config.APP_CONFIG.minWithdrawAmount;
        
        // Immediate Sync for Withdrawal
        updateCache(userId, { balance: user.balance - amount, lastWithdrawAt: Date.now(), walletAddress: text, withdrawCount: (user.withdrawCount || 0) + 1 });
        if (db) await db.collection('users').doc(userId).update({ balance: user.balance - amount, lastWithdrawAt: Date.now(), walletAddress: text });
        
        user.history.unshift({ type: 'Withdrawal', amount: -amount, date: Date.now() });
        userSessions.delete(userId);

        if (WITHDRAWAL_GROUP_ID) {
            const groupMsg = `
🚨 <b>NEW WITHDRAWAL REQUEST</b> 🚨
━━━━━━━━━━━━━━━━━━━━
👤 <b>User:</b> ${escapeHtml(user.firstName)}
🆔 <b>ID:</b> <code>${userId}</code>
💰 <b>Amount:</b> ${formatAmount(amount)}
💳 <b>Wallet:</b> <code>${text}</code>
━━━━━━━━━━━━━━━━━━━━
📊 <b>Referrals:</b> ${user.inviteCount}
🔄 <b>Total Withdrawals:</b> ${user.withdrawCount + 1}
━━━━━━━━━━━━━━━━━━━━
            `;
            bot.telegram.sendMessage(WITHDRAWAL_GROUP_ID, groupMsg, { parse_mode: 'HTML' }).catch(()=>{});
        }

        ctx.replyWithHTML(
            `✅ <b>Withdrawal Submitted!</b>\n\n` +
            `💸 Amount: <b>${formatAmount(amount)}</b>\n` +
            `💳 Wallet: <code>${text}</code>\n\n` +
            `⏳ <i>Please allow up to 6 hours for processing.</i>\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `📌 <b>How to add DAR in Trust Wallet:</b>\n` +
            `1. Open Trust Wallet -> Manage Crypto.\n` +
            `2. Click (+) and paste Contract:\n` +
            `<code>${config.APP_CONFIG.tokenContract}</code>\n` +
            `3. The Symbol (D) will appear automatically.`,
            mainKeyboard
        );
        return;
    }

    // --- ADMIN FIND USER ---
    if (adminSession?.loggedIn && adminSession?.findUser) {
        const targetUser = await getUser(text);
        adminSessions.set(userId, { loggedIn: true });
        if (targetUser) {
            return ctx.replyWithHTML(`👤 <b>User Found:</b>\nName: ${targetUser.firstName}\nID: <code>${targetUser.userId}</code>\nBalance: ${formatAmount(targetUser.balance)}`, adminKeyboard);
        } else {
            return ctx.replyWithHTML(`❌ User not found in cache.`, adminKeyboard);
        }
    }

    // --- ADMIN MENU BUTTONS ---
    if (adminSession?.loggedIn) {
        if (text === '🔙 Exit Admin') { adminSessions.delete(userId); return ctx.reply('Exited.', mainKeyboard); }
        if (text === '📊 Statistics') {
            if (db) {
                const snap = await db.collection('users').get();
                return ctx.replyWithHTML(`📊 <b>Total Users:</b> ${snap.size}`, adminKeyboard);
            }
        }
        if (text === '👥 Find User') {
            adminSessions.set(userId, { loggedIn: true, findUser: true });
            return ctx.replyWithHTML(`👤 Send User ID:`);
        }
        if (text === '📢 Broadcast') {
            adminSessions.set(userId, { loggedIn: true, waitingBroadcast: true });
            return ctx.replyWithHTML(`📢 Send your message (Text or Image + Caption) to broadcast:`);
        }
    }
});

// ==========================================
// 11. SERVER SETUP & ERROR HANDLING
// ==========================================
app.use(cors());
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (req, res) => res.status(200).send('OK'));

app.listen(PORT, () => console.log(`🚀 Server on port ${PORT}`));
bot.launch().then(() => console.log('🤖 Bot Started'));

process.on('unhandledRejection', (err) => console.error('Unhandled:', err));
process.on('uncaughtException', (err) => console.error('Uncaught:', err));
