#!/usr/bin/env node
/**
 * verify.js - ICS 产物完整性与幂等性校验
 *
 * 覆盖：RFC 5545 / 7986 / 9074 结构、CRLF、UTF-8 字节安全折行、开区间 DTEND、
 *       确定性 UID / DTSTAMP、订阅刷新周期、静音与弹窗变体、重复生成 byte-identical。
 *
 * 用法：node verify.js [--dir <dir>]
 * 零外部依赖，仅需 Node.js >= 18。
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { generateAll, buildChallenges, deterministicUid } = require('./generateAchievements.js');

const ROOT = path.resolve(__dirname);
const args = process.argv.slice(2);
const DIR = args.includes('--dir') ? path.resolve(args[args.indexOf('--dir') + 1]) : ROOT;

let pass = 0;
const failures = [];
function check(name, condition, detail = '') {
  if (condition) {
    pass++;
    console.log(`  PASS  ${name}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}
function section(title) {
  console.log(`\n[${title}]`);
}

function unfold(text) {
  const out = [];
  for (const line of text.split('\r\n')) {
    if (line.startsWith(' ') && out.length) out[out.length - 1] += line.slice(1);
    else out.push(line);
  }
  return out.filter((l) => l !== '');
}

function parseEvents(logical) {
  const events = [];
  let cur = null;
  for (const line of logical) {
    if (line === 'BEGIN:VEVENT') cur = { lines: [line] };
    else if (line === 'END:VEVENT') {
      if (cur) events.push(cur.lines);
      cur = null;
    } else if (cur) cur.lines.push(line);
  }
  return events;
}

function prop(lines, name) {
  const line = lines.find((l) => l === name || l.startsWith(`${name}:`) || l.startsWith(`${name};`));
  return line ? line.slice(line.indexOf(':') + 1) : null;
}

function addDays(s, n) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) + n * 86400000).toISOString().slice(0, 10);
}
function isoFromCompact(c) {
  return `${c.slice(0, 4)}-${c.slice(4, 6)}-${c.slice(6, 8)}`;
}

/** TEXT 值必须按 RFC 5545 转义：逗号/分号/反斜杠只能出现在转义序列中，换行写作 \n */
function escapedOk(v) {
  for (let i = 0; i < v.length; i++) {
    const ch = v[i];
    if (ch === '\\') {
      if (!['n', '\\', ',', ';'].includes(v[i + 1])) return false;
      i++;
    } else if (ch === ',' || ch === ';' || ch === '\n' || ch === '\r') return false;
  }
  return true;
}

