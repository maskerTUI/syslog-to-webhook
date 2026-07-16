'use strict';

/**
 * 正则匹配引擎
 *  - 规则按 priority 升序、id 升序执行
 *  - 每条规则指定 match_field：whole(整条原始) | message | host | app | source_ip
 *  - 命中后记录 matchedText（被匹配的文本）与捕获组，供投递层使用
 *  - 一条日志可命中多条规则 -> 发往多个不同渠道
 */

const FIELD_MAP = {
  whole: (log) => log.raw || '',
  message: (log) => log.message || '',
  host: (log) => log.host || '',
  app: (log) => log.app || '',
  source_ip: (log) => log.source_ip || '',
};

// 缓存已编译的正则，避免重复 new RegExp
const cache = new Map();

function compileRegex(pattern) {
  if (cache.has(pattern)) return cache.get(pattern);
  let re;
  try {
    // 支持 (?i) 内联标志（JS 不原生支持），转换为 'i' 标志
    let flags = '';
    let src = pattern;
    const inline = src.match(/^\(\?([imsx]+)\)/);
    if (inline) {
      if (inline[1].includes('i')) flags += 'i';
      if (inline[1].includes('m')) flags += 'm';
      if (inline[1].includes('s')) flags += 's';
      src = src.slice(inline[0].length);
    }
    re = new RegExp(src, flags);
  } catch (e) {
    re = { error: e.message };
  }
  cache.set(pattern, re);
  return re;
}

function validateRegex(pattern) {
  const re = compileRegex(pattern);
  if (re && re.error) return { valid: false, error: re.error };
  return { valid: true };
}

/**
 * 测试一条文本是否命中某规则（供管理后台实时测试使用）
 */
function testRule(regex, field, sample) {
  const v = validateRegex(regex);
  if (!v.valid) return { matched: false, error: v.error };
  const re = compileRegex(regex);
  const m = re.exec(sample);
  if (!m) return { matched: false };
  return {
    matched: true,
    matchedText: m[0],
    groups: m.slice(1).map((g) => (g === undefined ? null : g)),
  };
}

/**
 * 对一条接收日志运行所有启用规则。
 * @param {Array} rules  来自 storage.listRules() 的已启用规则数组（按优先级排好序）
 * @param {object} log   解析后的日志对象
 * @returns {Array} 命中结果 [{ rule, matchedText, groups }]
 */
function matchLog(rules, log) {
  const hits = [];
  for (const rule of rules) {
    if (!rule.enabled) continue;
    const getter = FIELD_MAP[rule.match_field] || FIELD_MAP.message;
    const text = getter(log);
    const re = compileRegex(rule.regex);
    if (!re || re.error) continue; // 规则正则非法则跳过
    const m = re.exec(text);
    if (m) {
      hits.push({
        rule,
        matchedText: m[0],
        groups: m.slice(1).map((g) => (g === undefined ? null : g)),
      });
    }
  }
  return hits;
}

module.exports = { matchLog, testRule, validateRegex, compileRegex, FIELD_MAP };
