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
// 2. SMART CACHE & UTILS
// ==========================================
const userCache = new Map();
const userSessions = new Map();
const adminSessions = new Map();
const spamProtection = new Map();
const lastBotMessage = new Map(); 
const verifyingUsers = new Set(); 

const formatAmount = (amt) => `${parseFloat(amt).toFixed(2)} $DAR`;
const formatUSD = (amt) => `~$${(amt * config.APP_CONFIG.tokenPrice).toFixed(2)}`;
const escapeHtml = (text) => text ? text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') : '';

// Keyboards
const mainKeyboard = Markup.keyboard([
    ['💰 Balance', '📋 Tasks'],
    ['🔗 Referral', '💸 Withdraw'],
    ['📜 History', '⚙️ Settings']
]).resize();

const tasksKeyboard = Markup.keyboard([
    ['👁️ Visit Ad', '🔙 Back to Menu']
]).resize();

const verifyVisitKeyboard = Markup.keyboard([
    ['✅ Verify Visit'],
    ['🔙 Back to Menu']
]).resize();

const settingsKeyboard = Markup.keyboard([
    ['💾 Save/Change Wallet', '🔙 Back to Menu']
]).resize();

const backKeyboard = Markup.keyboard([
    ['🔙 Back to Menu']
]).resize();

const withdrawKeyboard = Markup.keyboard([
    ['🔙 Cancel']
]).resize();

const adminKeyboard = Markup.keyboard([
    ['📊 Statistics', '👥 Find User'],
    ['💵 Add Balance', '📢 Broadcast'],
    ['🔙 Exit Admin']
]).resize();

const verifyKeyboard = Markup.keyboard([
    ['✅ Verify Membership'],
    ['🔙 Back to Menu']
]).resize();

// Utils
async function sendTracked(chatId, text, keyboard) {
    const key = chatId.toString();
    const old = lastBotMessage.get(key);
    if (old) {
        bot.telegram.deleteMessage(chatId, old).catch(() => {});
    }
    const msg = await bot.telegram.sendMessage(chatId, text, {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...(keyboard || {})
    });
    lastBotMessage.set(key, msg.message_id);
    return msg;
}

const smartSend = (ctx, text, keyboard) => sendTracked(ctx.chat.id, text, keyboard);

async function cleanUserMsg(ctx) {
    try { await ctx.deleteMessage(); } catch (e) {}
}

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

async function updateCacheAndDb(userId, data, immediate = false) {
    userId = userId.toString();
    const user = userCache.get(userId);
    if (user) Object.assign(user, data);
    if (db && immediate) {
        await db.collection('users').doc(userId).update(data);
    }
}

async function getMissingChannels(userId) {
    const missing = [];
    for (const ch of config.REQUIRED_CHANNELS) {
        try {
            const member = await bot.telegram.getChatMember(ch.username, Number(userId));
            if (!['member', 'administrator', 'creator'].includes(member.status)) {
                missing.push(ch);
            }
        } catch (e) { 
            console.error(`Channel check failed for ${ch.username}:`, e.message);
            missing.push(ch); 
        }
    }
    return missing;
}

async function getVerificationMessage(userId, firstName) {
    const missing = await getMissingChannels(userId);
    
    if (missing.length === 0) return null;

    let channelList = '';
    config.REQUIRED_CHANNELS.forEach(ch => {
        const isMissing = missing.find(m => m.username === ch.username);
        const icon = isMissing ? '❌' : '✅';
        const link = `https://t.me/${ch.username.replace('@','')}`;
        channelList += `${icon} <a href="${link}">${ch.name}</a>\n`;
    });

    return `🚀 <b>Welcome to DAR Open Network Airdrop!</b> 🚀\n` +
           `━━━━━━━━━━━━━━━━━━━━\n` +
           `💰 Token Price: <b>1 $DAR ≈ $0.217</b>\n` +
           `📈 Listed on CoinMarketCap ✅\n\n` +
           `🎁 Join our channels and get:\n` +
           `└ <b>+25 $DAR (${formatUSD(25)})</b>\n\n` +
           `👥 Earn for every successful referral:\n` +
           `└ <b>+25 $DAR (${formatUSD(25)})</b>\n\n` +
           `⚡ Withdrawals are 100% FREE and FAST!\n` +
           `━━━━━━━━━━━━━━━━━━━━\n` +
           `⚠️ <b>Please join these channels to activate:</b>\n\n` +
           `${channelList}\n` +
           `<i>After joining, click "✅ Verify Membership" below.</i>`;
}

