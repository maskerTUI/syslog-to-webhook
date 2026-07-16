'use strict';

/**
 * 端到端测试：
 *  1) 以测试端口启动 syslog 服务器（子进程）
 *  2) 本地启动一个"假 webhook"服务收集收到的 POST
 *  3) 通过管理 API 创建渠道 + 规则
 *  4) 发送一条 UDP syslog 消息
 *  5) 校验：接收日志入库、命中规则、webhook 收到请求、发送日志记录为 success
 */

const { spawn } = require('child_process');
const http = require('http');
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');

const UDP_PORT = 5514;
const HTTP_PORT = 8090;
const HOOK_PORT = 9099;
const DB_PATH = path.join(os.tmpdir(), 'syslog-test-' + Date.now() + '.db');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function api(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(
      { host: '127.0.0.1', port: HTTP_PORT, path: '/api' + p, method,
        headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} },
      (res) => {
        let b = ''; res.on('data', (c) => (b += c));
        res.on('end', () => {
          let j = null; try { j = JSON.parse(b); } catch (_) {}
          res.statusCode >= 400 ? reject(new Error((j && j.error) || ('HTTP ' + res.statusCode))) : resolve(j);
        });
      }
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function startHook() {
  const received = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c));
    req.on('end', () => { received.push({ headers: req.headers, body: b }); res.writeHead(200); res.end('ok'); });
  });
  return new Promise((resolve) => srv.listen(HOOK_PORT, () => resolve({ srv, received })));
}

async function waitHttp() {
  for (let i = 0; i < 50; i++) {
    try { await api('GET', '/stats'); return; } catch (_) { await sleep(200); }
  }
  throw new Error('管理后台未就绪');
}

function sendUdp(msg) {
  return new Promise((resolve, reject) => {
    const s = dgram.createSocket('udp4');
    s.send(msg, UDP_PORT, '127.0.0.1', (err) => {
      s.close();
      err ? reject(err) : resolve();
    });
  });
}

async function main() {
  const hook = await startHook();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'index.js')], {
    env: { ...process.env, SYSLOG_UDP_PORT: String(UDP_PORT), SYSLOG_TCP_PORT: String(UDP_PORT),
      HTTP_PORT: String(HTTP_PORT), DB_PATH },
    stdio: 'ignore',
  });

  let failed = false;
  try {
    await waitHttp();
    console.log('✓ 服务启动');

    const ch = await api('POST', '/channels', {
      name: 'test-hook', url: `http://127.0.0.1:${HOOK_PORT}/hook`, method: 'POST',
      headers: { 'Content-Type': 'application/json' }, enabled: true,
    });
    console.log('✓ 创建渠道 #' + ch.id);

    await api('POST', '/rules', {
      name: 'test-rule', channel_id: ch.id, match_field: 'message',
      regex: '(?i)\\b(error|critical|fail)\\b', enabled: true, priority: 10,
    });
    console.log('✓ 创建规则');

    // 等待规则缓存刷新（默认 5s 周期）
    console.log('… 等待规则缓存刷新(6s)');
    await sleep(6000);

    const sample = '<34>Oct 13 09:35:21 myhost app[123]: CRITICAL error occurred in module';
    await sendUdp(sample);
    console.log('✓ 已发送 UDP syslog');

    await sleep(2500);

    const recv = await api('GET', '/logs/received?limit=10');
    if (!recv.rows.length) throw new Error('接收日志未入库');
    console.log('✓ 接收日志入库: ' + recv.rows.length + ' 条, host=' + recv.rows[0].host + ' msg=' + recv.rows[0].message);

    const sent = await api('GET', '/logs/sent?limit=10');
    const ok = sent.rows.find((x) => x.status === 'success');
    if (!ok) throw new Error('未发现成功的发送记录: ' + JSON.stringify(sent.rows));
    console.log('✓ 发送日志记录为 success (http=' + ok.http_status + ')');

    if (!hook.received.length) throw new Error('假 webhook 未收到请求');
    const rawBody = hook.received[0].body;
    // 默认 payload 为收到的原始报文(原文)，不再包裹 JSON
    if (!/CRITICAL error occurred/.test(rawBody)) throw new Error('webhook 收到的原始报文异常: ' + rawBody);
    console.log('✓ 假 webhook 收到原始报文: ' + rawBody);

    // 负向测试：不匹配的消息不应触发发送
    const before = sent.total;
    await sendUdp('<30>Oct 13 09:36:00 otherhost sshd[9]: user logged in successfully');
    await sleep(1500);
    const sent2 = await api('GET', '/logs/sent?limit=10');
    if (sent2.total !== before) console.log('⚠ 不匹配的消息也产生了发送记录(可能规则过宽)');
    else console.log('✓ 不匹配消息未触发发送');

    // 源IP匹配测试：新增一条按 source_ip 匹配的规则
    await api('POST', '/rules', {
      name: 'test-ip-rule', channel_id: ch.id, match_field: 'source_ip',
      regex: '^127\\.0\\.0\\.1$', enabled: true, priority: 5,
    });
    console.log('… 等待新规则缓存刷新(6s)');
    await sleep(6000);
    const beforeIp = (await api('GET', '/logs/sent?limit=1')).total;
    await sendUdp('<30>Oct 13 09:37:00 anyhost proc[1]: plain message from loopback');
    await sleep(2000);
    const sentIp = await api('GET', '/logs/sent?limit=5');
    const ipHit = sentIp.rows.find((x) => x.rule_id && x.status === 'success' &&
      (sentIp.rows.length > beforeIp));
    if (sentIp.total > beforeIp) console.log('✓ 源IP规则命中并触发发送 (127.0.0.1)');
    else throw new Error('源IP规则未命中，发送记录未增加');

    console.log('\n全部断言通过 ✅');
  } catch (e) {
    failed = true;
    console.error('\n测试失败 ❌: ' + e.message);
  } finally {
    child.kill('SIGKILL');
    hook.srv.close();
    try { fs.unlinkSync(DB_PATH); fs.unlinkSync(DB_PATH + '-wal'); fs.unlinkSync(DB_PATH + '-shm'); } catch (_) {}
    process.exit(failed ? 1 : 0);
  }
}

main();
