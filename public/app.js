'use strict';

/* ============ 基础工具 ============ */
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));
const esc = (s) =>
  String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const SEV = ['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug'];
const FIELD_LABELS = { message: 'message', whole: 'raw', host: 'host', app: 'app', source_ip: '源IP' };

async function api(method, path, body) {
  const opt = { method, headers: {} };
  if (body !== undefined) {
    opt.headers['Content-Type'] = 'application/json';
    opt.body = JSON.stringify(body);
  }
  const res = await fetch('/api' + path, opt);
  let data = null;
  try { data = await res.json(); } catch (_) {}
  if (!res.ok) throw new Error((data && data.error) || ('HTTP ' + res.status));
  return data;
}

let toastTimer = null;
function toast(msg, type) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast show ' + (type || '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = 'toast'), 2600);
}

/* ============ 导航 ============ */
$$('#nav a').forEach((a) => {
  a.addEventListener('click', () => {
    $$('#nav a').forEach((x) => x.classList.remove('active'));
    a.classList.add('active');
    $$('.page').forEach((p) => p.classList.remove('active'));
    $('#page-' + a.dataset.page).classList.add('active');
    loadPage(a.dataset.page);
  });
});

async function loadPage(page) {
  if (page === 'overview') loadOverview();
  else if (page === 'channels') loadChannels();
  else if (page === 'rules') loadRules();
  else if (page === 'received') loadReceived();
  else if (page === 'sent') loadSent();
  else if (page === 'settings') loadSettings();
}

/* ============ 概览 ============ */
async function loadOverview() {
  try {
    const s = await api('GET', '/stats');
    $('#statCards').innerHTML = `
      <div class="card"><div class="label">当前接收日志(留存内)</div><div class="value blue">${s.receivedTotal}</div></div>
      <div class="card"><div class="label">近24h接收</div><div class="value">${s.received24h}</div></div>
      <div class="card"><div class="label">发送总数</div><div class="value">${s.sentTotal}</div></div>
      <div class="card"><div class="label">发送成功</div><div class="value green">${s.sentSuccess}</div></div>
      <div class="card"><div class="label">发送失败</div><div class="value ${s.sentFailed ? 'red' : ''}">${s.sentFailed}</div></div>
      <div class="card"><div class="label">启用渠道 / 规则</div><div class="value">${s.channels} / ${s.rules}</div></div>
    `;
  } catch (e) { toast(e.message, 'err'); }

  try {
    const r = await api('GET', '/logs/received?limit=10');
    const rows = r.rows.map((x) => `
      <tr>
        <td class="mono">${new Date(x.received_at).toLocaleString()}</td>
        <td>${esc(x.host || '-')}</td>
        <td>${esc(x.app || '-')}</td>
        <td><span class="badge muted">${SEV[x.severity] ?? x.severity}</span></td>
        <td class="msg">${esc(x.message || x.raw || '')}</td>
      </tr>`).join('');
    $('#recentReceived').innerHTML = rows || '<div class="empty">暂无接收日志</div>';
  } catch (e) {}

  try {
    const r = await api('GET', '/logs/sent?limit=10');
    const rows = r.rows.map((x) => `
      <tr>
        <td class="mono">${new Date(x.created_at).toLocaleString()}</td>
        <td><span class="badge ${x.status === 'success' ? 'ok' : 'fail'}">${x.status}</span></td>
        <td>${x.http_status ?? '-'}</td>
        <td>#${x.channel_id}</td>
        <td>#${x.rule_id}</td>
        <td class="msg">${esc(x.error || '-')}</td>
      </tr>`).join('');
    $('#recentSent').innerHTML = rows || '<div class="empty">暂无发送记录</div>';
  } catch (e) {}
}

/* ============ 渠道 ============ */
async function loadChannels() {
  try {
    const list = await api('GET', '/channels');
    const body = $('#channelRows');
    if (!list.length) { body.innerHTML = ''; $('#channelEmpty').style.display = 'block'; return; }
    $('#channelEmpty').style.display = 'none';
    body.innerHTML = list.map((c) => `
      <tr>
        <td>${c.id}</td>
        <td>${esc(c.name)}</td>
        <td class="msg mono">${esc(c.url)}</td>
        <td>${esc(c.method)}</td>
        <td><span class="badge ${c.enabled ? 'on' : 'off'}">${c.enabled ? '启用' : '停用'}</span></td>
        <td>
          <button class="btn secondary sm" onclick="editChannel(${c.id})">编辑</button>
          <button class="btn danger sm" onclick="delChannel(${c.id})">删除</button>
        </td>
      </tr>`).join('');
  } catch (e) { toast(e.message, 'err'); }
}