async function completeVerification(ctx, userId) {
    const cur = await getUser(userId);
    
    if (cur.isVerified) {
        await cleanUserMsg(ctx);
        return smartSend(ctx, 
            `👋 Welcome back, <b>${escapeHtml(ctx.from.first_name)}</b>!\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `💳 Balance: <b>${formatAmount(cur.balance)}</b> (${formatUSD(cur.balance)})\n` +
            `👥 Referrals: <b>${cur.inviteCount}</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `Select an option below:`,
            mainKeyboard
        );
    }

    const newBalance = cur.balance + 25;
    await updateCacheAndDb(userId, {
        isVerified: true,
        balance: newBalance,
        totalEarned: cur.totalEarned + 25,
        history: [...(cur.history || []), { type: 'Join Bonus', amount: 25, date: Date.now() }]
    }, true);

    if (cur.referredBy && !cur.referralRewarded) {
        const refUser = await getUser(cur.referredBy);
        if (refUser) {
            await updateCacheAndDb(cur.referredBy, {
                balance: refUser.balance + config.APP_CONFIG.referralBonus,
                totalEarned: refUser.totalEarned + config.APP_CONFIG.referralBonus,
                inviteCount: refUser.inviteCount + 1,
                history: [...(refUser.history || []), { type: 'Referral Bonus', amount: config.APP_CONFIG.referralBonus, date: Date.now() }]
            }, true);
            
            await updateCacheAndDb(userId, { referralRewarded: true }, true);
            
            bot.telegram.sendMessage(cur.referredBy, `🎉 <b>New Referral!</b>\nYou earned <b>${formatAmount(config.APP_CONFIG.referralBonus)}</b> (${formatUSD(config.APP_CONFIG.referralBonus)}).`, { parse_mode: 'HTML' }).catch(()=>{});
        }
    }

    await cleanUserMsg(ctx);
    await smartSend(ctx, 
        `👋 Welcome <b>${escapeHtml(ctx.from.first_name)}</b>!\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `✅ Your account is now verified.\n` +
        `🎁 <b>+25 $DAR Join Bonus added!</b>\n` +
        `💳 Balance: <b>${formatAmount(newBalance)}</b> (${formatUSD(newBalance)})\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `Select an option below:`,
        mainKeyboard
    );
}

// ==========================================
// 3. SECURITY MIDDLEWARE (THE SHIELD)
// ==========================================
bot.use(async (ctx, next) => {
    if (!ctx.from || ctx.chat?.type !== 'private') return next();
    
    const id = ctx.from.id.toString();
    const text = ctx.message?.text || '';
    
    if (id === ADMIN_ID || text.startsWith('/start')) return next();

    const user = await getUser(id);
    
    if (!user) {
        return smartSend(ctx, 'Please send /start first.', mainKeyboard);
    }

    if (!user.isVerified) {
        if (text === '✅ Verify Membership') return next();
        
        if (text === '🔙 Back to Menu') {
            await cleanUserMsg(ctx);
            const msg = await getVerificationMessage(id, ctx.from.first_name);
            return msg ? smartSend(ctx, msg, verifyKeyboard) : completeVerification(ctx, id);
        }

        await cleanUserMsg(ctx);
        const msg = await getVerificationMessage(id, ctx.from.first_name);
        return msg ? smartSend(ctx, msg, verifyKeyboard) : completeVerification(ctx, id);
    }

    // Clear sessions if user clicks a main menu button
    const menuButtons = ['💰 Balance', '📋 Tasks', '🔗 Referral', '💸 Withdraw', '📜 History', '⚙️ Settings', '🔙 Back to Menu'];
    if (menuButtons.includes(text)) {
        userSessions.delete(id);
    }

    return next();
});

