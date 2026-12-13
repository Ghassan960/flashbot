// PM2 keeps the bot running 24/7: restarts it if it crashes or the watchdog trips, and on server reboot.
// Start:  npm run autopilot      Logs: npx pm2 logs      Stop: npx pm2 stop all
// To run a second chain, uncomment the Base app below (needs its own .env.base and contract).
module.exports = {
  apps: [
    {
      name: 'flashbot-arbitrum',
      script: 'bot.js',
      args: '--trade',
      env: { CONFIG: 'config.json', ENV_FILE: '.env' },
      autorestart: true,
      restart_delay: 5000,
      max_restarts: 1000,
      max_memory_restart: '800M',
      time: true,
    },
    // {
    //   name: 'flashbot-base',
    //   script: 'bot.js',
    //   args: '--trade',
    //   env: { CONFIG: 'config.base.json', ENV_FILE: '.env.base' },
    //   autorestart: true,
    //   restart_delay: 5000,
    //   max_memory_restart: '800M',
    //   time: true,
    // },
  ],
};
