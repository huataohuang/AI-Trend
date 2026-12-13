#!/usr/bin/env node
/**
 * AI 新闻聚合 · 微信服务号周报脚本
 *
 * 默认【干跑】：只用 news.json 生成本周精选并输出预览文件，不调用任何微信接口。
 * 真正群发需同时满足：
 *   - 环境变量 SEND=1
 *   - WECHAT_APPID / WECHAT_APPSECRET / WECHAT_THUMB_MEDIA_ID 齐全
 *   - 当月群发额度未满 4 次
 *
 * 安全约定：
 *  - 凭证只从环境变量读取（GitHub 里配置为 Secrets），绝不写进仓库或日志。
 *  - access_token 只在内存中，不落盘。
 *  - 额度记录只存月份/次数/时间，不含任何敏感信息。
 *
 * 运行：
 *   node scripts/send_weekly.js                 # 干跑，生成 weekly-preview.html
 *   SEND=1 node scripts/send_weekly.js          # 真群发（凭证齐全时）
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const NEWS = path.join(ROOT, 'news.json');
const PREVIEW = path.join(ROOT, 'weekly-preview.html');
const SENDLOG = path.join(ROOT, 'wechat-send-log.json');
const API = 'https://api.weixin.qq.com/cgi-bin';

const env = {
  appid:  process.env.WECHAT_APPID || '',
  secret: process.env.WECHAT_APPSECRET || '',
  thumb:  process.env.WECHAT_THUMB_MEDIA_ID || '',
  tagid:  process.env.WECHAT_TAG_ID || '',       // 可选：按标签群发；留空则全量
  send:   process.env.SEND === '1'
};
const MONTHLY_QUOTA = 4;

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return fallback; }
}
function esc(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function weekNo(d) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = (t.getUTCDay() + 6) % 7;
  t.setUTCDate(t.getUTCDate() - dayNum + 3);
  const first = new Date(Date.UTC(t.getUTCFullYear(), 0, 4));
  const dif = t - first;
  return 1 + Math.round(dif / 604800000);
}
function pickWeekly(items) {
  const byCat = { model: [], agent: [], industry: [] };
  items.forEach(x => { if (byCat[x.category]) byCat[x.category].push(x); });
  const out = [];
  // 三类各取 2 条，不足从余量补齐，总计约 6 条
  ['model', 'agent', 'industry'].forEach(k => out.push(...byCat[k].slice(0, 2)));
  if (out.length < 6) {
    const chosen = new Set(out.map(x => x.url));
    items.forEach(x => { if (out.length < 6 && !chosen.has(x.url)) { out.push(x); chosen.add(x.url); } });
  }
  return out.slice(0, 8);
}
function buildArticle(items, wk) {
  let body = '';
  items.forEach((x, i) => {
    const cat = { model:'大模型研发', agent:'智能体应用', industry:'行业应用' }[x.category] || 'AI';
    body += '<section style="margin:0 0 22px;line-height:1.7;font-size:15px;color:#333;">' +
      '<p style="margin:0 0 6px;font-size:12px;color:#0071e3;font-weight:bold;">' + esc(cat) + ' · ' + esc(x.source) + '</p>' +
      '<p style="margin:0 0 6px;font-size:17px;font-weight:bold;color:#1d1d1f;">' + (i + 1) + '. ' + esc(x.title) + '</p>' +
      (x.summary ? '<p style="margin:0;color:#666;font-size:14px;">' + esc(x.summary) + '</p>' : '') +
      '</section>';
  });
  const html = '<div style="max-width:677px;margin:0 auto;padding:16px;font-family:-apple-system,PingFang SC,Microsoft YaHei,sans-serif;">' +
    '<h1 style="font-size:22px;color:#1d1d1f;">AI 要闻周报 · 第 ' + wk + ' 周</h1>' +
    '<p style="font-size:14px;color:#888;margin:0 0 24px;">本周精选 ' + items.length + ' 条，覆盖大模型、智能体与行业应用。</p>' +
    body +
    '<p style="font-size:12px;color:#aaa;border-top:1px solid #eee;padding-top:12px;">内容聚合自公开信源，点击原文标题可查看详情。</p>' +
    '</div>';
  return { title: 'AI 要闻周报 · 第 ' + wk + ' 周', digest: '本周精选 ' + items.length + ' 条 AI 要闻', content: html };
}
function writePreview(article, items, wk) {
  const rows = items.map((x, i) =>
    '<tr><td style="padding:8px;border-bottom:1px solid #eee">' + (i + 1) + '</td>' +
    '<td style="padding:8px;border-bottom:1px solid #eee">' + esc(x.title) + '</td>' +
    '<td style="padding:8px;border-bottom:1px solid #eee">' + esc(x.source) + '</td></tr>'
  ).join('');
  const doc = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>周报预览 · 第 ' + wk + ' 周</title>' +
    '<style>body{font-family:-apple-system,PingFang SC,Microsoft YaHei,sans-serif;max-width:760px;margin:32px auto;padding:0 18px;color:#1d1d1f}' +
    'table{border-collapse:collapse;width:100%;font-size:13px}h1{font-size:26px}h2{font-size:17px;margin-top:32px}' +
    '.note{background:#fff7e6;border:1px solid #ffd591;padding:12px 14px;border-radius:8px;font-size:13px;line-height:1.7}</style></head><body>' +
    '<div class="note"><b>干跑预览</b> · 本文件由 send_weekly.js 生成，未调用微信接口、未真实群发。设置 SEND=1 且凭证齐全才会真发。</div>' +
    '<h1>AI 要闻周报 · 第 ' + wk + ' 周</h1>' +
    '<h2>推送摘要</h2><table><thead><tr><th>#</th><th>标题</th><th>来源</th></tr></thead><tbody>' + rows + '</tbody></table>' +
    '<h2>图文正文预览</h2>' + article.content + '</body></html>';
  fs.writeFileSync(PREVIEW, doc, 'utf8');
}
function checkQuota() {
  const log = readJson(SENDLOG, { month: '', count: 0, history: [] });
  const m = new Date().toISOString().slice(0, 7);
  if (log.month !== m) return { log: { month: m, count: 0, history: log.history || [] }, used: 0, ok: true };
  const used = log.count || 0;
  return { log, used, ok: used < MONTHLY_QUOTA };
}
function recordSend(log, mediaId) {
  log.count = (log.count || 0) + 1;
  log.history.push({ date: new Date().toISOString(), media_id: mediaId });
  log.history = log.history.slice(-24);
  fs.writeFileSync(SENDLOG, JSON.stringify(log, null, 2), 'utf8');
}

async function wxGetToken() {
  const url = API + '/token?grant_type=client_credential&appid=' + encodeURIComponent(env.appid) + '&secret=' + encodeURIComponent(env.secret);
  const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
  const j = await r.json();
  if (j.errcode) throw new Error('获取 access_token 失败：errcode ' + j.errcode + ' ' + (j.errmsg || ''));
  if (!j.access_token) throw new Error('获取 access_token 失败：响应无 token');
  return j.access_token;
}
async function wxAddNews(token, article) {
  const body = {
    articles: [{
      title: article.title,
      thumb_media_id: env.thumb,
      digest: article.digest,
      show_cover_pic: 0,
      content: article.content,
      content_source_url: '',
      need_open_comment: 0,
      only_fans_can_comment: 0
    }]
  };
  const r = await fetch(API + '/material/add_news?access_token=' + encodeURIComponent(token), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000)
  });
  const j = await r.json();
  if (j.errcode) throw new Error('新建图文素材失败：errcode ' + j.errcode + ' ' + (j.errmsg || ''));
  return j.media_id;
}
async function wxMassSend(token, mediaId) {
  const body = env.tagid
    ? { filter: { is_to_all: false, tag_id: env.tagid }, mpnews: { media_id: mediaId }, msgtype: 'mpnews', send_ignore_reprint: 0 }
    : { filter: { is_to_all: true }, mpnews: { media_id: mediaId }, msgtype: 'mpnews', send_ignore_reprint: 0 };
  const r = await fetch(API + '/message/mass/sendall?access_token=' + encodeURIComponent(token), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000)
  });
  const j = await r.json();
  if (j.errcode) throw new Error('群发失败：errcode ' + j.errcode + ' ' + (j.errmsg || ''));
  return j;
}

(async function main() {
  const news = readJson(NEWS, null);
  if (!news || !Array.isArray(news.items) || !news.items.length) {
    console.error('[错误] news.json 无有效数据，请先运行 fetch_news.js。');
    process.exit(1);
  }
  const wk = weekNo(new Date());
  const items = pickWeekly(news.items);
  const article = buildArticle(items, wk);
  writePreview(article, items, wk);
  console.log('[预览] 已生成 ' + PREVIEW + '，精选 ' + items.length + ' 条。');
  console.log('[标题] ' + article.title);
  items.forEach((x, i) => console.log('  ' + (i + 1) + '. [' + x.category + '] ' + x.title.slice(0, 60)));

  if (!env.send) {
    console.log('[干跑] SEND 未设为 1，未调用微信接口、未真实群发。');
    process.exit(0);
  }

  const missing = [];
  if (!env.appid) missing.push('WECHAT_APPID');
  if (!env.secret) missing.push('WECHAT_APPSECRET');
  if (!env.thumb) missing.push('WECHAT_THUMB_MEDIA_ID');
  if (missing.length) {
    console.error('[跳过] 真群发缺少凭证：' + missing.join(', ') + '。请在 GitHub Secrets 配置后重试。');
    process.exit(0);
  }
  const q = checkQuota();
  if (!q.ok) {
    console.error('[跳过] 本月已群发 ' + q.used + ' 次，达到 ' + MONTHLY_QUOTA + ' 次额度上限，未发送。');
    process.exit(0);
  }
  try {
    const token = await wxGetToken();
    const mediaId = await wxAddNews(token, article);
    const res = await wxMassSend(token, mediaId);
    recordSend(q.log, mediaId);
    console.log('[成功] 周报已群发，media_id=' + mediaId + '，msg_id=' + (res.msg_id || '') +
      '。本月 ' + (q.used + 1) + '/' + MONTHLY_QUOTA + ' 条。');
  } catch (e) {
    console.error('[失败] ' + String(e.message || e) + '；额度未记录，可修复后重试。');
    process.exit(1);
  }
})();