function openChannelModal() {
  $('#channelModalTitle').textContent = '新建渠道';
  $('#chId').value = '';
  $('#chName').value = ''; $('#chUrl').value = '';
  $('#chMethod').value = 'POST'; $('#chEnabled').value = '1';
  $('#chHeaders').value = '{"Content-Type":"application/json"}';
  $('#chTemplate').value = '';
  $('#channelModal').classList.add('active');
}
async function editChannel(id) {
  const c = await api('GET', '/channels/' + id);
  $('#channelModalTitle').textContent = '编辑渠道';
  $('#chId').value = c.id;
  $('#chName').value = c.name; $('#chUrl').value = c.url;
  $('#chMethod').value = c.method; $('#chEnabled').value = c.enabled ? '1' : '0';
  $('#chHeaders').value = c.headers || '{}';
  $('#chTemplate').value = c.body_template || '';
  $('#channelModal').classList.add('active');
}
async function delChannel(id) {
  if (!confirm('确认删除该渠道？关联规则也会一并删除。')) return;
  try { await api('DELETE', '/channels/' + id); toast('已删除', 'ok'); loadChannels(); loadOverview(); }
  catch (e) { toast(e.message, 'err'); }
}
$('#btnAddChannel').addEventListener('click', openChannelModal);
$('#chSave').addEventListener('click', async () => {
  const id = $('#chId').value;
  let headers = {};
  try { headers = JSON.parse($('#chHeaders').value || '{}'); }
  catch (e) { return toast('请求头不是合法 JSON', 'err'); }
  const payload = {
    name: $('#chName').value.trim(),
    url: $('#chUrl').value.trim(),
    method: $('#chMethod').value,
    headers,
    body_template: $('#chTemplate').value.trim() || null,
    enabled: $('#chEnabled').value === '1',
  };
  if (!payload.name || !payload.url) return toast('名称和 URL 必填', 'err');
  try {
    if (id) await api('PUT', '/channels/' + id, payload);
    else await api('POST', '/channels', payload);
    toast('已保存', 'ok');
    $('#channelModal').classList.remove('active');
    loadChannels(); loadOverview();
  } catch (e) { toast(e.message, 'err'); }
});

/* ============ 规则 ============ */
let channelOptionsCache = [];
async function loadRules() {
  try {
    const [rules, channels] = await Promise.all([api('GET', '/rules'), api('GET', '/channels')]);
    channelOptionsCache = channels;
    const cname = {}; channels.forEach((c) => (cname[c.id] = c.name));
    const body = $('#ruleRows');
    if (!rules.length) { body.innerHTML = ''; $('#ruleEmpty').style.display = 'block'; return; }
    $('#ruleEmpty').style.display = 'none';
    body.innerHTML = rules.map((r) => `
      <tr>
        <td>${r.priority}</td>
        <td>${esc(r.name)}</td>
        <td><span class="badge muted">${esc(FIELD_LABELS[r.match_field] || r.match_field)}</span></td>
        <td class="mono">${esc(r.regex)}</td>
        <td>${esc(cname[r.channel_id] || '?')} ${r.channel_enabled ? '' : '<span class="badge off">渠道停用</span>'}</td>
        <td><span class="badge ${r.enabled ? 'on' : 'off'}">${r.enabled ? '启用' : '停用'}</span></td>
        <td>
          <button class="btn secondary sm" onclick="editRule(${r.id})">编辑</button>
          <button class="btn danger sm" onclick="delRule(${r.id})">删除</button>
        </td>
      </tr>`).join('');
  } catch (e) { toast(e.message, 'err'); }
}