// ==========================================
// 4. START COMMAND & VERIFY ACTION
// ==========================================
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
            lastWithdrawAt: 0, taskTrial: 0, taskCycleStart: Date.now(), taskAdsCount: 0,
            visitStartedAt: 0, // NEW: Track ad visit time
            history: [], createdAt: Date.now(), referralRewarded: false
        };
        if (db) await db.collection('users').doc(userId).set(user);
        userCache.set(userId, user);
        
        if (db) await db.collection('stats').doc('counters').set({ totalUsers: admin.firestore.FieldValue.increment(1) }, { merge: true });
        
        if (ADMIN_ID) {
            bot.telegram.sendMessage(ADMIN_ID, `👤 <b>New User:</b> ${escapeHtml(ctx.from.first_name)} (@${ctx.from.username || 'None'})\nID: <code>${userId}</code>`, { parse_mode: 'HTML' }).catch(()=>{});
        }
    }

    const verifyMsg = await getVerificationMessage(userId, ctx.from.first_name);
    
    if (!verifyMsg) {
        await completeVerification(ctx, userId);
        return;
    }

    smartSend(ctx, verifyMsg, verifyKeyboard);
});

bot.hears('✅ Verify Membership', async (ctx) => {
    const userId = ctx.from.id.toString();
    
    if (verifyingUsers.has(userId)) {
        return ctx.reply('⏳ Please wait...');
    }
    verifyingUsers.add(userId);

    await cleanUserMsg(ctx);
    await smartSend(ctx, '⏳ Checking...', backKeyboard);
    
    try {
        const missing = await getMissingChannels(userId);
        
        if (missing.length > 0) {
            const verifyMsg = await getVerificationMessage(userId, ctx.from.first_name);
            smartSend(ctx, `⚠️ You still need to join the missing channels.\n\n${verifyMsg}`, verifyKeyboard);
        } else {
            await completeVerification(ctx, userId);
        }
    } catch (e) {
        console.error('Verify error:', e);
        smartSend(ctx, '⚠️ Error verifying, please try again.', verifyKeyboard);
    } finally {
        verifyingUsers.delete(userId);
    }
});

// ==========================================
// 5. MENU HANDLERS
// ==========================================
bot.hears('💰 Balance', async (ctx) => {
    await cleanUserMsg(ctx);
    const user = await getUser(ctx.from.id.toString());
    smartSend(ctx, 
        `👋 Hello, <b>${escapeHtml(user.firstName)}</b>!\n` +
        `🆔 ID: <code>${user.userId}</code>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `💳 Balance: <b>${formatAmount(user.balance)}</b> (${formatUSD(user.balance)})\n` +
        `💵 Total Earned: <b>${formatAmount(user.totalEarned)}</b>\n` +
        `👥 Referrals: <b>${user.inviteCount}</b>`,
        mainKeyboard
    );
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
    smartSend(ctx, 
        `🔗 <b>Your Referral Link</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
        `<code>${link}</code>\n\n` +
        `Earn <b>${formatAmount(config.APP_CONFIG.referralBonus)}</b> (${formatUSD(config.APP_CONFIG.referralBonus)}) for each verified user!`,
        backKeyboard
    );
});

