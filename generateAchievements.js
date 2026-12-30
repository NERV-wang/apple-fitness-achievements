#!/usr/bin/env node
/**
 * generateAchievements.js - Apple 健身「限量版奖章」日历 (.ics) 生成器
 *
 * 标准：RFC 5545 / RFC 7986 / RFC 9074
 *   - CRLF 行尾，UTF-8 字节安全折行（每行 ≤ 75 octets，续行以单个空格开头，不切断多字节字符）
 *   - DTSTART / DTEND 使用 VALUE=DATE 全天事件，DTEND 为开区间（结束日 + 1 天）
 *   - DTSTAMP 为确定性 UTC 时间戳，不随生成时刻变化（保证增量更新不抖动）
 *   - REFRESH-INTERVAL;VALUE=DURATION + X-PUBLISHED-TTL 订阅刷新周期
 *   - 确定性 UID：sha256(类型|日期区间|英文原始标题) → 重复生成 100% 幂等
 *   - 默认不含 VALARM；--mute-alerts 注入 ACTION:NONE 静音标记；--alarms 注入 ACTION:DISPLAY
 *
 * 用法：
 *   node generateAchievements.js [options]
 *
 * 选项：
 *   --out <dir>       输出目录（默认仓库根目录）
 *   --ttl <duration>  订阅刷新周期，ISO 8601 duration（默认 P1D，如 P1W / PT12H）
 *   --as-of <date>    主订阅「当前及未来」判定基准日 YYYY-MM-DD（默认今日 UTC）
 *   --mute-alerts     注入 RFC 9074 / Apple ACTION:NONE 静音提醒块
 *   --alarms          注入 ACTION:DISPLAY 弹窗提醒（与 --mute-alerts 互斥）
 *   --no-prep         不生成「提前准备」日程
 *   --check           只比对现有文件，不写盘（有差异时退出码 2）
 *   --help            显示帮助
 *
 * 零外部依赖，仅需 Node.js >= 18。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname);
const UID_DOMAIN = 'apple-fitness-achievements';
const PRODID = '-//NERV-wang//Apple Fitness Achievements Calendar 1.0//EN';

function parseArgs(argv) {
  const opt = {
    out: ROOT,
    ttl: 'P1D',
    asOf: new Date().toISOString().slice(0, 10),
    muteAlerts: false,
    alarms: false,
    noPrep: false,
    check: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') opt.out = path.resolve(argv[++i]);
    else if (a === '--ttl') opt.ttl = argv[++i];
    else if (a === '--as-of') opt.asOf = argv[++i];
    else if (a === '--mute-alerts') opt.muteAlerts = true;
    else if (a === '--alarms') opt.alarms = true;
    else if (a === '--no-prep') opt.noPrep = true;
    else if (a === '--check') opt.check = true;
    else if (a === '--help' || a === '-h') opt.help = true;
    else throw new Error(`未知参数：${a}`);
  }
  if (opt.muteAlerts && opt.alarms) throw new Error('--mute-alerts 与 --alarms 互斥，请只选一个');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(opt.asOf)) throw new Error('--as-of 必须为 YYYY-MM-DD');
  if (!/^P(?:\d+W|\d+D|(?:\d+D)?T(?:\d+H)?(?:\d+M)?(?:\d+S)?)$/.test(opt.ttl)) {
    throw new Error(`--ttl 不是合法的 ISO 8601 duration：${opt.ttl}`);
  }
  return opt;
}

/* ---------- RFC 5545 基础工具 ---------- */

const DAY = 86400000;
function toUTC(s) {
  const [y, m, d] = s.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}