function inspectFile(file, allowEmpty = false) {
  section(file);
  check('文件存在', fs.existsSync(file));
  if (!fs.existsSync(file)) return null;
  const buf = fs.readFileSync(file);
  const text = buf.toString('utf8');
  const physical = text.split('\r\n');
  if (physical[physical.length - 1] === '') physical.pop();
  const logical = unfold(text);

  check('UTF-8 无替换字符 / 无 BOM', !text.includes('\uFFFD') && !(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf));
  check('无裸 LF（全部 CRLF）', !/(^|[^\r])\n/.test(text));
  check('以 CRLF 结尾', buf.slice(-2).toString('binary') === '\r\n');
  const tooLong = physical.filter((l) => Buffer.byteLength(l, 'utf8') > 75);
  check('每行 ≤ 75 octets（UTF-8 字节）', tooLong.length === 0, tooLong.length ? `${tooLong.length} 行超限` : '');
  // 续行以 1 个插入空格开头；若内容本身以空格开头会出现 "  "，RFC 5545 允许（unfold 只去掉 1 个）
  check('折行续行以空格开头且可无损 unfold',
    physical.every((l, i) => !l.startsWith(' ') || i > 0) &&
    logical.every((l) => /^[A-Za-z0-9-]+(?:;[A-Za-z0-9-]+=[^:]*)?:[^\r\n]*$/.test(l)));
  check('BEGIN:VCALENDAR 首行 / END:VCALENDAR 末行', logical[0] === 'BEGIN:VCALENDAR' && logical[logical.length - 1] === 'END:VCALENDAR');
  const head = logical.slice(0, logical.indexOf('BEGIN:VEVENT') < 0 ? logical.length : logical.indexOf('BEGIN:VEVENT'));
  check('VERSION:2.0', head.includes('VERSION:2.0'));
  check('PRODID 存在', head.some((l) => l.startsWith('PRODID:')));
  check('CALSCALE:GREGORIAN', head.includes('CALSCALE:GREGORIAN'));
  check('METHOD:PUBLISH', head.includes('METHOD:PUBLISH'));
  check('REFRESH-INTERVAL;VALUE=DURATION', head.some((l) => /^REFRESH-INTERVAL;VALUE=DURATION:P(?:\d+W|\d+D|(?:T\d+H)?)/.test(l)));
  check('X-PUBLISHED-TTL', head.some((l) => /^X-PUBLISHED-TTL:P/.test(l)));

  const events = parseEvents(logical);
  // 主订阅在没有进行中 / 即将开始的挑战时允许为空日历（合法 VCALENDAR），全量档案必须非空
  check(allowEmpty ? 'VEVENT 成对（允许空日历）' : 'VEVENT 成对且非空',
    (allowEmpty || events.length > 0) &&
    logical.filter((l) => l === 'BEGIN:VEVENT').length === logical.filter((l) => l === 'END:VEVENT').length);
  const uids = events.map((e) => prop(e, 'UID'));
  check('UID 全部存在且唯一', uids.every(Boolean) && new Set(uids).size === uids.length);
  check('UID 格式（类型-日期-hash@域）', uids.every((u) => /^(ach|prep)-\d{8}-[0-9a-f]{8}@apple-fitness-achievements$/.test(u)));
  const stamps = events.map((e) => prop(e, 'DTSTAMP'));
  check('DTSTAMP 为标准 UTC 且确定性 00:00:00Z', stamps.every((s) => /^\d{8}T000000Z$/.test(s)));
  const badRange = [];
  for (const e of events) {
    const ds = prop(e, 'DTSTART');
    const de = prop(e, 'DTEND');
    const st = prop(e, 'DTSTAMP');
    if (!/^\d{8}$/.test(ds) || !/^\d{8}$/.test(de)) { badRange.push('日期格式'); continue; }
    const start = isoFromCompact(ds);
    const end = isoFromCompact(de);
    if (end <= start) badRange.push('DTEND 非开区间');
    if (st.slice(0, 8) !== ds) badRange.push('DTSTAMP 与 DTSTART 不一致');
  }
  check('DTSTART/DTEND/DTSTAMP 日期一致且 DTEND 开区间', badRange.length === 0, [...new Set(badRange)].join(', '));
  check('DTSTART/DTEND 均为 VALUE=DATE', events.every((e) =>
    e.some((l) => /^DTSTART;VALUE=DATE:\d{8}$/.test(l)) && e.some((l) => /^DTEND;VALUE=DATE:\d{8}$/.test(l))));
  const must = ['UID', 'DTSTAMP', 'DTSTART', 'DTEND', 'SUMMARY', 'DESCRIPTION', 'TRANSP'];
  check('每个 VEVENT 必填属性齐全', events.every((e) => must.every((p) => prop(e, p) !== null)));
  check('DESCRIPTION 已转义（无裸逗号/分号/反斜杠/换行）', events.every((e) => escapedOk(prop(e, 'DESCRIPTION') || '')));
  return { text, logical, events, uids, head };
}

/* ---------- 执行 ---------- */

console.log('Apple 健身限量版奖章日历 · ICS 校验');
const fixed = { out: DIR, ttl: 'P1D', asOf: '2026-12-30', muteAlerts: false, alarms: false, noPrep: false, check: false, help: false };
const main = inspectFile(path.join(DIR, 'achievements.ics'), true);
const archive = inspectFile(path.join(DIR, 'all.ics'));

section('数据与确定性 UID');
const challenges = buildChallenges(fixed);
const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'challenges.json'), 'utf8')).challenges;
const zh = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'descriptions-zh.json'), 'utf8'));
const defaults = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'annual-defaults.json'), 'utf8'));
const expectedUids = new Set(
  challenges.map((c) => deterministicUid('ach', c.availableStart, c.availableEnd, c.nameEn))
);
check('合并数据源条目数 = all.ics 事件数', archive && archive.events.length === challenges.length,
  `data=${challenges.length} ics=${archive ? archive.events.length : 'N/A'}`);