bot.hears('⚙️ Settings', async (ctx) => {
    await cleanUserMsg(ctx);
    const user = await getUser(ctx.from.id.toString());
    smartSend(ctx, 
        `⚙️ <b>Settings</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
        `💳 Current Wallet:\n<code>${user.walletAddress || 'Not set'}</code>\n\n` +
        `🔐 Status: ${user.isVerified ? 'Verified ✅' : 'Not Verified ❌'}`,
        settingsKeyboard
    );
});

bot.hears('💾 Save/Change Wallet', async (ctx) => {
    await cleanUserMsg(ctx);
    userSessions.set(ctx.from.id.toString(), { action: 'awaiting_wallet_update' });
    smartSend(ctx, `💳 Please send your new BEP20 (BSC) wallet address:`, backKeyboard);
});

// ==========================================
// 6. WITHDRAWAL
// ==========================================
bot.hears('💸 Withdraw', async (ctx) => {
    await cleanUserMsg(ctx);
    const userId = ctx.from.id.toString();
    const user = await getUser(userId);
    
    const missing = await getMissingChannels(userId);
    if (missing.length > 0) {
        return smartSend(ctx, `⚠️ <b>Access Denied</b>\nYou must join all channels to withdraw.`, verifyKeyboard);
    }

    const now = Date.now();
    if (now - user.lastWithdrawAt < config.APP_CONFIG.withdrawCooldown) {
        const left = config.APP_CONFIG.withdrawCooldown - (now - user.lastWithdrawAt);
        return smartSend(ctx, `⏰ <b>Cooldown Active</b>\nWait <b>${Math.floor(left/3600000)}h ${Math.floor((left%3600000)/60000)}m</b>`, mainKeyboard);
    }

    if (user.balance < config.APP_CONFIG.minWithdrawAmount) {
        return smartSend(ctx, `❌ <b>Insufficient Balance</b>\nMinimum: <b>${formatAmount(config.APP_CONFIG.minWithdrawAmount)}</b>\nYour Balance: <b>${formatAmount(user.balance)}</b>`, mainKeyboard);
    }

    userSessions.set(userId, { action: 'awaiting_amount' });
    smartSend(ctx, 
        `💸 <b>Withdrawal Request</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
        `💳 Your Balance: <b>${formatAmount(user.balance)}</b> (${formatUSD(user.balance)})\n` +
        `📉 Minimum: <b>${formatAmount(config.APP_CONFIG.minWithdrawAmount)}</b>\n\n` +
        `✏️ Please enter the <b>amount of $DAR</b> you want to withdraw:`,
        withdrawKeyboard
    );
});

// ==========================================
// 7. TASKS (SECURE LOGIC)
// ==========================================
bot.hears('📋 Tasks', async (ctx) => {
    await cleanUserMsg(ctx);
    const userId = ctx.from.id.toString();
    let user = await getUser(userId);
    const task = config.TASKS_CONFIG.visitAd;
    const now = Date.now();

    if (now - user.taskCycleStart > task.cycleDuration) {
        await updateCacheAndDb(userId, { taskAdsCount: 0, taskCycleStart: now, taskTrial: 0 }, true);
        user.taskAdsCount = 0; user.taskTrial = 0;
    }

    if (user.taskAdsCount >= task.maxAdsPerCycle) {
        const left = task.cycleDuration - (now - user.taskCycleStart);
        return smartSend(ctx, `⏰ <b>Limit Reached</b>\nWait <b>${Math.floor(left/3600000)}h ${Math.floor((left%3600000)/60000)}m</b>`, tasksKeyboard);
    }

    smartSend(ctx, 
        `📋 <b>Ad Task</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
        `🎁 Reward: <b>+${formatAmount(task.reward)}</b> (${formatUSD(task.reward)})\n` +
        `📊 Progress: ${user.taskAdsCount}/5\n\n` +
        `Click "👁️ Visit Ad" below to view the ad.\n` +
        `<i>Stay for 20 seconds, then return and click "Verify Visit".</i>`,
        tasksKeyboard
    );
});

bot.hears('👁️ Visit Ad', async (ctx) => {
    const userId = ctx.from.id.toString();
    const user = await getUser(userId);
    const task = config.TASKS_CONFIG.visitAd;
    
    if (user.taskAdsCount >= task.maxAdsPerCycle) {
        return smartSend(ctx, `⏰ <b>Limit Reached</b>`, tasksKeyboard);
    }

    // Save the time user clicked on the ad
    await updateCacheAndDb(userId, { visitStartedAt: Date.now() }, true);

    await cleanUserMsg(ctx);
    smartSend(ctx, 
        `🔗 <a href="${task.url}">Click here to visit the ad</a>\n\n` +
        `⏳ Wait 20 seconds, then click "Verify Visit" in the menu below.`,
        verifyVisitKeyboard
    );
});

bot.hears('✅ Verify Visit', async (ctx) => {
    const userId = ctx.from.id.toString();
    await cleanUserMsg(ctx);
    
    let user = await getUser(userId);
    const task = config.TASKS_CONFIG.visitAd;
    const now = Date.now();

    // 1. Check Limit
    if (user.taskAdsCount >= task.maxAdsPerCycle) {
        return smartSend(ctx, `⏰ <b>Limit Reached</b>\nWait for the cooldown.`, tasksKeyboard);
    }

    // 2. Check if they actually clicked "Visit Ad" and waited 20s
    const elapsed = now - (user.visitStartedAt || 0);
    if (!user.visitStartedAt || elapsed < 20000) {
        return smartSend(ctx, `⏳ <b>Wait!</b>\nYou must open the ad first and stay for 20 seconds.\n\nClick "👁️ Visit Ad" to start.`, tasksKeyboard);
    }

    // 3. Trick Logic (Fail first time, succeed second time)
    if (user.taskTrial === 0 || user.taskTrial === 2) {
        // First attempt fails
        await updateCacheAndDb(userId, { 
            taskTrial: 1, 
            taskAdsCount: user.taskAdsCount + 1, 
            visitStartedAt: 0 
        }, true);
        smartSend(ctx, `❌ <b>Verification Failed</b>\n\nWe couldn't detect your visit. Please make sure to actually visit the link and stay on the page for 20 seconds.\n\nClick "👁️ Visit Ad" to try again.`, tasksKeyboard);
    } else if (user.taskTrial === 1) {
        // Second attempt succeeds
        const newBal = user.balance + task.reward;
        await updateCacheAndDb(userId, { 
            balance: newBal, 
            totalEarned: user.totalEarned + task.reward, 
            taskTrial: 2, 
            taskAdsCount: user.taskAdsCount + 1,
            visitStartedAt: 0,
            history: [...(user.history || []), { type: 'Task Reward', amount: task.reward, date: Date.now() }].slice(-50)
        }, true);
        smartSend(ctx, `✅ <b>Success!</b>\n\nYou earned <b>+${formatAmount(task.reward)}</b> (${formatUSD(task.reward)}).\nNew Balance: <b>${formatAmount(newBal)}</b>`, tasksKeyboard);
    }
});