function fillChannelSelect(sel) {
  sel.innerHTML = channelOptionsCache.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
}
function openRuleModal() {
  $('#ruleModalTitle').textContent = '新建规则';
  $('#ruleId').value = '';
  $('#ruleName').value = ''; $('#rulePriority').value = '100';
  $('#ruleField').value = 'message';
  fillChannelSelect($('#ruleChannel'));
  $('#ruleRegex').value = ''; $('#ruleSample').value = '';
  $('#ruleEnabled').value = '1';
  $('#ruleTestResult').style.display = 'none';
  $('#ruleModal').classList.add('active');
}
async function editRule(id) {
  const r = await api('GET', '/rules/' + id);
  $('#ruleModalTitle').textContent = '编辑规则';
  $('#ruleId').value = r.id;
  $('#ruleName').value = r.name; $('#rulePriority').value = r.priority;
  $('#ruleField').value = r.match_field;
  fillChannelSelect($('#ruleChannel'));
  $('#ruleChannel').value = r.channel_id;
  $('#ruleRegex').value = r.regex;
  $('#ruleSample').value = ''; $('#ruleEnabled').value = r.enabled ? '1' : '0';
  $('#ruleTestResult').style.display = 'none';
  $('#ruleModal').classList.add('active');
}
async function delRule(id) {
  if (!confirm('确认删除该规则？')) return;
  try { await api('DELETE', '/rules/' + id); toast('已删除', 'ok'); loadRules(); loadOverview(); }
  catch (e) { toast(e.message, 'err'); }
}
$('#btnAddRule').addEventListener('click', openRuleModal);
$('#ruleTest').addEventListener('click', async () => {
  const box = $('#ruleTestResult');
  box.style.display = 'block';
  try {
    const r = await api('POST', '/rules/test', {
      regex: $('#ruleRegex').value,
      field: $('#ruleField').value,
      sample: $('#ruleSample').value,
    });
    if (r.error) { box.className = 'test-result err'; box.textContent = '正则错误: ' + r.error; return; }
    if (r.matched) {
      box.className = 'test-result hit';
      box.textContent = '✓ 命中\n匹配文本: ' + r.matchedText + '\n捕获组: ' + JSON.stringify(r.groups);
    } else {
      box.className = 'test-result miss';
      box.textContent = '✗ 未命中';
    }
  } catch (e) { box.className = 'test-result err'; box.textContent = e.message; }
});
$('#ruleSave').addEventListener('click', async () => {
  const id = $('#ruleId').value;
  const payload = {
    name: $('#ruleName').value.trim(),
    channel_id: Number($('#ruleChannel').value),
    match_field: $('#ruleField').value,
    regex: $('#ruleRegex').value.trim(),
    priority: Number($('#rulePriority').value || 100),
    enabled: $('#ruleEnabled').value === '1',
  };
  if (!payload.name || !payload.regex) return toast('名称和正则必填', 'err');
  try {
    if (id) await api('PUT', '/rules/' + id, payload);
    else await api('POST', '/rules', payload);
    toast('已保存', 'ok');
    $('#ruleModal').classList.remove('active');
    loadRules(); loadOverview();
  } catch (e) { toast(e.message, 'err'); }
});

/* ============ 接收日志 ============ */
let recvPage = 0;
const PAGE = 50;
async function loadReceived() {
  const q = $('#fRecvQ').value.trim();
  const host = $('#fRecvHost').value.trim();
  const sev = $('#fRecvSev').value;
  const params = new URLSearchParams({ limit: PAGE, offset: recvPage * PAGE });
  if (q) params.set('q', q);
  if (host) params.set('host', host);
  if (sev) params.set('severity', sev);
  try {
    const r = await api('GET', '/logs/received?' + params.toString());
    const body = $('#recvRows');
    if (!r.rows.length) { body.innerHTML = ''; $('#recvEmpty').style.display = 'block'; }
    else {
      $('#recvEmpty').style.display = 'none';
      body.innerHTML = r.rows.map((x) => `
        <tr>
          <td class="mono">${new Date(x.received_at).toLocaleString()}</td>
          <td>${esc(x.host || '-')}</td>
          <td>${esc(x.app || '-')}</td>
          <td><span class="badge muted">${SEV[x.severity] ?? x.severity}</span></td>
          <td class="msg">${esc(x.message || x.raw || '')}</td>
          <td class="mono">${esc(x.source_ip || '-')}</td>
        </tr>`).join('');
    }
    $('#recvCount').textContent = `共 ${r.total} 条 · 第 ${recvPage + 1} 页`;
    $('#recvPrev').disabled = recvPage === 0;
    $('#recvNext').disabled = (recvPage + 1) * PAGE >= r.total;
  } catch (e) { toast(e.message, 'err'); }
}
$('#btnRecvSearch').addEventListener('click', () => { recvPage = 0; loadReceived(); });
$('#btnRecvReset').addEventListener('click', () => {
  $('#fRecvQ').value = ''; $('#fRecvHost').value = ''; $('#fRecvSev').value = ''; recvPage = 0; loadReceived();
});
$('#recvPrev').addEventListener('click', () => { if (recvPage > 0) { recvPage--; loadReceived(); } });
$('#recvNext').addEventListener('click', () => { recvPage++; loadReceived(); });

