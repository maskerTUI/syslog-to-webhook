'use strict';

/**
 * 留存清理
 *  - 接收日志：保留 retention_received_hours（默认 24）小时
 *  - 发送日志：保留 retention_sent_days（默认 30）天
 *  - 通过定时器周期性执行（默认每分钟检查一次）
 */

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

class Retention {
  constructor(storage, { intervalMs = 60 * 1000, onLog } = {}) {
    this.storage = storage;
    this.intervalMs = intervalMs;
    this.onLog = onLog || (() => {});
    this.timer = null;
  }

  _getHours() {
    const v = parseInt(this.storage.getSetting('retention_received_hours'), 10);
    return isNaN(v) ? 24 : v;
  }
  _getDays() {
    const v = parseInt(this.storage.getSetting('retention_sent_days'), 10);
    return isNaN(v) ? 30 : v;
  }

  runOnce() {
    const now = Date.now();
    const recvBefore = now - this._getHours() * HOUR;
    const sentBefore = now - this._getDays() * DAY;
    const recvDel = this.storage.cleanupReceived(recvBefore);
    const sentDel = this.storage.cleanupSent(sentBefore);
    this.onLog('info', `留存清理：删除接收日志 ${recvDel} 条(>${this._getHours()}h)，发送日志 ${sentDel} 条(>${this._getDays()}d)`);
    return { recvDel, sentDel };
  }

  start() {
    // 启动即执行一次，之后周期性
    try { this.runOnce(); } catch (e) { this.onLog('error', '留存清理异常: ' + e.message); }
    this.timer = setInterval(() => {
      try { this.runOnce(); } catch (e) { this.onLog('error', '留存清理异常: ' + e.message); }
    }, this.intervalMs);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }
}

module.exports = { Retention };