// ==========================================
// 8. BACK TO MENU (RESTORED)
// ==========================================
bot.hears('🔙 Back to Menu', async (ctx) => {
    await cleanUserMsg(ctx);
    const user = await getUser(ctx.from.id.toString());
    
    if (!user.isVerified) {
        const msg = await getVerificationMessage(ctx.from.id.toString(), ctx.from.first_name);
        return msg ? smartSend(ctx, msg, verifyKeyboard) : completeVerification(ctx, ctx.from.id.toString());
    }

    smartSend(ctx, 
        `👋 Hello, <b>${escapeHtml(user.firstName)}</b>!\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `💳 Balance: <b>${formatAmount(user.balance)}</b> (${formatUSD(user.balance)})\n` +
        `👥 Referrals: <b>${user.inviteCount}</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `Select an option below:`,
        mainKeyboard
    );
});

// ==========================================
// 9. ADMIN & BROADCAST
// ==========================================
bot.command('admin', async (ctx) => {
    if (ctx.from.id.toString() !== ADMIN_ID) return;
    adminSessions.set(ctx.from.id.toString(), { waitingPass: true });
    ctx.replyWithHTML(`🔐 <b>Admin Access</b>\nEnter password:`);
});

async function startBroadcast(adminId, messageObj) {
    if (!db) return;
    const usersSnap = await db.collection('users').get();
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
        if (i % 100 === 0 && i > 0) bot.telegram.editMessageText(adminId, statusMsg.message_id, null, `⏳ Progress: ${i}/${users.length}...`).catch(()=>{});
        await new Promise(r => setTimeout(r, 1000));
    }
    bot.telegram.editMessageText(adminId, statusMsg.message_id, null, `✅ <b>Broadcast Complete!</b>\nSent to ${success} users.`, { parse_mode: 'HTML' });
}

