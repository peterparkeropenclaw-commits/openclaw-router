/**
 * PM2 Ecosystem Config — openclaw-router
 *
 * Root cause of 47-restart crash loop (Apr 3 2026):
 *   node_modules was absent; express could not be found.
 *   Fix: pre_hook runs `npm install` before start, ensuring deps are always present.
 */
module.exports = {
  apps: [
    {
      name: 'openclaw-router',
      script: 'router.js',
      cwd: '/Users/robotmac/workspace/openclaw-router',
      interpreter: 'node',
      autorestart: true,
      watch: false,
      max_restarts: 10,
      restart_delay: 5000,
      // Ensure deps installed before every start/restart
      pre_hook: 'npm install --prefer-offline',
      env: {
        NODE_ENV: 'production',
      },
      error_file: '/Users/robotmac/.pm2/logs/openclaw-router-error.log',
      out_file: '/Users/robotmac/.pm2/logs/openclaw-router-out.log',
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
    },
  ],
};
