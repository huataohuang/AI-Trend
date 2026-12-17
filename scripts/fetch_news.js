#!/usr/bin/env node
/**
 * AI 新闻聚合 · 生产级抓取脚本
 *
 * 运行：node scripts/fetch_news.js
 * 由 GitHub Actions 每 12 小时触发（也可本地手动运行）。
 *
 * 设计要点：
 *  1. 真实抓取：官方博客 / 技术媒体标准 RSS / Atom，无写死新闻。
 *  2. 失败隔离：单源超时/异常先重试，仍失败则跳过；全失败时保留上次 news.json，绝不写空。
 *  3. 增量累积：新抓取结果 + 上次条目合并去重，个别源临时失败不会让内容骤减。
 *  4. 数据守卫：解析条数异常、全部分类为空时不落盘，保留旧数据。
 *  5. 原子写盘：临时文件 + rename，避免半截 JSON。
 *  6. 零依赖：Node 18+ 内置 fetch 即可。
 *
 * 可用环境变量：
 *  KEEP_DAYS        条目保留天数，默认 7
 *  MAX_ITEMS        最终条数上限，默认 60
 *  FETCH_TIMEOUT    单源超时毫秒，默认 15000
 *  FETCH_RETRIES    单源重试次数，默认 1
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const cfg = {
  keepDays:   +(process.env.KEEP_DAYS || 7),
  maxItems:   +(process.env.MAX_ITEMS || 60),
  timeout:    +(process.env.FETCH_TIMEOUT || 15000),
  retries:    +(process.env.FETCH_RETRIES || 1),
  maxPerSource: 12,
  dedupThreshold: 0.62
};

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'news.json');
const now = new Date();

// 全网信源矩阵：中国 + 海外，均为实测可达的标准 RSS / Atom（见 DEPLOY.md 信源清单）
// region 用于区域配额，保证中文内容不被海外源淹没；需浏览器 UA 的源在 fetch 时统一设置。
const SOURCES = [
  // ===== 中国（11 源）=====
  { id: 'qbitai',      name: '量子位',        url: 'https://www.qbitai.com/feed',        region: 'cn', kind: 'media',     weight: 3 },
  { id: 'leiphone',    name: '雷峰网',        url: 'https://www.leiphone.com/feed',      region: 'cn', kind: 'media',     weight: 3 },
  { id: 'ithome',      name: 'IT之家',        url: 'https://www.ithome.com/rss/',        region: 'cn', kind: 'media',     weight: 2 },
  { id: 'geekpark',    name: '极客公园',      url: 'https://www.geekpark.net/rss',       region: 'cn', kind: 'media',     weight: 2 },
  { id: 'sspai',       name: '少数派',        url: 'https://sspai.com/feed',            region: 'cn', kind: 'media',     weight: 2 },
  { id: 'juejin',      name: '掘金',          url: 'https://juejin.cn/rss',             region: 'cn', kind: 'community', weight: 1 },
  { id: 'oschina',     name: '开源中国',      url: 'https://www.oschina.net/news/rss',   region: 'cn', kind: 'community', weight: 1 },
  { id: 'infoq',       name: 'InfoQ中国',     url: 'https://www.infoq.cn/feed',          region: 'cn', kind: 'media',     weight: 2 },
  { id: 'woshipm',     name: '人人都是产品经理', url: 'https://www.woshipm.com/feed',    region: 'cn', kind: 'media',     weight: 1 },
  { id: 'solidot',     name: '奇客Solidot',   url: 'https://www.solidot.org/index.rss',  region: 'cn', kind: 'media',     weight: 1 },
  { id: 'tmtpost',     name: '钛媒体',        url: 'https://www.tmtpost.com/rss.xml',    region: 'cn', kind: 'media',     weight: 2 },
  // ===== 海外（8 源）=====
  { id: 'openai',      name: 'OpenAI',          url: 'https://openai.com/news/rss.xml',                                   region: 'global', kind: 'official',  weight: 3 },
  { id: 'techcrunch',  name: 'TechCrunch AI',   url: 'https://techcrunch.com/category/artificial-intelligence/feed/',      region: 'global', kind: 'media',     weight: 3 },
  { id: 'verge',       name: 'The Verge AI',    url: 'https://www.theverge.com/rss/ai-artificial-intelligence/index.xml',   region: 'global', kind: 'media',     weight: 3 },
  { id: 'ars',         name: 'Ars Technica AI', url: 'https://arstechnica.com/ai/feed/',                                  region: 'global', kind: 'media',     weight: 3 },
  { id: 'wired',       name: 'WIRED AI',        url: 'https://www.wired.com/feed/tag/ai/latest/rss',                      region: 'global', kind: 'media',     weight: 2 },
  { id: 'mit',         name: 'MIT Tech Review', url: 'https://www.technologyreview.com/feed/',                            region: 'global', kind: 'media',     weight: 2 },
  { id: 'hn',          name: 'Hacker News',     url: 'https://hnrss.org/frontpage',                                       region: 'global', kind: 'community', weight: 1 },
  { id: 'googleai',    name: 'Google AI Blog',  url: 'https://blog.google/technology/ai/rss/',                             region: 'global', kind: 'official',  weight: 2 }
];
const weightByName = Object.fromEntries(SOURCES.map(s => [s.name, s.weight]));
const regionByName = Object.fromEntries(SOURCES.map(s => [s.name, s.region]));
// 区域配额：中文至少占一半，避免海外源淹没；可从环境变量调整
const cnQuota = +(process.env.CN_QUOTA || Math.ceil(cfg.maxItems / 2));

// 三类内容的关键词（英文 + 中文）
const CATEGORIES = {
  model:   { label: '大模型研发', kw: ['gpt','claude','gemini','deepseek','qwen','llama','mistral','foundation model','training','pretrain','inference','reasoning','benchmark','open-weight','参数','模型','训练','推理','开源','新一代','大模型','微调'] },
  agent:   { label: '智能体应用', kw: ['agent','agentic','autonomous','multi-agent','mcp','tool use','function call','copilot','assistant','智能体','代理','自主','工具调用','工作流'] },
  industry:{ label: '行业应用',   kw: ['healthcare','medical','finance','bank','education','manufactur','retail','enterprise','industry','deploy','adoption','robot','delivery','privacy','policy','regulation','robotaxi','医疗','金融','教育','制造','零售','企业','落地','行业','应用','客户','政务','法律','机器人','数据','政策','监管','自动驾驶'] }
};
// AI 相关性闸门：命中任一词才收录，避免泛科技源（IT之家/少数派）涌入非 AI 新闻
const AI_GATE = [
  'ai','artificial intelligence','llm','model','agent','gpt','claude','gemini','deepseek','qwen','llama','mistral','sora','copilot','chatbot',
  '人工智能','大模型','智能体','算法','算力','神经网络','机器学习','深度学习','生成式','多模态','文生','图生','对话机器人','AIGC',
  'OpenAI','Anthropic','谷歌','Meta','英伟达','CUDA','ChatGPT','Gemini','豆包','文心','通义','智谱','月之暗面','Kimi','MiniMax','阶跃','商汤','科大讯飞'
];
// 中文源里"模型/智能体/数据"等词太泛，不作为闸门，只在已命中 AI_GATE 后参与分类评分

function stripTags(s) {
  let out = String(s || '');
  // 多轮"解码实体 → 剥标签"：RSS 里的 HTML 常被实体转义（&lt;div&gt;）甚至双重转义，
  // 必须先解码再剥标签，否则解码出来的 <div> 会漏到前端变成可见源码。
  for (let i = 0; i < 3; i++) {
    const before = out;
    out = out.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
      .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
      .replace(/&nbsp;|&#160;/gi, ' ')
      .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"').replace(/&apos;/gi, "'")
      .replace(/&amp;/gi, '&')
      .replace(/<[^>]*>/g, ' ');
    if (out === before) break;
  }
  return out.replace(/\s+/g, ' ').trim();
}
// 剥完标签后只剩"点击查看原文"这类无信息量文案的，直接弃用摘要
function cleanSummary(s) {
  let t = stripTags(s).replace(/^[\s>]+|[\s>]+$/g, '').trim();
  // 截断可能切在标签中间（如 <p style="cent），形成无闭合 > 的半截标签，剥不掉；直接丢弃
  t = t.replace(/\s*<[^>]*$/, '').trim();
  return /^(点击查看原文|阅读全文|阅读原文|查看全文|原文链接|more|read more)$/i.test(t) ? '' : t;
}
function pick(str, names) {
  for (const n of names) {
    const m = str.match(new RegExp('<' + n + '(\\s[^>]*)?>([\\s\\S]*?)</' + n + '>', 'i'));
    if (m) return stripTags(m[2]);
  }
  return '';
}
function pickAttr(str, tag, attr) {
  const m = str.match(new RegExp('<' + tag + '\\s[^>]*\\b' + attr + '=["\']([^"\']+)["\']', 'i'));
  return m ? stripTags(m[1]) : '';
}
function parseFeed(xml) {
  const atom = /<feed[\s>]/i.test(xml.slice(0, 2000));
  const itemRe = atom ? /<entry[\s>][\s\S]*?<\/entry>/gi : /<item[\s>][\s\S]*?<\/item>/gi;
  const blocks = xml.match(itemRe) || [];
  return blocks.slice(0, cfg.maxPerSource).map(b => {
    const title = pick(b, ['title']);
    let link = atom ? pickAttr(b, 'link', 'href') : pick(b, ['link', 'guid']);
    if (!link && atom) link = pick(b, ['link']);
    const date = pick(b, ['published', 'updated', 'pubDate', 'dc:date']) || new Date().toISOString();
    const summary = cleanSummary(pick(b, ['description', 'summary', 'content:encoded', 'content']));
    // 先完整清洗再截断；cleanSummary 已处理半截标签，这里再兜底去掉尾部 <...
    return { title, link, date, summary: summary.slice(0, 240).replace(/\s*<[^>]*$/, '').trim() };
  }).filter(x => x.title && x.link);
}
function classify(title, summary) {
  const text = (title + ' ' + summary).toLowerCase();
  const scores = {};
  Object.keys(CATEGORIES).forEach(k => {
    scores[k] = CATEGORIES[k].kw.reduce((n, w) => n + (text.includes(w) ? 1 : 0), 0);
  });
  const gate = AI_GATE.some(w => text.includes(w));
  const best = Object.keys(scores).sort((a, b) => scores[b] - scores[a])[0];
  if (!gate || scores[best] === 0) return null;
  return { key: best, label: CATEGORIES[best].label };
}
function normUrl(u) {
  try {
    const x = new URL(u);
    ['utm_source','utm_medium','utm_campaign','utm_term','utm_content','fbclid','gclid'].forEach(k => x.searchParams.delete(k));
    return x.hostname.replace(/^www\./, '') + x.pathname.replace(/\/$/, '') + x.search;
  } catch (_) { return String(u).trim(); }
}
function normTitle(t) { return String(t).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ').trim(); }
function tokens(t) { return new Set(normTitle(t).split(' ').filter(w => w.length > 1)); }
function jaccard(a, b) {
  const A = tokens(a), B = tokens(b);
  if (!A.size || !B.size) return 0;
  let hit = 0; A.forEach(w => { if (B.has(w)) hit++; });
  return hit / (A.size + B.size - hit);
}
function stableId(url) { return 'n-' + crypto.createHash('sha1').update(normUrl(url)).digest('hex').slice(0, 10); }
function readOld() {
  try {
    const d = JSON.parse(fs.readFileSync(OUT, 'utf8'));
    return Array.isArray(d.items) ? d.items : [];
  } catch (_) { return []; }
}

async function fetchWithRetry(src) {
  let lastErr;
  for (let attempt = 0; attempt <= cfg.retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), cfg.timeout);
    try {
      const res = await fetch(src.url, {
        signal: ctrl.signal,
        headers: {
          // 中文站普遍对非浏览器 UA 返回反爬页，统一用桌面浏览器 UA
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          'Accept': 'application/rss+xml,application/xml,text/xml,*/*',
          'Accept-Language': src.region === 'cn' ? 'zh-CN,zh;q=0.9' : 'en-US,en;q=0.9'
        }
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const xml = await res.text();
      const items = parseFeed(xml);
      if (!items.length) throw new Error('no items');
      return { src, items, attempts: attempt + 1 };
    } catch (e) {
      lastErr = e;
      if (attempt < cfg.retries) await new Promise(r => setTimeout(r, 800 * (attempt + 1)));
    } finally { clearTimeout(timer); }
  }
  throw lastErr;
}

