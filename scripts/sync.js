#!/usr/bin/env node
/**
 * sync.js - 抓取 Apple Watch 限量版奖章（Limited Edition challenges）资料
 *
 * 数据源：
 *   1. https://projects.peterwunder.de/achievements/  （目录 + 详情页，HTML）
 *   2. Apple 官方 ActivityChallengeAssets 目录（plist XML，仅取 DefinitionIdentifier 做标识核对）
 *
 * 说明：源站未提供 API / JSON / ICS / 可用 RSS（atom.xml 已于 2024-08-20 停用）。
 * 本脚本仅解析公开 HTML 文本，不下载、不内嵌任何奖章图片（源站明确声明请勿转载渲染图）。
 *
 * 用法：
 *   node scripts/sync.js            抓取并更新 data/*.json（内容无变化则不写盘）
 *   node scripts/sync.js --check    只检查并报告差异，不写盘
 *
 * 零外部依赖，仅需 Node.js >= 18（使用内置 fetch）。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const BASE = 'https://projects.peterwunder.de/achievements';
const INDEX_URL = `${BASE}/`;
const CATALOG_URL =
  'https://mesu.apple.com/assets/com_apple_MobileAsset_ActivityChallengeAssets/' +
  'com_apple_MobileAsset_ActivityChallengeAssets.xml';

const CHECK_ONLY = process.argv.includes('--check');
const CONCURRENCY = 6;
const TIMEOUT_MS = 30000;

function decodeEntities(s) {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTags(s) {
  return decodeEntities(s.replace(/<[^>]*>/g, ' '));
}

async function fetchText(url, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { 'user-agent': 'apple-fitness-achievements-calendar/1.0 (+GitHub Actions)' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      lastErr = err;
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 500 * (i + 1)));
    }
  }
  throw new Error(`fetch failed: ${url} (${lastErr && lastErr.message})`);
}

function parseIndex(html) {
  const out = [];
  const liRe = /<li\s+value="(\d+)">([\s\S]*?)<\/li>/g;
  let m;
  while ((m = liRe.exec(html)) !== null) {
    const block = m[2];
    const href = block.match(/href="\/achievements\/([^/"]+)\/"/);
    const title = block.match(/<span class="title">([\s\S]*?)<\/span>/);
    if (!href || !title) continue;
    const attr = (name) => {
      const r = block.match(new RegExp(`${name}="([^"]*)"`));
      return r ? r[1] : null;
    };
    out.push({
      id: href[1],
      rank: Number(m[1]),
      nameEn: stripTags(title[1]),
      availableStart: attr('data-ava-start'),
      availableEnd: attr('data-ava-end'),
      visibleStart: attr('data-vis-start'),
      visibleEnd: attr('data-vis-end'),
      soon: /<div class="overlay">[\s\S]*?<span>soon<\/span>/.test(block),
      url: `${BASE}/${href[1]}/`,
    });
  }
  // 目录按日期倒序；输出按 id 稳定排序，保证字节级幂等
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function parseDetail(html, item) {
  const desc = html.match(/<h2>Description<\/h2>\s*<p>([\s\S]*?)<\/p>/i);
  const notify = html.match(
    /<strong>Watch Notification Date:<\/strong>\s*<time class="date" datetime="([^"]+)"/i
  );
  const stickerBlock = html.match(/<ol class="stickers">([\s\S]*?)<\/ol>/i);
  const stickerCount = stickerBlock
    ? (stickerBlock[1].match(/<li\s+value="\d+"/g) || []).length
    : 0;
  return {
    ...item,
    // 由 slug 派生的挑战标识，用于与 Apple 官方目录做标识级核对
    identifier: item.id.toUpperCase(),
    descriptionEn: desc ? stripTags(desc[1]) : '',
    notificationDate: notify ? notify[1] : null,
    stickerCount,
  };
}

async function mapPool(items, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      for (;;) {
        const i = cursor++;
        if (i >= items.length) return;
        results[i] = await worker(items[i], i);
      }
    })
  );
  return results;
}

function stableJson(value) {
  return JSON.stringify(value, null, 2) + '\n';
}

function writeIfChanged(file, content) {
  const prev = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (prev === content) return false;
  if (!CHECK_ONLY) fs.writeFileSync(file, content, 'utf8');
  return true;
}

(async () => {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  console.log('[sync] 抓取目录页 ...');
  const indexHtml = await fetchText(INDEX_URL);
  const list = parseIndex(indexHtml);
  if (!list.length) throw new Error('目录页解析失败：未找到任何挑战条目');
  console.log(`[sync] 目录页解析到 ${list.length} 条挑战，抓取详情页 ...`);

  const details = await mapPool(list, async (item) => {
    const html = await fetchText(item.url);
    return parseDetail(html, item);
  });

  console.log('[sync] 抓取 Apple 官方挑战目录做标识核对 ...');
  const idFile = path.join(DATA_DIR, 'apple-identifiers.json');
  let officialIds = [];
  let catalogOk = false;
  try {
    const catalogXml = await fetchText(CATALOG_URL);
    officialIds = [
      ...new Set(
        (catalogXml.match(/<string>[A-Z0-9_]+_\d{4}<\/string>/g) || []).map((s) =>
          s.replace(/<\/?string>/g, '')
        )
      ),
    ].sort();
    if (!officialIds.length) throw new Error('官方目录未解析出任何标识');
    catalogOk = true;
  } catch (err) {
    // 官方目录临时不可用时沿用上次快照，避免产生无意义的数据回退与提交
    if (fs.existsSync(idFile)) officialIds = JSON.parse(fs.readFileSync(idFile, 'utf8')).identifiers || [];
    console.warn(`[sync] 官方目录暂不可用，沿用上次快照（${officialIds.length} 个）：${err.message}`);
  }

  const officialSet = new Set(officialIds);
  const matched = details.filter((d) => officialSet.has(d.identifier)).map((d) => d.identifier);
  const unmatched = details.filter((d) => !officialSet.has(d.identifier)).map((d) => d.identifier);

  const payload = {
    schema: 1,
    source: INDEX_URL,
    // 不写入抓取时间戳：保证数据文件与 ICS 字节级幂等
    note: '机器抓取数据；中文名称与中文说明由 config/*.json 人工维护，见 README。',
    challenges: details,
  };

  const changed = [
    writeIfChanged(path.join(DATA_DIR, 'challenges.json'), stableJson(payload)),
    writeIfChanged(
      path.join(DATA_DIR, 'apple-identifiers.json'),
      stableJson({ source: CATALOG_URL, count: officialIds.length, identifiers: officialIds })
    ),
    writeIfChanged(
      path.join(DATA_DIR, 'catalog-check.json'),
      stableJson({
        catalogSource: catalogOk ? 'live' : 'cached',
        catalogCount: officialIds.length,
        localCount: details.length,
        matchedCount: matched.length,
        unmatchedLocal: unmatched,
        note: '标识级核对：官方目录为资源包清单，不含挑战规则；未命中不代表挑战不存在（含新增/地区限定/已下架）。',
      })
    ),
  ];

  console.log(
    `[sync] 详情 ${details.length} 条 / 官方标识 ${officialIds.length} 个 / 标识命中 ${matched.length} 条`
  );
  console.log(`[sync] 数据变化：${changed.filter(Boolean).length} 个文件${CHECK_ONLY ? '（--check 未写盘）' : ''}`);
  if (CHECK_ONLY && changed.some(Boolean)) process.exitCode = 2;
})().catch((err) => {
  console.error(`[sync] 失败：${err.message}`);
  process.exitCode = 1;
});
