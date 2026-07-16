// pm2 进程管理配置（部署到 Linux 后使用）
// 用法：cd <部署目录> && pm2 start ecosystem.config.js
// 开机自启：pm2 startup  然后  pm2 save
// 注意：路径自动跟随本配置文件所在目录，部署到任何位置都无需修改。
const path = require('path');
const PROJECT_DIR = __dirname;

module.exports = {
  apps: [
    {
      name: 'syslog-server',
      script: 'src/index.js',
      cwd: PROJECT_DIR,                  // 自动取本配置文件所在目录（即部署目录）
      instances: 1,
      autorestart: true,
      max_memory_restart: '512M',
      env: {
        SYSLOG_UDP_PORT: 514,
        SYSLOG_TCP_PORT: 514,
        HTTP_PORT: 3008,
        HTTP_HOST: '0.0.0.0',            // 监听所有网络接口；仅本机访问改为 127.0.0.1
        DB_PATH: path.join(PROJECT_DIR, 'data', 'syslog.db')
      }
    }
  ]
};
