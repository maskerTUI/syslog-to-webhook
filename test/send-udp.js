'use strict';

/**
 * 手动发送一条 syslog 消息用于测试。
 * 用法: node test/send-udp.js "<34>Oct 13 09:35:21 myhost app[1]: test error message"
 * 默认发往 127.0.0.1:514 (可用环境变量 SYSLOG_HOST / SYSLOG_UDP_PORT 覆盖)
 */
const dgram = require('dgram');

const msg = process.argv[2] || '<34>Oct 13 09:35:21 myhost app[1]: TEST syslog error message';
const host = process.env.SYSLOG_HOST || '127.0.0.1';
const port = parseInt(process.env.SYSLOG_UDP_PORT || '514', 10);

const s = dgram.createSocket('udp4');
s.send(msg, port, host, (err) => {
  if (err) { console.error('发送失败:', err.message); process.exit(1); }
  console.log(`已发送 -> ${host}:${port}\n${msg}`);
  s.close();
  process.exit(0);
});
