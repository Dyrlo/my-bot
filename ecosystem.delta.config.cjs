module.exports = {
    apps: [{
        name: 'delta-bot',
        script: 'delta-bot.js',
        cwd: __dirname,
        instances: 1,
        exec_mode: 'fork',
        autorestart: true,
        restart_delay: 5000,
        max_restarts: 100,
        min_uptime: '10s',
        kill_timeout: 10000,
        watch: false,
        env: {
            NODE_ENV: 'production'
        }
    }]
};
