'use strict';

/**
 * Syslog 接收层
 *  - UDP：监听 SYSLOG_UDP_PORT，每个数据报为一条消息
 *  - TCP：监听 SYSLOG_TCP_PORT，按 LF 换行分帧（最常见的非透明帧）
 *  - 解析 RFC3164(BSD) 与 RFC5424 两种格式，提取 PRI(facility/severity)、host、app、message
 *  - 解析成功后调用 onMessage(parsed) 回调（由上层写入存储并触发匹配/投递）
 */

const dgram = require('dgram');
const net = require('net');

const FACILITY_NAMES = [
  'kern', 'user', 'mail', 'daemon', 'auth', 'syslog', 'lpr', 'news',
  'uucp', 'cron', 'authpriv', 'ftp', 'ntp', 'audit', 'alert', 'clock',
  'local0', 'local1', 'local2', 'local3', 'local4', 'local5', 'local6', 'local7',
];
const SEVERITY_NAMES = [
  'emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug',
];

function facilityName(f) {
  return FACILITY_NAMES[f] !== undefined ? FACILITY_NAMES[f] : String(f);
}
function severityName(s) {
  return SEVERITY_NAMES[s] !== undefined ? SEVERITY_NAMES[s] : String(s);
}

/**
 * 解析单条 syslog 文本。
 * @param {string} raw 原始消息文本
 * @returns {object} { facility, severity, host, app, message, ts, raw }
 */
function parseSyslog(raw) {
  let str = raw;
  // 去掉结尾的 NUL / CR / LF
  str = str.replace(/[\u0000\r\n]+$/, '');

  let facility = null;
  let severity = null;
  let rest = str;
  let ts = null;

  // PRI: <N>
  const priMatch = str.match(/^<(\d{1,3})>/);
  if (priMatch) {
    const pri = parseInt(priMatch[1], 10);
    facility = Math.floor(pri / 8);
    severity = pri % 8;
    rest = str.slice(priMatch[0].length);
  }

  // 判断 RFC5424（版本号 + 空格，如 "1 "）还是 RFC3164
  const verMatch = rest.match(/^(\d+) /);
  if (verMatch && /^1$/.test(verMatch[1])) {
    // RFC5424: <PRI>VERSION SP TIMESTAMP SP HOSTNAME SP APP-NAME SP PROCID SP MSGID SP [SD] MSG
    const parts = rest.split(' ');
    // parts[0]=version, parts[1]=timestamp, parts[2]=host, parts[3]=app, parts[4]=procid, parts[5]=msgid, parts[6]=structured-data, rest=msg
    const host = parts[2] || '';
    const app = parts[3] || '';
    let msg = parts.slice(6).join(' ');
    // 结构化数据以 "-" 或 "[...]" 表示，MSG 以空格后的第一个非 SD 部分开始
    // 简化处理：找到第一个 " - " 之后的内容或结构化数据结束位置
    const sdIdx = rest.indexOf(' - ');
    if (sdIdx >= 0) {
      const after = rest.slice(sdIdx + 3);
      // after 可能是 " - msg" 或 "<SD> msg"
      if (after.startsWith('-')) msg = after.slice(1).trim();
      else msg = after.trim();
    }
    ts = parseTimestamp(parts[1]);
    return {
      facility, severity,
      host: host || null,
      app: app || null,
      message: msg || null,
      ts,
      raw: str,
    };
  }

  // RFC3164: <PRI>Mmm dd hh:mm:ss HOST TAG: MSG
  const m3164 = rest.match(/^([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\S+)\s+(.*)$/s);
  if (m3164) {
    const mon = m3164[1];
    const day = m3164[2];
    const hh = m3164[3], mm = m3164[4], ss = m3164[5];
    const host = m3164[6];
    let remainder = m3164[7];
    // TAG 形式： app[pid]: 或 app: 或 app:
    let app = null;
    const tagMatch = remainder.match(/^([\w\-.]+)(?:\[(\d+)\])?:\s?(.*)$/s);
    let message = remainder;
    if (tagMatch) {
      app = tagMatch[1];
      message = tagMatch[3];
    }
    const monthMap = { Jan:0,Feb:1,Mar:2,Apr:3,May:4,Jun:5,Jul:6,Aug:7,Sep:8,Oct:9,Nov:10,Dec:11 };
    if (monthMap[mon] !== undefined) {
      const year = new Date().getFullYear();
      ts = new Date(year, monthMap[mon], parseInt(day,10), parseInt(hh,10), parseInt(mm,10), parseInt(ss,10)).getTime();
    }
    return {
      facility, severity,
      host: host || null,
      app: app || null,
      message: message || null,
      ts,
      raw: str,
    };
  }

  // 无法识别结构化格式：整条作为 message
  return {
    facility, severity,
    host: null,
    app: null,
    message: rest || null,
    ts: null,
    raw: str,
  };
}

function parseTimestamp(s) {
  if (!s || s === '-') return null;
  const t = Date.parse(s);
  return isNaN(t) ? null : t;
}

class SyslogServer {
  constructor({ udpPort, tcpPort, onMessage, onError }) {
    this.udpPort = udpPort;
    this.tcpPort = tcpPort;
    this.onMessage = onMessage || (() => {});
    this.onError = onError || (() => {});
    this.udp = null;
    this.tcp = null;
    this._tcpBuffers = new WeakMap();
  }

  _handle(parsed, sourceIp) {
    const receivedAt = Date.now();
    this.onMessage({
      ...parsed,
      received_at: receivedAt,
      source_ip: sourceIp,
    });
  }

  start() {
    this._startUdp();
    if (this.tcpPort) this._startTcp();
  }

  _startUdp() {
    if (!this.udpPort) return;
    this.udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.udp.on('message', (msg, rinfo) => {
      try {
        const text = msg.toString('utf8');
        const parsed = parseSyslog(text);
        this._handle(parsed, rinfo.address);
      } catch (e) {
        this.onError(e);
      }
    });
    this.udp.on('error', (e) => this.onError(e));
    this.udp.bind(this.udpPort, () => {
      // 绑定成功（端口可能需要管理员权限，失败会在 error 事件抛出）
      void 0;
    });
  }

  _startTcp() {
    if (!this.tcpPort) return;
    this.tcp = net.createServer((socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        // 按 LF 分帧
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          try {
            const parsed = parseSyslog(line);
            this._handle(parsed, socket.remoteAddress);
          } catch (e) {
            this.onError(e);
          }
        }
      });
      socket.on('error', (e) => this.onError(e));
    });
    this.tcp.on('error', (e) => this.onError(e));
    this.tcp.listen(this.tcpPort, () => {
      void 0;
    });
  }

  stop() {
    if (this.udp) try { this.udp.close(); } catch (_) {}
    if (this.tcp) try { this.tcp.close(); } catch (_) {}
  }
}

module.exports = { SyslogServer, parseSyslog, facilityName, severityName };