(async function main() {
  const oldItems = readOld();
  const log = [];
  const results = await Promise.all(SOURCES.map(s => fetchWithRetry(s).catch(e => ({ src: s, error: String(e.message || e) }))));

  let raw = [];
  results.forEach(r => {
    if (r.error) { log.push('[跳过] ' + r.src.name + '：' + r.error); return; }
    log.push('[成功] ' + r.src.name + '：解析 ' + r.items.length + ' 条' + (r.attempts > 1 ? '（重试 ' + (r.attempts - 1) + ' 次）' : ''));
    r.items.forEach(it => raw.push({ ...it, source: r.src.name, sourceId: r.src.id, kind: r.src.kind }));
  });

  const okSources = results.filter(r => !r.error).length;
  if (okSources === 0) {
    console.error('[守卫] 全部 ' + SOURCES.length + ' 个信源失败，保留上次 news.json（' + oldItems.length + ' 条），不写任何文件。');
    log.forEach(l => console.error(l));
    process.exit(0);
  }

  // 新抓取条目 → 分类 + 时间窗过滤
  const cutoff = Date.now() - cfg.keepDays * 86400000;
  const fresh = [];
  raw.forEach(it => {
    const d = new Date(it.date);
    if (isNaN(d) || d.getTime() < cutoff) return;
    const cat = classify(it.title, it.summary);
    if (!cat) return;
    fresh.push({
      id: stableId(it.link), title: it.title, url: it.link,
      source: it.source, sourceId: it.sourceId, region: regionByName[it.source] || 'global',
      published: d.toISOString(), category: cat.key, categoryLabel: cat.label,
      summary: it.summary, sources: [{ name: it.source, url: it.link }]
    });
  });

  // 增量合并：新条目优先，旧条目补充本次未抓到的（仍在时间窗内）
  const pool = [];
  const seen = new Set();
  fresh.sort((a, b) => new Date(b.published) - new Date(a.published)).forEach(it => {
    const k = normUrl(it.url);
    if (seen.has(k)) return;
    seen.add(k); pool.push({ ...it, _u: k });
  });
  oldItems.forEach(o => {
    if (!o.url || new Date(o.published).getTime() < cutoff) return;
    const k = normUrl(o.url);
    if (seen.has(k)) return;
    if (pool.some(x => jaccard(x.title, o.title) >= cfg.dedupThreshold)) return;
    // 旧条目可能来自修复前的版本（摘要含漏网 HTML），合并时重新清洗一遍
    seen.add(k); pool.push({ ...o, summary: cleanSummary(o.summary), _u: k });
  });

  // 合并同源多源报道的来源标记 + 补齐区域（旧数据可能没有 region 字段）
  pool.forEach(x => {
    const merged = [];
    (x.sources || []).forEach(s => { if (!merged.some(m => m.name === s.name)) merged.push(s); });
    x.sources = merged;
    x.score = merged.reduce((n, s) => n + (weightByName[s.name] || 1), 0);
    if (!x.region) x.region = regionByName[x.source] || 'global';
    delete x._u;
  });

  // 区域配额：中文至少 cnQuota 条，避免全网被海外源淹没；不足时由另一区补足
  // 排序：时效优先（新闻聚合第一要务），权重仅作同时间段内的次要排序，避免高权重源扎堆
  pool.sort((a, b) => (new Date(b.published) - new Date(a.published)) || (b.score - a.score));
  const cn = pool.filter(x => x.region === 'cn');
  const global = pool.filter(x => x.region !== 'cn');
  const cnTake = Math.min(cnQuota, cn.length);
  const globalTake = Math.min(cfg.maxItems - cnTake, global.length);
  const picked = [...cn.slice(0, cnTake), ...global.slice(0, globalTake)];
  // 若配额之和不足上限，用另一区剩余条目补足
  const rest = [...cn.slice(cnTake), ...global.slice(globalTake)];
  const finalItems = picked.concat(rest.slice(0, cfg.maxItems - picked.length));

  // 数据守卫：本轮有效条目为 0 且旧数据存在 → 保留旧数据
  if (finalItems.length === 0 && oldItems.length) {
    console.error('[守卫] 本轮无有效条目，保留上次 news.json（' + oldItems.length + ' 条）。');
    log.forEach(l => console.error(l));
    process.exit(0);
  }

  const stats = { total: finalItems.length, byCategory: {}, bySource: {}, byRegion: { cn: 0, global: 0 } };
  Object.keys(CATEGORIES).forEach(k => stats.byCategory[k] = finalItems.filter(x => x.category === k).length);
  finalItems.forEach(x => {
    stats.bySource[x.source] = (stats.bySource[x.source] || 0) + 1;
    stats.byRegion[x.region === 'cn' ? 'cn' : 'global']++;
  });

  const payload = {
    updated: now.toISOString(),
    windowHours: 12,
    sources: SOURCES.map(s => ({ id: s.id, name: s.name, url: s.url, kind: s.kind, region: s.region })),
    stats, items: finalItems, logs: log
  };

  const tmp = OUT + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmp, OUT);
  log.forEach(l => console.log(l));
  console.log('[完成] ' + okSources + '/' + SOURCES.length + ' 源成功，写入 ' + finalItems.length +
    ' 条（中国 ' + stats.byRegion.cn + ' / 海外 ' + stats.byRegion.global + '）：' +
    Object.keys(CATEGORIES).map(k => CATEGORIES[k].label + ' ' + stats.byCategory[k]).join(' / '));
})();
