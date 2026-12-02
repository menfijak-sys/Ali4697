module.exports = {
    APP_CONFIG: {
        welcomeBonus: 0,
        referralBonus: 25,
        minWithdrawAmount: 250,
        maxWithdrawAmount: 100000,
        withdrawCooldown: 12 * 60 * 60 * 1000, // 12 hours
        tokenPrice: 0.217,
        tokenSymbol: 'D',
        tokenContract: '0x8fB238058E71f828F505582E65b1D14f8cf52067'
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
            cycleDuration: 4 * 60 * 60 * 1000, // 4 hours
            timerSeconds: 20 
        }
    }
};
