module.exports = {
    APP_CONFIG: {
        welcomeBonus: 25,              // مكافأة الترحيب (DAR)
        referralBonus: 25,             // مكافأة الإحالة (DAR)
        minWithdrawAmount: 250,        // الحد الأدنى للسحب (DAR)
        maxWithdrawAmount: 100000,     // الحد الأقصى للسحب (DAR)
        withdrawCooldown: 12 * 60 * 60 * 1000, // فترة الانتظار (12 ساعة)
        tokenPrice: 0.217,             // سعر تقريبي (اختياري)
        tokenSymbol: 'DAR',
        tokenContract: '0x8fB238058E71f828F505582E65b1D14f8cf52067',
        explorer: 'https://bscscan.com' // رابط المستكشف لشبكة BSC
    },

    REQUIRED_CHANNELS: [
        { name: 'DAR Open Network', username: '@TheDarNetwork' },
        { name: 'Daily Airdrop X', username: '@Daily_AirdropX' },
        { name: 'Airdrop Master VIP', username: '@Airdrop_MasterVIP' }
    ],

    TASKS_CONFIG: {
        visitAd: {
            id: 'visit_ad',
            name: 'Visit Ad',
            url: 'https://uplcm.com/4/12356196',
            reward: 2, 
            maxAdsPerCycle: 5, 
            cycleDuration: 4 * 60 * 60 * 1000, 
            timerSeconds: 20 
        }
    }
};