check('all.ics UID 集合 = sha256(类型|日期|英文标题) 重算结果', archive && archive.uids.length === expectedUids.size && archive.uids.every((u) => expectedUids.has(u)));
check('99 条抓取数据全部有逐条精确中文说明', raw.length === 99 && raw.every((c) => typeof zh.exact[c.identifier] === 'string' && zh.exact[c.identifier].length > 0));
check('年度默认条目配置为 4 月 24 日', defaults.defaults.some((d) => d.identifierPrefix === 'CLOSE_YOUR_RINGS_DAY' && d.monthDay === '04-24'));
check('推定条目在 SUMMARY 中标注「预计 · 待 Apple 公告确认」', archive && challenges.filter((c) => c.presumed).every((c) => {
  const uid = deterministicUid('ach', c.availableStart, c.availableEnd, c.nameEn);
  const ev = archive.events.find((e) => prop(e, 'UID') === uid);
  return ev && (prop(ev, 'SUMMARY') || '').startsWith('预计 · ') && (prop(ev, 'DESCRIPTION') || '').includes('非 Apple 官方公告');
}));
check('主订阅事件数为主事件 + 提前准备日程（成对）', main && main.events.length % 2 === 0);
if (main) {
  const prep = main.events.filter((e) => (prop(e, 'UID') || '').startsWith('prep-'));
  const award = main.events.filter((e) => (prop(e, 'UID') || '').startsWith('ach-'));
  check('主订阅含提前准备日程', prep.length === award.length && (prep.length > 0 || main.events.length === 0));
}

section('默认静默与开关变体');
check('默认产物不含任何 VALARM', main && archive && !main.logical.includes('BEGIN:VALARM') && !archive.logical.includes('BEGIN:VALARM'));
const mute = generateAll({ ...fixed, muteAlerts: true });
const alarm = generateAll({ ...fixed, alarms: true });
check('--mute-alerts 注入 ACTION:NONE（且无 DISPLAY）',
  mute['achievements.ics'].includes('ACTION:NONE\r\n') && !mute['achievements.ics'].includes('ACTION:DISPLAY') &&
  mute['all.ics'].includes('ACTION:NONE\r\n'));
check('--mute-alerts 每个 VEVENT 恰有 1 个 VALARM',
  unfold(mute['achievements.ics']).filter((l) => l === 'BEGIN:VALARM').length === unfold(mute['achievements.ics']).filter((l) => l === 'BEGIN:VEVENT').length);
check('--mute-alerts 含 X-APPLE-DEFAULT-ALARM:TRUE', mute['achievements.ics'].includes('X-APPLE-DEFAULT-ALARM:TRUE'));
check('--alarms 注入 ACTION:DISPLAY 与 TRIGGER:-P1D',
  alarm['achievements.ics'].includes('ACTION:DISPLAY\r\n') && alarm['achievements.ics'].includes('TRIGGER:-P1D\r\n'));

section('幂等性（重复生成 byte-identical）');
const a = generateAll(fixed);
const b = generateAll(fixed);
check('generateAll 连续两次结果逐字节一致', a['achievements.ics'] === b['achievements.ics'] && a['all.ics'] === b['all.ics']);
const tmp1 = fs.mkdtempSync(path.join(os.tmpdir(), 'afa-'));
const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'afa-'));
for (const [name, content] of Object.entries(a)) if (name !== 'stats') fs.writeFileSync(path.join(tmp1, name), content, 'utf8');
for (const [name, content] of Object.entries(b)) if (name !== 'stats') fs.writeFileSync(path.join(tmp2, name), content, 'utf8');
check('落盘到两个不同目录后逐字节一致', ['achievements.ics', 'all.ics'].every((n) => fs.readFileSync(path.join(tmp1, n)).equals(fs.readFileSync(path.join(tmp2, n)))));
check('--mute-alerts 变体重复生成逐字节一致',
  mute['achievements.ics'] === generateAll({ ...fixed, muteAlerts: true })['achievements.ics']);
check('--alarms 变体重复生成逐字节一致',
  alarm['all.ics'] === generateAll({ ...fixed, alarms: true })['all.ics']);
fs.rmSync(tmp1, { recursive: true, force: true });
fs.rmSync(tmp2, { recursive: true, force: true });

console.log(`\n结果：${pass} 项通过，${failures.length} 项失败`);
if (failures.length) {
  failures.forEach((f) => console.log(`  - ${f}`));
  process.exitCode = 1;
} else {
  console.log('全部通过。');
}