function addDays(s, n) {
  return new Date(toUTC(s) + n * DAY).toISOString().slice(0, 10);
}
function compact(s) {
  return s.replace(/-/g, '');
}
function escapeText(s) {
  return String(s)
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

/** 按 UTF-8 字节折行：首行 ≤75 octets，续行 1 空格 + ≤74 octets，且不在多字节字符中间切断 */
function foldLine(line) {
  const buf = Buffer.from(line, 'utf8');
  if (buf.length <= 75) return [line];
  const parts = [];
  let i = 0;
  let limit = 75;
  while (i < buf.length) {
    let end = Math.min(i + limit, buf.length);
    while (end < buf.length && (buf[end] & 0xc0) === 0x80) end--; // 回退到字符边界
    if (end <= i) end = Math.min(i + limit, buf.length);
    parts.push(buf.slice(i, end).toString('utf8'));
    i = end;
    limit = 74;
  }
  return parts.map((p, idx) => (idx === 0 ? '' : ' ') + p);
}

/* ---------- 数据 ---------- */

function loadJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function prefixOf(identifier) {
  return identifier.replace(/_\d{4}$/, '');
}

function zhName(item, names) {
  const entry = names.prefixes[prefixOf(item.identifier)];
  return entry ? entry.zh : null;
}

function zhDescription(item, desc) {
  // 默认推定条目使用配置里的专用说明；其余逐条精确说明；新增未收录的标注待补充并保留英文原文
  if (item.presumedDescriptionZh) return item.presumedDescriptionZh;
  return desc.exact[item.identifier] || desc.generic;
}

/** 合并抓取数据与「年度惯例默认条目」，供生成器与校验器共用，保证期望 UID 同源 */
function buildChallenges(opt) {
  const data = loadJson(path.join(ROOT, 'data', 'challenges.json'));
  const cfg = loadJson(path.join(ROOT, 'config', 'annual-defaults.json'));
  const all = [...data.challenges];
  const known = new Set(all.map((c) => c.identifier));
  const year = Number(opt.asOf.slice(0, 4));
  for (const d of cfg.defaults) {
    const span = d.yearWindow || 2;
    for (let y = year - 1; y <= year + span - 1; y++) {
      const identifier = `${d.identifierPrefix}_${y}`;
      if (known.has(identifier)) continue; // 源站已收录则默认条目让位，UID 不冲突
      const date = `${y}-${d.monthDay}`;
      all.push({
        id: identifier.toLowerCase(),
        identifier,
        nameEn: d.nameEn,
        availableStart: date,
        availableEnd: date,
        visibleStart: null,
        visibleEnd: null,
        notificationDate: addDays(date, -1),
        descriptionEn:
          `Project default (not an Apple announcement): expected ${d.monthDay} based on the historical date of ${d.nameEn}. Confirm in the Fitness app.`,
        stickerCount: 0,
        url: d.url,
        presumed: true,
        presumedNote: '预计 · 待 Apple 公告确认',
        presumedDescriptionZh: d.descriptionZh,
      });
    }
  }
  return all.sort((a, b) =>
    a.availableStart < b.availableStart ? -1 : a.availableStart > b.availableStart ? 1 : a.id.localeCompare(b.id)
  );
}

/* ---------- 事件构造 ---------- */

function deterministicUid(type, start, end, titleEn) {
  const hash = crypto
    .createHash('sha256')
    .update(`${type}|${start}|${end}|${titleEn}`, 'utf8')
    .digest('hex')
    .slice(0, 8);
  return `${type}-${compact(start)}-${hash}@${UID_DOMAIN}`;
}

function alarmLines(mode, label) {
  if (mode === 'none') return [];
  if (mode === 'mute') {
    return [
      'BEGIN:VALARM',
      'ACTION:NONE',
      'TRIGGER;VALUE=DATE-TIME:19760401T005545Z',
      'X-APPLE-DEFAULT-ALARM:TRUE',
      'END:VALARM',
    ];
  }
  return [
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    `DESCRIPTION:${escapeText(label)}`,
    'TRIGGER:-P1D',
    'END:VALARM',
  ];
}

function eventLines(ev, mode) {
  const lines = [
    'BEGIN:VEVENT',
    `UID:${ev.uid}`,
    `DTSTAMP:${compact(ev.stampDate)}T000000Z`,
    `DTSTART;VALUE=DATE:${compact(ev.start)}`,
    `DTEND;VALUE=DATE:${compact(ev.end)}`, // 开区间
    `SUMMARY:${escapeText(ev.summary)}`,
    `DESCRIPTION:${escapeText(ev.description)}`,
    `URL:${ev.url}`,
    'CATEGORIES:APPLE-FITNESS,LIMITED-EDITION',
    'TRANSP:TRANSPARENT',
    ...alarmLines(mode, ev.summary),
    'END:VEVENT',
  ];
  return lines.flatMap(foldLine);
}

function buildCalendar({ name, desc, ttl, events, alarmMode }) {
  const head = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:${PRODID}`,
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeText(name)}`,
    `X-WR-CALDESC:${escapeText(desc)}`,
    'X-WR-TIMEZONE:Asia/Shanghai',
    `REFRESH-INTERVAL;VALUE=DURATION:${ttl}`,
    `X-PUBLISHED-TTL:${ttl}`,
  ].flatMap(foldLine);
  const body = events.flatMap((ev) => eventLines(ev, alarmMode));
  return [...head, ...body, 'END:VCALENDAR'].join('\r\n') + '\r\n';
}

/* ---------- 业务组装 ---------- */

function commonDescription(item, zhCond, names) {
  const alias = (names.prefixes[prefixOf(item.identifier)] || {}).officialAlias;
  return [
    zhCond,
    item.presumed
      ? `注意：${item.presumedNote}。本条日期为项目按历年惯例默认推定（4 月 24 日），非 Apple 官方公告；以「健身」App 内提示为准。`
      : '',
    alias ? `Apple 官方中文名称：${alias}` : '',
    `奖章英文名：${item.nameEn}`,
    `可获得日期：${item.availableStart} ~ ${item.availableEnd}（日历采用开区间，截止 ${addDays(item.availableEnd, 1)} 不含）`,
    `Apple Watch 通知日：${item.notificationDate || '未提供'}`,
    item.stickerCount ? `随奖章附赠信息贴纸：${item.stickerCount} 张` : '',
    `英文原始说明：${item.descriptionEn}`,
    `详情：${item.url}`,
    '',
    names._footer || '',
  ]
    .filter((x) => x !== '')
    .join('\n');
}

