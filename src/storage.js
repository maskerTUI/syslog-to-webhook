'use strict';

/**
 * 存储层：基于 node:sqlite 的轻量封装。
 * 负责所有持久化：渠道、规则、接收日志、发送日志、设置、留存清理。
 */

const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');

class Storage {
  constructor(dbPath) {
    this.dbPath = dbPath;
  }

  init() {
    const dir = path.dirname(this.dbPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    this.db = new DatabaseSync(this.dbPath);
    // WAL 提升并发读写性能
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this._createSchema();
    this._seedSettings();
  }

  _createSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key   TEXT PRIMARY KEY,
        value TEXT
      );

      CREATE TABLE IF NOT EXISTS channels (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        name         TEXT NOT NULL,
        url          TEXT NOT NULL,
        method       TEXT NOT NULL DEFAULT 'POST',
        headers      TEXT NOT NULL DEFAULT '{}',
        body_template TEXT,
        enabled      INTEGER NOT NULL DEFAULT 1,
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS rules (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        name        TEXT NOT NULL,
        channel_id  INTEGER NOT NULL,
        match_field TEXT NOT NULL DEFAULT 'message',
        regex       TEXT NOT NULL,
        enabled     INTEGER NOT NULL DEFAULT 1,
        priority    INTEGER NOT NULL DEFAULT 100,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS received_logs (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        ts          INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        facility    INTEGER,
        severity    INTEGER,
        host        TEXT,
        app         TEXT,
        message     TEXT,
        raw         TEXT,
        source_ip   TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_received_received_at ON received_logs(received_at);
      CREATE INDEX IF NOT EXISTS idx_received_host ON received_logs(host);

      CREATE TABLE IF NOT EXISTS sent_logs (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        received_log_id INTEGER,
        rule_id       INTEGER,
        channel_id    INTEGER,
        status        TEXT NOT NULL,
        http_status   INTEGER,
        response      TEXT,
        error         TEXT,
        duration_ms   INTEGER,
        created_at    INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sent_created_at ON sent_logs(created_at);
      CREATE INDEX IF NOT EXISTS idx_sent_channel ON sent_logs(channel_id);
    `);
  }

  _seedSettings() {
    const defaults = {
      retention_received_hours: '24',
      retention_sent_days: '30',
      syslog_udp_port: '514',
      syslog_tcp_port: '514',
      http_port: '3008',
    };
    const now = Date.now();
    const stmt = this.db.prepare(
      'INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)'
    );
    for (const [k, v] of Object.entries(defaults)) stmt.run(k, v);

    // 首次启动且没有任何渠道/规则时，写入一个示例，方便用户理解结构
    const chCount = this.db.prepare('SELECT count(*) c FROM channels').get().c;
    if (chCount === 0) {
      this.createChannel({
        name: '示例-钉钉机器人',
        url: 'https://example.com/webhook/your-token',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        enabled: 0,
      });
      const ch = this.db.prepare('SELECT id FROM channels ORDER BY id DESC LIMIT 1').get();
      this.createRule({
        name: '示例-错误日志',
        channel_id: ch.id,
        match_field: 'message',
        regex: '(?i)\\b(error|fail|critical|alert)\\b',
        enabled: 0,
        priority: 100,
      });
    }
    void now;
  }

  /* ---------------- 设置 ---------------- */
  getSetting(key) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? row.value : null;
  }

  getSettings() {
    const rows = this.db.prepare('SELECT key, value FROM settings').all();
    const out = {};
    for (const r of rows) out[r.key] = r.value;
    return out;
  }

  setSetting(key, value) {
    this.db
      .prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, String(value));
  }

  /* ---------------- 渠道 ---------------- */
  listChannels() {
    return this.db.prepare('SELECT * FROM channels ORDER BY id').all();
  }

  getChannel(id) {
    return this.db.prepare('SELECT * FROM channels WHERE id = ?').get(id);
  }

  createChannel({ name, url, method = 'POST', headers = {}, body_template = null, enabled = 1 }) {
    const now = Date.now();
    const res = this.db
      .prepare(
        `INSERT INTO channels(name, url, method, headers, body_template, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(name, url, method, JSON.stringify(headers), body_template, enabled ? 1 : 0, now, now);
    return this.getChannel(res.lastInsertRowid);
  }

  updateChannel(id, patch) {
    const cur = this.getChannel(id);
    if (!cur) return null;
    const name = patch.name ?? cur.name;
    const url = patch.url ?? cur.url;
    const method = patch.method ?? cur.method;
    const headers = patch.headers !== undefined ? JSON.stringify(patch.headers) : cur.headers;
    const body_template = patch.body_template !== undefined ? patch.body_template : cur.body_template;
    const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cur.enabled;
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE channels SET name=?, url=?, method=?, headers=?, body_template=?, enabled=?, updated_at=? WHERE id=?`
      )
      .run(name, url, method, headers, body_template, enabled, now, id);
    return this.getChannel(id);
  }

  deleteChannel(id) {
    // 一并删除关联规则
    this.db.prepare('DELETE FROM rules WHERE channel_id = ?').run(id);
    return this.db.prepare('DELETE FROM channels WHERE id = ?').run(id).changes;
  }

  /* ---------------- 规则 ---------------- */
  listRules() {
    return this.db
      .prepare(
        `SELECT r.*, c.name AS channel_name, c.enabled AS channel_enabled
         FROM rules r LEFT JOIN channels c ON c.id = r.channel_id
         ORDER BY r.priority ASC, r.id ASC`
      )
      .all();
  }

  getRule(id) {
    return this.db
      .prepare(
        `SELECT r.*, c.name AS channel_name FROM rules r LEFT JOIN channels c ON c.id = r.channel_id WHERE r.id = ?`
      )
      .get(id);
  }

  createRule({ name, channel_id, match_field = 'message', regex, enabled = 1, priority = 100 }) {
    const now = Date.now();
    const res = this.db
      .prepare(
        `INSERT INTO rules(name, channel_id, match_field, regex, enabled, priority, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(name, channel_id, match_field, regex, enabled ? 1 : 0, priority, now, now);
    return this.getRule(res.lastInsertRowid);
  }

  updateRule(id, patch) {
    const cur = this.getRule(id);
    if (!cur) return null;
    const name = patch.name ?? cur.name;
    const channel_id = patch.channel_id ?? cur.channel_id;
    const match_field = patch.match_field ?? cur.match_field;
    const regex = patch.regex ?? cur.regex;
    const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cur.enabled;
    const priority = patch.priority !== undefined ? patch.priority : cur.priority;
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE rules SET name=?, channel_id=?, match_field=?, regex=?, enabled=?, priority=?, updated_at=? WHERE id=?`
      )
      .run(name, channel_id, match_field, regex, enabled, priority, now, id);
    return this.getRule(id);
  }

  deleteRule(id) {
    return this.db.prepare('DELETE FROM rules WHERE id = ?').run(id).changes;
  }

  /* ---------------- 接收日志 ---------------- */
  insertReceived(log) {
    // ts 可能为空（消息不含可解析的时间戳）：用 received_at 兜底，避免 NOT NULL 约束导致整条插入失败
    const ts = (typeof log.ts === 'number' && !isNaN(log.ts)) ? log.ts : log.received_at;
    const res = this.db
      .prepare(
        `INSERT INTO received_logs(ts, received_at, facility, severity, host, app, message, raw, source_ip)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        ts,
        log.received_at,
        log.facility,
        log.severity,
        log.host ?? null,
        log.app ?? null,
        log.message ?? null,
        log.raw ?? null,
        log.source_ip ?? null
      );
    return res.lastInsertRowid;
  }

  /**
   * 查询接收日志；默认只返回近 24h（受 retention 约束，老数据已被清理）。
   */
  listReceived({ limit = 200, offset = 0, host, severity, facility, q, since } = {}) {
    const where = [];
    const params = [];
    if (host) { where.push('host = ?'); params.push(host); }
    if (severity !== undefined && severity !== null && severity !== '') { where.push('severity = ?'); params.push(Number(severity)); }
    if (facility !== undefined && facility !== null && facility !== '') { where.push('facility = ?'); params.push(Number(facility)); }
    if (q) { where.push('(message LIKE ? OR host LIKE ? OR raw LIKE ?)'); params.push(`%${q}%`, `%${q}%`, `%${q}%`); }
    if (since) { where.push('received_at >= ?'); params.push(Number(since)); }
    const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const rows = this.db
      .prepare(`SELECT * FROM received_logs ${w} ORDER BY received_at DESC LIMIT ? OFFSET ?`)
      .all(...params, Number(limit), Number(offset));
    const total = this.db.prepare(`SELECT count(*) c FROM received_logs ${w}`).get(...params).c;
    return { rows, total };
  }

  countReceived() {
    return this.db.prepare('SELECT count(*) c FROM received_logs').get().c;
  }

  /* ---------------- 发送日志 ---------------- */
  insertSent(log) {
    const res = this.db
      .prepare(
        `INSERT INTO sent_logs(received_log_id, rule_id, channel_id, status, http_status, response, error, duration_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        log.received_log_id ?? null,
        log.rule_id ?? null,
        log.channel_id ?? null,
        log.status,
        log.http_status ?? null,
        log.response ?? null,
        log.error ?? null,
        log.duration_ms ?? null,
        log.created_at
      );
    return res.lastInsertRowid;
  }

  listSent({ limit = 200, offset = 0, status, channel_id, rule_id, since } = {}) {
    const where = [];
    const params = [];
    if (status) { where.push('status = ?'); params.push(status); }
    if (channel_id) { where.push('channel_id = ?'); params.push(Number(channel_id)); }
    if (rule_id) { where.push('rule_id = ?'); params.push(Number(rule_id)); }
    if (since) { where.push('created_at >= ?'); params.push(Number(since)); }
    const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const rows = this.db
      .prepare(`SELECT * FROM sent_logs ${w} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
      .all(...params, Number(limit), Number(offset));
    const total = this.db.prepare(`SELECT count(*) c FROM sent_logs ${w}`).get(...params).c;
    return { rows, total };
  }

  countSent() {
    return this.db.prepare('SELECT count(*) c FROM sent_logs').get().c;
  }

  /* ---------------- 留存清理 ---------------- */
  cleanupReceived(beforeMs) {
    return this.db.prepare('DELETE FROM received_logs WHERE received_at < ?').run(beforeMs).changes;
  }

  cleanupSent(beforeMs) {
    return this.db.prepare('DELETE FROM sent_logs WHERE created_at < ?').run(beforeMs).changes;
  }

  /* ---------------- 统计 ---------------- */
  stats() {
    const receivedTotal = this.countReceived();
    const sentTotal = this.countSent();
    const sentSuccess = this.db.prepare("SELECT count(*) c FROM sent_logs WHERE status='success'").get().c;
    const sentFailed = this.db.prepare("SELECT count(*) c FROM sent_logs WHERE status='failed'").get().c;
    const channels = this.db.prepare('SELECT count(*) c FROM channels').get().c;
    const rules = this.db.prepare('SELECT count(*) c FROM rules WHERE enabled=1').get().c;
    // 近 24h 接收量
    const dayAgo = Date.now() - 24 * 3600 * 1000;
    const received24h = this.db.prepare('SELECT count(*) c FROM received_logs WHERE received_at >= ?').get(dayAgo).c;
    const sent24h = this.db.prepare("SELECT count(*) c FROM sent_logs WHERE created_at >= ? AND status='success'").get(dayAgo).c;
    return { receivedTotal, sentTotal, sentSuccess, sentFailed, channels, rules, received24h, sent24h };
  }

  close() {
    if (this.db) this.db.close();
  }
}

module.exports = Storage;
