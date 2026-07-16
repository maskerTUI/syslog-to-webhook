'use strict';

/**
 * HTTP 服务 + 管理后台 API（纯 Node 内置 http 模块，无外部依赖）
 *  - 提供 REST API：渠道/规则/日志查询/统计/设置/正则测试
 *  - 静态托管管理后台前端（public 目录）
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const matcher = require('./matcher');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

class AdminServer {
  constructor({ storage, delivery, publicDir, onLog }) {
    this.storage = storage;
    this.delivery = delivery;
    this.publicDir = publicDir;
    this.onLog = onLog || (() => {});
    this.server = null;
  }

  _send(res, status, obj) {
    const data = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(data);
  }

  _readBody(req) {
    return new Promise((resolve, reject) => {
      let body = '';
      req.on('data', (c) => {
        body += c;
        if (body.length > 5 * 1024 * 1024) reject(new Error('请求体过大'));
      });
      req.on('end', () => {
        if (!body) return resolve({});
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          reject(new Error('JSON 解析失败'));
        }
      });
      req.on('error', reject);
    });
  }

  async _handleApi(req, res, url) {
    const parts = url.pathname.split('/').filter(Boolean); // e.g. ['api','channels','3']
    const seg = parts[1] || '';
    const method = req.method;

    try {
      /* ---------- 统计 ---------- */
      if (seg === 'stats' && method === 'GET') {
        return this._send(res, 200, this.storage.stats());
      }

      /* ---------- 设置 ---------- */
      if (seg === 'settings' && method === 'GET') {
        return this._send(res, 200, this.storage.getSettings());
      }
      if (seg === 'settings' && method === 'PUT') {
        const body = await this._readBody(req);
        for (const [k, v] of Object.entries(body)) this.storage.setSetting(k, v);
        return this._send(res, 200, this.storage.getSettings());
      }

      /* ---------- 正则实时测试 ---------- */
      if (seg === 'rules' && parts[2] === 'test' && method === 'POST') {
        const body = await this._readBody(req);
        const field = body.field || 'message';
        const getter = matcher.FIELD_MAP[field] || matcher.FIELD_MAP.message;
        const sample = body.sample != null ? body.sample : '';
        const result = matcher.testRule(body.regex || '', field, sample);
        return this._send(res, 200, result);
      }

      /* ---------- 渠道 ---------- */
      if (seg === 'channels') {
        if (method === 'GET') {
          if (parts[2]) {
            const ch = this.storage.getChannel(Number(parts[2]));
            return ch ? this._send(res, 200, ch) : this._send(res, 404, { error: '未找到' });
          }
          return this._send(res, 200, this.storage.listChannels());
        }
        if (method === 'POST') {
          const b = await this._readBody(req);
          if (!b.name || !b.url) return this._send(res, 400, { error: 'name 和 url 必填' });
          const ch = this.storage.createChannel({
            name: b.name, url: b.url, method: b.method || 'POST',
            headers: b.headers || {}, body_template: b.body_template || null,
            enabled: b.enabled !== false,
          });
          return this._send(res, 201, ch);
        }
        if (parts[2] && (method === 'PUT' || method === 'DELETE')) {
          const id = Number(parts[2]);
          if (method === 'PUT') {
            const b = await this._readBody(req);
            const ch = this.storage.updateChannel(id, {
              name: b.name, url: b.url, method: b.method,
              headers: b.headers, body_template: b.body_template, enabled: b.enabled,
            });
            return ch ? this._send(res, 200, ch) : this._send(res, 404, { error: '未找到' });
          }
          const n = this.storage.deleteChannel(id);
          return this._send(res, 200, { deleted: n });
        }
      }

      /* ---------- 规则 ---------- */
      if (seg === 'rules') {
        if (method === 'GET') {
          if (parts[2]) {
            const r = this.storage.getRule(Number(parts[2]));
            return r ? this._send(res, 200, r) : this._send(res, 404, { error: '未找到' });
          }
          return this._send(res, 200, this.storage.listRules());
        }
        if (method === 'POST') {
          const b = await this._readBody(req);
          if (!b.name || !b.channel_id || !b.regex)
            return this._send(res, 400, { error: 'name、channel_id、regex 必填' });
          const v = matcher.validateRegex(b.regex);
          if (!v.valid) return this._send(res, 400, { error: '正则无效: ' + v.error });
          const r = this.storage.createRule({
            name: b.name, channel_id: Number(b.channel_id),
            match_field: b.match_field || 'message', regex: b.regex,
            enabled: b.enabled !== false, priority: b.priority || 100,
          });
          return this._send(res, 201, r);
        }
        if (parts[2] && (method === 'PUT' || method === 'DELETE')) {
          const id = Number(parts[2]);
          if (method === 'PUT') {
            const b = await this._readBody(req);
            if (b.regex !== undefined) {
              const v = matcher.validateRegex(b.regex);
              if (!v.valid) return this._send(res, 400, { error: '正则无效: ' + v.error });
            }
            const r = this.storage.updateRule(id, {
              name: b.name, channel_id: b.channel_id, match_field: b.match_field,
              regex: b.regex, enabled: b.enabled, priority: b.priority,
            });
            return r ? this._send(res, 200, r) : this._send(res, 404, { error: '未找到' });
          }
          const n = this.storage.deleteRule(id);
          return this._send(res, 200, { deleted: n });
        }
      }

      /* ---------- 接收日志 ---------- */
      if (seg === 'logs' && parts[2] === 'received' && method === 'GET') {
        const q = url.searchParams;
        const result = this.storage.listReceived({
          limit: parseInt(q.get('limit') || '200', 10),
          offset: parseInt(q.get('offset') || '0', 10),
          host: q.get('host') || undefined,
          severity: q.get('severity'),
          facility: q.get('facility'),
          q: q.get('q') || undefined,
          since: q.get('since') ? Number(q.get('since')) : undefined,
        });
        return this._send(res, 200, result);
      }

      /* ---------- 发送日志 ---------- */
      if (seg === 'logs' && parts[2] === 'sent' && method === 'GET') {
        const q = url.searchParams;
        const result = this.storage.listSent({
          limit: parseInt(q.get('limit') || '200', 10),
          offset: parseInt(q.get('offset') || '0', 10),
          status: q.get('status') || undefined,
          channel_id: q.get('channel_id') || undefined,
          rule_id: q.get('rule_id') || undefined,
          since: q.get('since') ? Number(q.get('since')) : undefined,
        });
        return this._send(res, 200, result);
      }

      return this._send(res, 404, { error: '未知接口' });
    } catch (e) {
      this.onLog('error', 'API 错误: ' + e.message);
      return this._send(res, 500, { error: e.message });
    }
  }

  _serveStatic(req, res, url) {
    let pathname = decodeURIComponent(url.pathname);
    if (pathname === '/') pathname = '/index.html';
    // 防目录穿越
    const safePath = path
      .normalize(pathname)
      .replace(/^(\.\.[/\\])+/, '')
      .replace(/^[/\\]+/, '');
    const filePath = path.join(this.publicDir, safePath);
    if (!filePath.startsWith(this.publicDir)) {
      res.writeHead(403); return res.end('Forbidden');
    }
    fs.readFile(filePath, (err, data) => {
      if (err) {
        // SPA 兜底：返回 index.html
        fs.readFile(path.join(this.publicDir, 'index.html'), (e2, d2) => {
          if (e2) { res.writeHead(404); return res.end('Not found'); }
          res.writeHead(200, { 'Content-Type': MIME['.html'] });
          res.end(d2);
        });
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      res.end(data);
    });
  }

  start(port, host) {
    host = host || process.env.HTTP_HOST || '0.0.0.0';
    this.server = http.createServer((req, res) => {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      if (url.pathname.startsWith('/api/')) {
        this._handleApi(req, res, url);
      } else {
        this._serveStatic(req, res, url);
      }
    });
    this.server.listen(port, host, () => {
      this.onLog('info', `管理后台已启动: http://${host}:${port}（监听所有网络接口）`);
    });
    this.server.on('error', (e) => this.onLog('error', 'HTTP 服务错误: ' + e.message));
  }

  stop() {
    if (this.server) this.server.close();
  }
}

module.exports = { AdminServer };
