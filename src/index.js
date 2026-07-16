'use strict';

/**
 * 主入口：编排各模块
 *  接收(syslogd) -> 存储(received_logs) -> 匹配(matcher) -> 投递(delivery/webhook) -> 记录(sent_logs)
 *  留存(retention) 定时清理；管理后台(server) 提供 HTTP API + 前端
 *
 * 环境变量（仅在首次启动、设置表为空时作为默认值；之后以管理后台设置为准）：
 *  SYSLOG_UDP_PORT / SYSLOG_TCP_PORT / HTTP_PORT / HTTP_HOST(监听地址,默认 0.0.0.0=所有网络接口) / DB_PATH
 */

const path = require('path');
const Storage = require('./storage');
const { SyslogServer } = require('./syslogd');
const { matchLog } = require('./matcher');
const { Delivery } = require('./delivery');
const { Retention } = require('./retention');
const { AdminServer } = require('./server');

const DEFAULTS = {
  SYSLOG_UDP_PORT: process.env.SYSLOG_UDP_PORT || '514',
  SYSLOG_TCP_PORT: process.env.SYSLOG_TCP_PORT || '514',
  HTTP_PORT: process.env.HTTP_PORT || '3008',
  DB_PATH: process.env.DB_PATH || path.join(__dirname, '..', 'data', 'syslog.db'),
};

function boot() {
  const log = (level, msg) => {
    const t = new Date().toISOString();
    console.log(`[${t}] [${level}] ${msg}`);
  };

  const storage = new Storage(DEFAULTS.DB_PATH);
  storage.init();
  const httpHost = process.env.HTTP_HOST || '0.0.0.0';

  // 首次启动时，用环境变量覆盖默认端口设置
  if (!storage.getSetting('_env_applied')) {
    storage.setSetting('syslog_udp_port', DEFAULTS.SYSLOG_UDP_PORT);
    storage.setSetting('syslog_tcp_port', DEFAULTS.SYSLOG_TCP_PORT);
    storage.setSetting('http_port', DEFAULTS.HTTP_PORT);
    storage.setSetting('_env_applied', '1');
  }

  const delivery = new Delivery(storage, { concurrency: 8, onLog: log });

  // 缓存启用的规则，定期刷新（兼顾性能与配置实时性）
  let rulesCache = [];
  function refreshRules() {
    try {
      rulesCache = storage.listRules().filter((r) => r.enabled && r.channel_enabled);
    } catch (_) {}
  }
  refreshRules();
  const ruleTimer = setInterval(refreshRules, 5000);
  if (ruleTimer.unref) ruleTimer.unref();

  // 接收回调
  const syslog = new SyslogServer({
    udpPort: parseInt(storage.getSetting('syslog_udp_port'), 10) || 514,
    tcpPort: parseInt(storage.getSetting('syslog_tcp_port'), 10) || 514,
    onMessage: (parsed) => {
      let id = null;
      try {
        id = storage.insertReceived(parsed);
      } catch (e) {
        log('error', '写入接收日志失败: ' + e.message);
        return;
      }
      const receivedLog = { ...parsed, id };
      const hits = matchLog(rulesCache, receivedLog);
      for (const hit of hits) {
        const channel = storage.getChannel(hit.rule.channel_id);
        if (!channel || !channel.enabled) continue;
        delivery.enqueue({ channel, hit, receivedLog });
      }
    },
    onError: (e) => {
      if (e && e.code === 'EACCES') {
        log('error', 'syslog 端口绑定失败(权限不足)，请使用 1024 以上端口或以管理员身份运行: ' + e.message);
      } else {
        log('error', 'syslog 接收异常: ' + (e && e.message));
      }
    },
  });
  syslog.start();

  const retention = new Retention(storage, { intervalMs: 60 * 1000, onLog: log });
  retention.start();

  const admin = new AdminServer({
    storage, delivery,
    publicDir: path.join(__dirname, '..', 'public'),
    onLog: log,
  });
  admin.start(parseInt(storage.getSetting('http_port'), 10) || 3008, httpHost);

  // 优雅退出
  const shutdown = () => {
    log('info', '正在关闭...');
    syslog.stop();
    retention.stop();
    delivery.pause();
    admin.stop();
    storage.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  log('info', 'Syslog 服务器已启动');
  log('info', `  UDP 端口: ${storage.getSetting('syslog_udp_port')}`);
  log('info', `  TCP 端口: ${storage.getSetting('syslog_tcp_port')}`);
  log('info', `  管理后台: http://${httpHost}:${storage.getSetting('http_port')}`);
  log('info', `  数据库: ${DEFAULTS.DB_PATH}`);
}

if (require.main === module) {
  boot();
}

module.exports = { boot };
