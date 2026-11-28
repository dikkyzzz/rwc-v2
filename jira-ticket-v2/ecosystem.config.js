// PM2 ecosystem config — jira-ticket-v2
// Aktifkan dengan:  pm2 start ecosystem.config.js
// Setelah itu:      pm2 save   (agar auto-start saat reboot; jalankan `pm2 startup` sekali)
//
// Catatan: server membaca kredensial dari .env di root folder ini
// (server.js memanggil dotenv dengan path ../.env relatif ke server/).
module.exports = {
    apps: [
        {
            name: 'jira-dashboard',
            script: 'server/server.js',
            cwd: __dirname,
            instances: 1,
            exec_mode: 'fork',
            autorestart: true,
            max_restarts: 10,
            min_uptime: '10s',
            restart_delay: 4000,
            max_memory_restart: '400M',
            env: {
                NODE_ENV: 'production',
            },
            error_file: './logs/pm2-error.log',
            out_file: './logs/pm2-out.log',
            merge_logs: true,
            time: true,
        },
        {
            // Opsional: server log streaming untuk halaman admin.
            // Hapus/komentari blok ini jika tidak dipakai.
            name: 'jira-logs',
            script: 'server/logs-server.js',
            cwd: __dirname,
            instances: 1,
            exec_mode: 'fork',
            autorestart: true,
            max_memory_restart: '150M',
            env: {
                NODE_ENV: 'production',
            },
            error_file: './logs/pm2-logs-error.log',
            out_file: './logs/pm2-logs-out.log',
            merge_logs: true,
            time: true,
        },
    ],
};