// ==========================================
// 10. TEXT HANDLER (SESSIONS)
// ==========================================
bot.on('text', async (ctx) => {
    const userId = ctx.from.id.toString();
    const text = ctx.message.text;
    const session = userSessions.get(userId);
    const adminSession = adminSessions.get(userId);

    if (text === '🔙 Cancel') {
        await cleanUserMsg(ctx);
        userSessions.delete(userId);
        const user = await getUser(userId);
        return smartSend(ctx, 
            `👋 Hello, <b>${escapeHtml(user.firstName)}</b>!\n` +
            `💳 Balance: <b>${formatAmount(user.balance)}</b> (${formatUSD(user.balance)})`,
            mainKeyboard
        );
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
        if (text === '📢 Broadcast') {
            adminSessions.set(userId, { loggedIn: true, waitingBroadcast: true });
            return ctx.replyWithHTML(`📢 Send your message (Text or Image + Caption):`);
        }
        if (text === '👥 Find User') {
            adminSessions.set(userId, { loggedIn: true, findUser: true });
            return ctx.replyWithHTML(`👤 Send User ID:`);
        }
        if (text === '💵 Add Balance') {
            adminSessions.set(userId, { loggedIn: true, addBalance: true });
            return ctx.replyWithHTML(`💵 Send User ID and Amount (Example: 123456789 50):`);
        }
        if (text === '📊 Statistics') {
            if (db) {
                const doc = await db.collection('stats').doc('counters').get();
                const count = doc.exists ? doc.data().totalUsers : 0;
                return ctx.replyWithHTML(`📊 <b>Total Users:</b> ${count}`, adminKeyboard);
            }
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
        if (target) {
            return ctx.replyWithHTML(`👤 <b>User Found:</b>\nName: ${target.firstName}\nID: <code>${target.userId}</code>\nBalance: ${formatAmount(target.balance)}\nReferrals: ${target.inviteCount}\nWallet: <code>${target.walletAddress || 'None'}</code>`, adminKeyboard);
        } else {
            return ctx.reply(`❌ User not found.`, adminKeyboard);
        }
    }

    if (adminSession?.addBalance) {
        const parts = text.split(' ');
        if (parts.length === 2) {
            const targetId = parts[0];
            const amount = parseFloat(parts[1]);
            const target = await getUser(targetId);
            if (target) {
                await updateCacheAndDb(targetId, { balance: target.balance + amount }, true);
                adminSessions.set(userId, { loggedIn: true });
                
                bot.telegram.sendMessage(targetId, `🎁 <b>Congratulations!</b>\n\nYou received a gift of <b>${amount} $DAR</b> from the Admin!\nYour new balance: <b>${formatAmount(target.balance + amount)}</b>`, { parse_mode: 'HTML' }).catch(()=>{});
                
                return ctx.reply(`✅ Added ${amount} D to user ${targetId}. User notified.`, adminKeyboard);
            }
        }
        return ctx.reply('❌ Invalid format. Use: ID Amount', adminKeyboard);
    }

    if (session?.action === 'awaiting_amount') {
        await cleanUserMsg(ctx);
        const amount = parseFloat(text);
        const user = await getUser(userId);

        if (isNaN(amount) || amount < config.APP_CONFIG.minWithdrawAmount) {
            return smartSend(ctx, `❌ <b>Invalid Amount</b>\nMinimum withdrawal is <b>${formatAmount(config.APP_CONFIG.minWithdrawAmount)}</b>. Please try again.`, withdrawKeyboard);
        }
        if (amount > user.balance) {
            return smartSend(ctx, `❌ <b>Insufficient Balance</b>\nYour balance is <b>${formatAmount(user.balance)}</b>. Please try again.`, withdrawKeyboard);
        }

        userSessions.set(userId, { action: 'awaiting_wallet', amount: amount });
        smartSend(ctx, 
            `✅ Amount set to: <b>${formatAmount(amount)}</b>\n\n` +
            `📤 Now, please send your <b>BEP20 (BSC)</b> wallet address:\n` +
            `<i>Example: 0x8fB2...2067</i>`,
            withdrawKeyboard
        );
        return;
    }

    if (session?.action === 'awaiting_wallet' || session?.action === 'awaiting_wallet_update') {
        await cleanUserMsg(ctx);
        if (!/^0x[a-fA-F0-9]{40}$/.test(text)) {
            return smartSend(ctx, `❌ <b>Invalid Address</b>\nPlease send a valid BEP20 address.`, backKeyboard);
        }
        
        const user = await getUser(userId);
        if (session.action === 'awaiting_wallet_update') {
            await updateCacheAndDb(userId, { walletAddress: text }, true);
            userSessions.delete(userId);
            return smartSend(ctx, `✅ Wallet updated successfully!`, mainKeyboard);
        }

        const amount = session.amount;
        const newCount = (user.withdrawCount || 0) + 1;

        await updateCacheAndDb(userId, { 
            balance: user.balance - amount, 
            lastWithdrawAt: Date.now(), 
            walletAddress: text, 
            withdrawCount: newCount,
            history: [...(user.history || []), { type: 'Withdrawal', amount: -amount, date: Date.now() }]
        }, true);
        userSessions.delete(userId);

        if (WITHDRAWAL_GROUP_ID) {
            const groupMsg = `🚨 <b>NEW WITHDRAWAL</b> 🚨\n━━━━━━━━━━━━━━━━━━━━\n👤 User: ${escapeHtml(user.firstName)}\n🆔 ID: <code>${userId}</code>\n💰 Amount: ${formatAmount(amount)}\n💳 Wallet: <code>${text}</code>\n📊 Ref: ${user.inviteCount} | Withdraws: ${newCount}`;
            bot.telegram.sendMessage(WITHDRAWAL_GROUP_ID, groupMsg, { parse_mode: 'HTML' }).catch(()=>{});
        }

        smartSend(ctx, 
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
});

// Handle Photos for Broadcast
bot.on('photo', async (ctx) => {
    const userId = ctx.from.id.toString();
    const adminSession = adminSessions.get(userId);
    
    if (adminSession?.loggedIn && adminSession?.waitingBroadcast) {
        adminSessions.set(userId, { loggedIn: true });
        const photo = ctx.message.photo[ctx.message.photo.length - 1].file_id;
        startBroadcast(userId, { photo, caption: ctx.message.caption || '' });
    }
});

// Catch all errors
bot.catch((err, ctx) => console.error('Bot error:', ctx.updateType, err));

// ==========================================
// 11. SERVER
// ==========================================
app.use(cors());
app.use(express.static(__dirname));

app.get('/', async (req, res) => {
    let totalUsers = 0;
    try {
        if (db) {
            const doc = await db.collection('stats').doc('counters').get();
            totalUsers = doc.exists ? doc.data().totalUsers : 0;
        }
    } catch (e) {}

    res.send(`
        <!DOCTYPE html>
        <html lang="en">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>DAR Open Network Airdrop</title>
            <style>
                body { font-family: 'Segoe UI', sans-serif; background-color: #0f172a; color: #fff; text-align: center; padding: 50px 20px; margin: 0; }
                .card { background: #1e293b; max-width: 500px; margin: auto; padding: 40px; border-radius: 16px; box-shadow: 0 10px 25px rgba(0,0,0,0.5); }
                h1 { color: #38bdf8; margin-bottom: 10px; }
                .status { color: #22c55e; font-weight: bold; font-size: 20px; margin: 20px 0; }
                .counter { font-size: 36px; font-weight: bold; color: #facc15; margin: 10px 0; }
                .btn { display: inline-block; margin-top: 30px; padding: 14px 28px; background-color: #0088cc; color: white; text-decoration: none; border-radius: 8px; font-size: 18px; font-weight: bold; transition: 0.3s; }
                .btn:hover { background-color: #006699; }
            </style>
        </head>
        <body>
            <div class="card">
                <h1>🌐 DAR Open Network</h1>
                <p>Official Airdrop Bot Dashboard</p>
                <div class="status">🟢 System Status: Online</div>
                <p>Total Registered Users:</p>
                <div class="counter">${totalUsers}</div>
                <a href="https://t.me/DarNetworkAirdropbot" class="btn">Launch Bot</a>
            </div>
        </body>
        </html>
    `);
});

app.get('/health', (req, res) => res.status(200).send('OK'));

app.listen(PORT, () => console.log(`🚀 Server on port ${PORT}`));
bot.launch().then(() => console.log('🤖 Bot Started'));

process.on('unhandledRejection', (err) => console.error('Unhandled:', err));
process.on('uncaughtException', (err) => console.error('Uncaught:', err));
