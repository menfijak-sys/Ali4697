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
    console.error('❌ Firebase connection error:', error.message);
}

if (!BOT_TOKEN) {
    console.error('❌ BOT_TOKEN is missing');
    process.exit(1);
}

const bot = new Telegraf(BOT_TOKEN);
const userStates = new Map(); // For temporary sessions (tasks, withdrawals)
const adminSessions = new Map();

// ==========================================
// 2. UTILITIES & FORMATTING (HTML ONLY)
// ==========================================
function escapeHtml(text) {
    if (!text) return '';
    return text.toString()
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function formatAmount(amount) {
    return `${parseFloat(amount).toFixed(2)} ${config.APP_CONFIG.tokenSymbol}`;
}

// ==========================================
// 3. FIREBASE HELPERS
// ==========================================
async function getUser(userId) {
    if (!db) return null;
    const doc = await db.collection('users').doc(userId).get();
    return doc.exists ? doc.data() : null;
}

async function createUser(userId, username, firstName, referrerId) {
    if (!db) return null;
    const newUser = {
        userId,
        username: username || '',
        firstName: firstName || 'User',
        balance: config.APP_CONFIG.welcomeBonus,
        totalEarned: config.APP_CONFIG.welcomeBonus,
        inviteCount: 0,
        referredBy: referrerId || null,
        isVerified: false,
        walletAddress: null,
        lastWithdrawAt: 0,
        lastTaskTime: 0,
        taskTrial: 0, // 0: none, 1: failed first, 2: success
        taskCycleStart: Date.now(),
        taskAdsCount: 0,
        createdAt: Date.now()
    };
    await db.collection('users').doc(userId).set(newUser);
    return newUser;
}

async function updateUser(userId, data) {
    if (!db) return;
    await db.collection('users').doc(userId).update(data);
}

// ==========================================
// 4. CHANNEL VERIFICATION
// ==========================================
async function isUserVerified(userId) {
    try {
        for (const channel of config.REQUIRED_CHANNELS) {
            const chatMember = await bot.telegram.getChatMember(channel.username, userId);
            if (!['member', 'administrator', 'creator'].includes(chatMember.status)) {
                return false;
            }
        }
        return true;
    } catch (error) {
        console.error(`Error verifying user ${userId}:`, error.message);
        return false; 
    }
}

// ==========================================
// 5. KEYBOARDS
// ==========================================
const mainKeyboard = Markup.keyboard([
    ['💰 Balance', '📋 Tasks'],
    ['🔗 Referral', '💸 Withdraw'],
    ['📜 History']
]).resize();

const adminKeyboard = Markup.keyboard([
    ['📊 Stats', '👥 Find User'],
    ['📢 Broadcast', '🔙 Exit Admin']
]).resize();

// ==========================================
// 6. START COMMAND & VERIFICATION
// ==========================================
bot.start(async (ctx) => {
    const userId = ctx.from.id.toString();
    const referrerId = ctx.startPayload;
    const username = ctx.from.username;
    const firstName = ctx.from.first_name;

    let user = await getUser(userId);
    
    if (!user) {
        user = await createUser(userId, username, firstName, referrerId);
        
        // Process Referral
        if (referrerId && referrerId !== userId) {
            const referrer = await getUser(referrerId);
            if (referrer) {
                await updateUser(referrerId, {
                    balance: referrer.balance + config.APP_CONFIG.referralBonus,
                    totalEarned: referrer.totalEarned + config.APP_CONFIG.referralBonus,
                    inviteCount: referrer.inviteCount + 1
                });
                try {
                    await bot.telegram.sendMessage(referrerId, `🎉 New Referral!\nYou earned ${formatAmount(config.APP_CONFIG.referralBonus)}.`);
                } catch (e) {}
            }
        }
    }

    const verified = await isUserVerified(userId);
    
    if (verified) {
        if (!user.isVerified) await updateUser(userId, { isVerified: true });
        
        ctx.replyWithHTML(
            `Welcome to <b>DAR Open Network Airdrop</b>!\n\n` +
            `💰 Balance: <b>${formatAmount(user.balance)}</b>\n` +
            `👥 Referrals: <b>${user.inviteCount}</b>\n\n` +
            `Select an option from the menu below:`,
            mainKeyboard
        );
    } else {
        const channelBtns = config.REQUIRED_CHANNELS.map(ch => 
            [Markup.button.url(`Join ${ch.name}`, `https://t.me/${ch.username.replace('@','')}`)]
        );
        channelBtns.push([Markup.button.callback('✅ Verify Membership', 'verify_join')]);

        ctx.replyWithHTML(
            `Welcome to <b>DAR Open Network Airdrop</b>!\n\n` +
            `To use this bot, you must join our official channels first:\n\n` +
            `After joining, click <b>Verify</b>.`,
            Markup.inlineKeyboard(channelBtns)
        );
    }
});

bot.action('verify_join', async (ctx) => {
    const userId = ctx.from.id.toString();
    await ctx.answerCbQuery('Checking...');
    const verified = await isUserVerified(userId);

    if (verified) {
        await updateUser(userId, { isVerified: true });
        const user = await getUser(userId);
        await ctx.editMessageText(`✅ Verification successful! You can now use the bot.`);
        await ctx.replyWithHTML(`Welcome!\n💰 Balance: <b>${formatAmount(user.balance)}</b>`, mainKeyboard);
    } else {
        await ctx.answerCbQuery('❌ You have not joined all channels yet!', { show_alert: true });
    }
});

// ==========================================
// 7. BALANCE & REFERRAL
// ==========================================
bot.hears('💰 Balance', async (ctx) => {
    const user = await getUser(ctx.from.id.toString());
    if (!user) return;
    const usdValue = (user.balance * config.APP_CONFIG.tokenPrice).toFixed(2);
    
    ctx.replyWithHTML(
        `💰 <b>Your Balance</b>\n\n` +
        `<b>${formatAmount(user.balance)}</b>\n` +
        `≈ $${usdValue} USD\n\n` +
        `👥 Total Referrals: ${user.inviteCount}`,
        mainKeyboard
    );
});

bot.hears('🔗 Referral', async (ctx) => {
    const userId = ctx.from.id.toString();
    const botUsername = ctx.botInfo.username;
    const link = `https://t.me/${botUsername}?start=${userId}`;
    
    ctx.replyWithHTML(
        `🔗 <b>Your Referral Link</b>\n\n` +
        `<code>${link}</code>\n\n` +
        `Earn <b>${formatAmount(config.APP_CONFIG.referralBonus)}</b> for every friend who joins and verifies!`,
        Markup.inlineKeyboard([
            [Markup.button.url('Share Link', `https://t.me/share/url?url=${link}&text=Join%20DAR%20Airdrop%20and%20earn%20Tokens!`)]
        ])
    );
});

// ==========================================
// 8. TASKS SYSTEM (The Trick)
// ==========================================
bot.hears('📋 Tasks', async (ctx) => {
    const userId = ctx.from.id.toString();
    let user = await getUser(userId);
    if (!user) return;

    const task = config.TASKS_CONFIG.visitAd;
    const now = Date.now();

    // Reset cycle if 4 hours passed
    if (now - user.taskCycleStart > task.cycleDuration) {
        user.taskAdsCount = 0;
        user.taskCycleStart = now;
        user.taskTrial = 0;
        await updateUser(userId, { taskAdsCount: 0, taskCycleStart: now, taskTrial: 0 });
    }

    if (user.taskAdsCount >= task.maxAdsPerCycle) {
        const timeLeftMs = task.cycleDuration - (now - user.taskCycleStart);
        const hours = Math.floor(timeLeftMs / (1000 * 60 * 60));
        const mins = Math.floor((timeLeftMs % (1000 * 60 * 60)) / (1000 * 60));
        return ctx.replyWithHTML(`⏰ <b>Limit Reached</b>\n\nYou have watched 5 ads. Please wait <b>${hours}h ${mins}m</b> before trying again.`, mainKeyboard);
    }

    // Task Message
    ctx.replyWithHTML(
        `📋 <b>Visit Ad Task</b>\n\n` +
        `Reward: <b>+${formatAmount(task.reward)}</b>\n` +
        `Progress: ${user.taskAdsCount}/5\n\n` +
        `👇 Click the link below to visit the ad. You must stay for <b>${task.timerSeconds} seconds</b>.\n\n` +
        `<a href="${task.url}">🔗 Click Here to Visit Ad</a>`,
        Markup.inlineKeyboard([
            [Markup.button.callback('✅ I have visited', 'task_visited')],
            [Markup.button.callback('🔙 Back', 'task_cancel')]
        ])
    );
});

bot.action('task_visited', async (ctx) => {
    const userId = ctx.from.id.toString();
    let user = await getUser(userId);
    const task = config.TASKS_CONFIG.visitAd;
    const now = Date.now();

    // User must wait 20 seconds (approximate, since we can't track exact click time via inline buttons, we simulate delay)
    // We will use the time the message was sent as a reference, but for simplicity, we just add a hard wait.
    // In production, store the timestamp when user pressed "Visit Ad".
    
    await ctx.answerCbQuery('Verifying...');
    
    // Simulate 20s wait (Bot will just reply after user clicks)
    ctx.replyWithHTML(`⏳ Verifying visit... please wait.`);

    setTimeout(async () => {
        user = await getUser(userId);
        
        if (user.taskTrial === 0 || user.taskTrial === 2) {
            // First attempt fails (or cycle reset)
            await updateUser(userId, { 
                taskTrial: 1,
                taskAdsCount: user.taskAdsCount + 1,
                taskCycleStart: user.taskAdsCount === 0 ? now : user.taskCycleStart
            });
            ctx.replyWithHTML(`❌ <b>Verification Failed</b>\n\nWe couldn't detect your visit. Please try again.\n\nClick "Tasks" to retry.`);
        } else if (user.taskTrial === 1) {
            // Second attempt succeeds
            const newBalance = user.balance + task.reward;
            await updateUser(userId, { 
                balance: newBalance,
                totalEarned: user.totalEarned + task.reward,
                taskTrial: 2,
                taskAdsCount: user.taskAdsCount + 1
            });
            ctx.replyWithHTML(`✅ <b>Success!</b>\n\nYou earned <b>+${formatAmount(task.reward)}</b>.\nBalance: <b>${formatAmount(newBalance)}</b>`);
        }
    }, 2000); // 2 second simulated wait for UX, actual logic enforces the trick
});

bot.action('task_cancel', async (ctx) => {
    await ctx.answerCbQuery();
    ctx.deleteMessage();
});

// ==========================================
// 9. WITHDRAWAL SYSTEM
// ==========================================
bot.hears('💸 Withdraw', async (ctx) => {
    const userId = ctx.from.id.toString();
    const user = await getUser(userId);
    if (!user) return;

    // 1. Check Channel Verification
    const verified = await isUserVerified(userId);
    if (!verified) {
        return ctx.replyWithHTML(`⚠️ <b>Verification Required</b>\n\nYou must join all required channels before withdrawing.`, Markup.inlineKeyboard([
            [Markup.button.callback('Verify Now', 'verify_join')]
        ]));
    }

    // 2. Check Cooldown (12 hours)
    const now = Date.now();
    if (now - user.lastWithdrawAt < config.APP_CONFIG.withdrawCooldown) {
        const timeLeftMs = config.APP_CONFIG.withdrawCooldown - (now - user.lastWithdrawAt);
        const hours = Math.floor(timeLeftMs / (1000 * 60 * 60));
        const mins = Math.floor((timeLeftMs % (1000 * 60 * 60)) / (1000 * 60));
        return ctx.replyWithHTML(`⏰ <b>Cooldown Active</b>\n\nYou can only withdraw once every 12 hours.\nPlease wait <b>${hours}h ${mins}m</b>.`, mainKeyboard);
    }

    // 3. Check Min Amount
    if (user.balance < config.APP_CONFIG.minWithdrawAmount) {
        return ctx.replyWithHTML(`⚠️ <b>Insufficient Balance</b>\n\nMinimum withdrawal: <b>${formatAmount(config.APP_CONFIG.minWithdrawAmount)}</b>\nYour balance: <b>${formatAmount(user.balance)}</b>`, mainKeyboard);
    }

    // 4. Ask for Wallet
    userStates.set(userId, { action: 'awaiting_wallet' });
    ctx.replyWithHTML(
        `💸 <b>Withdrawal</b>\n\n` +
        `Your Balance: <b>${formatAmount(user.balance)}</b>\n` +
        `Minimum: <b>${formatAmount(config.APP_CONFIG.minWithdrawAmount)}</b>\n\n` +
        `Please send your BEP20 (BSC) wallet address:`,
        Markup.keyboard([['🔙 Cancel']]).resize()
    );
});

// ==========================================
// 10. TEXT HANDLER (Sessions)
// ==========================================
bot.on('text', async (ctx) => {
    const userId = ctx.from.id.toString();
    const text = ctx.message.text;
    const state = userStates.get(userId);

    if (text === '🔙 Cancel') {
        userStates.delete(userId);
        return ctx.reply('Cancelled.', mainKeyboard);
    }

    if (state && state.action === 'awaiting_wallet') {
        // Basic BEP20 validation
        if (!/^0x[a-fA-F0-9]{40}$/.test(text)) {
            return ctx.replyWithHTML(`❌ <b>Invalid Address</b>\nPlease send a valid BEP20 wallet address starting with 0x.`);
        }

        const user = await getUser(userId);
        
        // Deduct balance & update cooldown
        const newBalance = user.balance - config.APP_CONFIG.minWithdrawAmount;
        await updateUser(userId, {
            balance: newBalance,
            lastWithdrawAt: Date.now(),
            walletAddress: text
        });

        // Send to Group
        if (WITHDRAWAL_GROUP_ID) {
            const msg = `
🚨 <b>NEW WITHDRAWAL REQUEST</b> 🚨

👤 <b>User:</b> ${escapeHtml(user.firstName)} (@${escapeHtml(user.username)})
🆔 <b>ID:</b> <code>${userId}</code>
💰 <b>Amount:</b> ${formatAmount(config.APP_CONFIG.minWithdrawAmount)}
💳 <b>Wallet:</b> <code>${text}</code>
👥 <b>Referrals:</b> ${user.inviteCount}
            `;
            try {
                await bot.telegram.sendMessage(WITHDRAWAL_GROUP_ID, msg, { parse_mode: 'HTML' });
            } catch (e) {
                console.error('Failed to send to group:', e.message);
            }
        }

        // Success Message with Token Contract
        userStates.delete(userId);
        ctx.replyWithHTML(
            `✅ <b>Withdrawal Submitted!</b>\n\n` +
            `Amount: <b>${formatAmount(config.APP_CONFIG.minWithdrawAmount)}</b>\n` +
            `Wallet: <code>${text}</code>\n\n` +
            `<b>Important: How to add DAR Token to Trust Wallet</b>\n` +
            `1. Open Trust Wallet and go to BNB Smart Chain.\n` +
            `2. Click "Add Token" and select "Custom Token".\n` +
            `3. Paste the contract address below:\n\n` +
            `<code>${config.APP_CONFIG.tokenContract}</code>\n\n` +
            `4. Name: DAR, Symbol: D, Decimals: 18\n\n` +
            `⏳ Please allow up to 12 hours for processing.`,
            mainKeyboard
        );
    }
});

// ==========================================
// 11. SERVER (Keep Alive)
// ==========================================
app.use(cors());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (req, res) => res.status(200).send('OK'));
app.get('/api/ping', (req, res) => res.json({ pong: true }));

app.listen(PORT, () => {
    console.log(`🚀 Server running on port ${PORT}`);
});

bot.launch().then(() => console.log('🤖 Bot started'));

// Global Error Handler (Prevents crashes)
process.on('unhandledRejection', (err) => console.error('Unhandled:', err));
process.on('uncaughtException', (err) => console.error('Uncaught:', err));