/* ============ 发送日志 ============ */
let sentPage = 0;
async function loadSent() {
  const status = $('#fSentStatus').value;
  const channel = $('#fSentChannel').value;
  const params = new URLSearchParams({ limit: PAGE, offset: sentPage * PAGE });
  if (status) params.set('status', status);
  if (channel) params.set('channel_id', channel);
  try {
    const r = await api('GET', '/logs/sent?' + params.toString());
    const body = $('#sentRows');
    if (!r.rows.length) { body.innerHTML = ''; $('#sentEmpty').style.display = 'block'; }
    else {
      $('#sentEmpty').style.display = 'none';
      body.innerHTML = r.rows.map((x) => `
        <tr>
          <td class="mono">${new Date(x.created_at).toLocaleString()}</td>
          <td><span class="badge ${x.status === 'success' ? 'ok' : 'fail'}">${x.status}</span></td>
          <td>${x.http_status ?? '-'}</td>
          <td>#${x.channel_id}</td>
          <td>#${x.rule_id}</td>
          <td class="msg">${esc(x.error || '-')}</td>
          <td class="msg">${esc((x.response || '').slice(0, 200))}</td>
        </tr>`).join('');
    }
    $('#sentCount').textContent = `共 ${r.total} 条 · 第 ${sentPage + 1} 页`;
    $('#sentPrev').disabled = sentPage === 0;
    $('#sentNext').disabled = (sentPage + 1) * PAGE >= r.total;
  } catch (e) { toast(e.message, 'err'); }
}
$('#btnSentSearch').addEventListener('click', () => { sentPage = 0; loadSent(); });
$('#btnSentReset').addEventListener('click', () => {
  $('#fSentStatus').value = ''; $('#fSentChannel').value = ''; sentPage = 0; loadSent();
});
$('#sentPrev').addEventListener('click', () => { if (sentPage > 0) { sentPage--; loadSent(); } });
$('#sentNext').addEventListener('click', () => { sentPage++; loadSent(); });

/* ============ 设置 ============ */
async function loadSettings() {
  try {
    const s = await api('GET', '/settings');
    $('#setRecvHours').value = s.retention_received_hours || 24;
    $('#setSentDays').value = s.retention_sent_days || 30;
    $('#setUdp').value = s.syslog_udp_port || 514;
    $('#setTcp').value = s.syslog_tcp_port || 514;
    $('#setHttp').value = s.http_port || 3008;
    // 填充发送日志渠道下拉
    const channels = await api('GET', '/channels');
    $('#fSentChannel').innerHTML = '<option value="">全部</option>' +
      channels.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
  } catch (e) { toast(e.message, 'err'); }
}
$('#btnSaveSettings').addEventListener('click', async () => {
  const payload = {
    retention_received_hours: Number($('#setRecvHours').value),
    retention_sent_days: Number($('#setSentDays').value),
    syslog_udp_port: Number($('#setUdp').value),
    syslog_tcp_port: Number($('#setTcp').value),
    http_port: Number($('#setHttp').value),
  };
  try {
    await api('PUT', '/settings', payload);
    toast('已保存（端口修改需重启生效）', 'ok');
    loadOverview();
  } catch (e) { toast(e.message, 'err'); }
});

/* ============ 弹窗关闭 ============ */
$$('[data-close]').forEach((el) => el.addEventListener('click', () => {
  el.closest('.modal-mask').classList.remove('active');
}));
$$('.modal-mask').forEach((m) => m.addEventListener('click', (e) => {
  if (e.target === m) m.classList.remove('active');
}));
// 暴露给 onclick
window.editChannel = editChannel;
window.delChannel = delChannel;
window.editRule = editRule;
window.delRule = delRule;

/* ============ 初始化 ============ */
loadOverview();
setInterval(() => {
  const active = $('#nav a.active');
  if (active && active.dataset.page === 'overview') loadOverview();
}, 5000);
