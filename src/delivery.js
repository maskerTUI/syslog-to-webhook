'use strict';

/**
 * Webhook 投递层
 *  - 基于内存队列异步发送，不阻塞接收主流程
 *  - 失败指数退避重试（默认 3 次）
 *  - 每次发送把结果写入 sent_logs（成功/失败/http状态/响应/耗时）
 *  - 支持自定义 body_template（简单的 {{field}} 占位替换）；缺省情况下只发送收到的原始报文(原文)，不附加任何额外字段
 */

const http = require('http');
const https = require('https');
const { URL } = require('url');

const MAX_RETRIES = 3;

class Delivery {
  constructor(storage, { concurrency = 8, onLog } = {}) {
    this.storage = storage;
    this.concurrency = concurrency;
    this.onLog = onLog || (() => {}); // (level, msg)
    this.queue = [];
    this.running = 0;
    this._paused = false;
  }

  /** 入队一条待发送任务 */
  enqueue(task) {
    this.queue.push(task);
    this._pump();
  }

  _pump() {
    if (this._paused) return;
    while (this.running < this.concurrency && this.queue.length > 0) {
      const task = this.queue.shift();
      this.running++;
      this._process(task)
        .catch((e) => this.onLog('error', 'delivery process error: ' + e.message))
        .finally(() => {
          this.running--;
          this._pump();
        });
    }
  }

  async _process(task) {
    const { channel, hit, receivedLog } = task;
    const rule = hit.rule;
    let attempt = 0;
    let lastErr = null;
    let lastStatus = null;
    let lastResp = null;

    while (attempt <= MAX_RETRIES) {
      const start = Date.now();
      try {
        const res = await this._sendOnce(channel, receivedLog, rule, hit);
        lastStatus = res.status;
        lastResp = res.body;
        if (res.status >= 200 && res.status < 300) {
          this._record({
            received_log_id: receivedLog.id ?? null,
            rule_id: rule.id,
            channel_id: channel.id,
            status: 'success',
            http_status: res.status,
            response: res.body,
            duration_ms: Date.now() - start,
          });
          return;
        }
        // 4xx 一般无需重试
        if (res.status >= 400 && res.status < 500) {
          lastErr = `HTTP ${res.status}`;
          break;
        }
        lastErr = `HTTP ${res.status}`;
      } catch (e) {
        lastErr = e.message;
      }
      attempt++;
      if (attempt <= MAX_RETRIES) {
        const backoff = Math.min(1000 * 2 ** (attempt - 1), 8000);
        await new Promise((r) => setTimeout(r, backoff));
      }
    }

    this._record({
      received_log_id: receivedLog.id ?? null,
      rule_id: rule.id,
      channel_id: channel.id,
      status: 'failed',
      http_status: lastStatus,
      response: lastResp,
      error: lastErr,
      duration_ms: null,
    });
  }

  _buildPayload(channel, receivedLog, rule, hit) {
    if (channel.body_template && channel.body_template.trim()) {
      try {
        return this._renderTemplate(channel.body_template, receivedLog, rule, hit);
      } catch (e) {
        this.onLog('warn', 'body_template 渲染失败，回退原始报文: ' + e.message);
      }
    }
    // 默认：只发送收到的原始报文（原文），不附加任何额外字段
    return receivedLog.raw ?? receivedLog.message ?? '';
  }

  _renderTemplate(tpl, receivedLog, rule, hit) {
    // 支持 {{field}} 占位，field 为 receivedLog 字段或 rule.name / hit.matchedText
    const ctx = {
      ...receivedLog,
      rule_name: rule.name,
      matched: hit.matchedText,
    };
    const rendered = tpl.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) =>
      ctx[k] !== undefined && ctx[k] !== null ? String(ctx[k]) : ''
    );
    // 尝试解析为 JSON，失败则作为纯文本发送
    try {
      return JSON.parse(rendered);
    } catch (_) {
      return rendered;
    }
  }

  _sendOnce(channel, receivedLog, rule, hit) {
    return new Promise((resolve, reject) => {
      let url;
      try {
        url = new URL(channel.url);
      } catch (e) {
        return reject(new Error('无效的 webhook URL: ' + e.message));
      }
      const lib = url.protocol === 'https:' ? https : http;
      const payload = this._buildPayload(channel, receivedLog, rule, hit);
      const bodyStr =
        typeof payload === 'string' ? payload : JSON.stringify(payload);

      let headers = {};
      try {
        headers = JSON.parse(channel.headers || '{}');
      } catch (_) {
        headers = {};
      }
      if (!headers['Content-Type'] && !headers['content-type']) {
        headers['Content-Type'] =
          typeof payload === 'string' ? 'text/plain' : 'application/json';
      }
      headers['Content-Length'] = Buffer.byteLength(bodyStr);

      const req = lib.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || (url.protocol === 'https:' ? 443 : 80),
          path: url.pathname + url.search,
          method: (channel.method || 'POST').toUpperCase(),
          headers,
          timeout: 10000,
        },
        (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => resolve({ status: res.statusCode, body: data.slice(0, 2000) }));
        }
      );
      req.on('timeout', () => req.destroy(new Error('请求超时')));
      req.on('error', (e) => reject(e));
      req.write(bodyStr);
      req.end();
    });
  }

  _record(rec) {
    rec.created_at = Date.now();
    this.storage.insertSent(rec);
  }

  pause() { this._paused = true; }
  resume() { this._paused = false; this._pump(); }
}

module.exports = { Delivery };
