'use strict';
// 进程内冒烟测试：验证管理后台静态托管 + API 可用
const os = require('os'), path = require('path'), fs = require('fs');
const Storage = require('../src/storage');
const { AdminServer } = require('../src/server');

const DB = path.join(os.tmpdir(), 'syslog-smoke-' + Date.now() + '.db');
const PORT = 8123;

(async () => {
  const storage = new Storage(DB);
  storage.init();
  const admin = new AdminServer({ storage, delivery: null, publicDir: path.join(__dirname, '..', 'public'), onLog: () => {} });
  admin.start(PORT);
  await new Promise((r) => setTimeout(r, 500));

  const get = (p) => new Promise((resolve) => {
    const h = require('http');
    h.get('http://127.0.0.1:' + PORT + p, (res) => {
      let d = ''; res.on('data', (c) => (d += c));
      res.on('end', () => resolve({ status: res.statusCode, len: d.length, d }));
    });
  });

  const idx = await get('/');
  console.log('GET /            ->', idx.status, 'len=' + idx.len, idx.d.includes('Syslog') ? '含标题OK' : '缺标题');
  const css = await get('/styles.css');
  console.log('GET /styles.css  ->', css.status, 'len=' + css.len);
  const js = await get('/app.js');
  console.log('GET /app.js      ->', js.status, 'len=' + js.len);
  const stats = await get('/api/stats');
  console.log('GET /api/stats   ->', stats.status, stats.d);
  const settings = await get('/api/settings');
  console.log('GET /api/settings->', settings.status, settings.d);

  const ok = idx.status === 200 && idx.d.includes('Syslog') &&
    css.status === 200 && js.status === 200 && stats.status === 200 && settings.status === 200;
  console.log(ok ? '\n静态托管与API全部正常 ✅' : '\n存在问题 ❌');

  admin.stop(); storage.close();
  [DB, DB + '-wal', DB + '-shm'].forEach((f) => { try { fs.unlinkSync(f); } catch (_) {} });
  process.exit(ok ? 0 : 1);
})();