function awardEvent(item, ctx) {
  const zh = zhName(item, ctx.names);
  const cond = zhDescription(item, ctx.desc);
  const end = addDays(item.availableEnd, 1);
  return {
    uid: deterministicUid('ach', item.availableStart, item.availableEnd, item.nameEn),
    stampDate: item.availableStart,
    start: item.availableStart,
    end,
    summary: `${item.presumed ? '预计 · ' : ''}${zh ? `${zh}（限量版奖章）` : `${item.nameEn}（Limited Edition Award）`}`,
    description: commonDescription(item, cond, ctx.names),
    url: item.url,
  };
}

function prepEvent(item, ctx) {
  // 提前准备日程日期优先采用 Apple 官方「Watch Notification Date」；缺失时回退到挑战前 1 天
  const start = item.notificationDate && item.notificationDate < item.availableStart
    ? item.notificationDate
    : addDays(item.availableStart, -1);
  const zh = zhName(item, ctx.names);
  const label = zh || item.nameEn;
  return {
    uid: deterministicUid('prep', item.availableStart, item.availableEnd, item.nameEn),
    stampDate: start,
    start,
    end: addDays(start, 1),
    summary: `${item.presumed ? '预计 · ' : ''}提前准备：${label}`,
    description: [
      `提前提醒：${zhDescription(item, ctx.desc)}`,
      item.presumed ? `注意：${item.presumedNote}，日期为项目默认推定，非 Apple 官方公告。` : '',
      `奖章可获得窗口：${item.availableStart} ~ ${item.availableEnd}。从今天起安排运动，别错过限量版奖章。`,
      `Apple Watch 通知日：${item.notificationDate || '未提供'}`,
      `详情：${item.url}`,
      '',
      ctx.names._footer || '',
    ].filter((x) => x !== '').join('\n'),
    url: item.url,
  };
}

function generateAll(opt) {
  const names = loadJson(path.join(ROOT, 'config', 'challenge-names.json'));
  const desc = loadJson(path.join(ROOT, 'config', 'descriptions-zh.json'));
  names._footer = desc.footer;
  const ctx = { names, desc };
  const alarmMode = opt.muteAlerts ? 'mute' : opt.alarms ? 'display' : 'none';

  const all = buildChallenges(opt);
  const upcoming = all.filter((c) => c.availableEnd >= opt.asOf);

  const awardEvents = upcoming.map((c) => awardEvent(c, ctx));
  const prepEvents = opt.noPrep ? [] : upcoming.map((c) => prepEvent(c, ctx));
  const mainEvents = [...awardEvents, ...prepEvents].sort((a, b) =>
    a.start < b.start ? -1 : a.start > b.start ? 1 : a.uid.localeCompare(b.uid)
  );

  return {
    'achievements.ics': buildCalendar({
      name: 'Apple 健身限量版奖章 · 未来挑战',
      desc: '仅收录当前及未来可获得的 Apple Watch 限量版奖章挑战，含提前准备日程。数据每日自动同步。',
      ttl: opt.ttl,
      events: mainEvents,
      alarmMode,
    }),
    'all.ics': buildCalendar({
      name: 'Apple 健身限量版奖章 · 全量档案',
      desc: '收录全部有记录的 Apple Watch 限量版奖章挑战（含历史），仅作档案查阅。',
      ttl: opt.ttl,
      events: all.map((c) => awardEvent(c, ctx)),
      alarmMode,
    }),
    stats: {
      total: all.length,
      presumed: all.filter((c) => c.presumed).length,
      upcoming: upcoming.length,
      mainEvents: mainEvents.length,
      archiveEvents: all.length,
      alarmMode,
      asOf: opt.asOf,
      ttl: opt.ttl,
    },
  };
}

function main() {
  let opt;
  try {
    opt = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[generate] 参数错误：${err.message}`);
    process.exitCode = 1;
    return;
  }
  if (opt.help) {
    console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^\/\*\*|^\s*\*\s?/gm, ''));
    return;
  }
  fs.mkdirSync(opt.out, { recursive: true });
  const result = generateAll(opt);
  let changed = 0;
  for (const [name, content] of Object.entries(result)) {
    if (name === 'stats') continue;
    const file = path.join(opt.out, name);
    const prev = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    if (prev !== content) {
      changed++;
      if (!opt.check) fs.writeFileSync(file, content, 'utf8');
      console.log(`[generate] ${opt.check ? '差异' : '写入'} ${name}  ${Buffer.byteLength(content, 'utf8')} bytes`);
    }
  }
  console.log(`[generate] ${JSON.stringify(result.stats)}${opt.check ? '（--check 未写盘）' : ''}`);
  if (opt.check && changed) process.exitCode = 2;
}

if (require.main === module) main();
module.exports = { generateAll, buildChallenges, foldLine, escapeText, deterministicUid, parseArgs };
