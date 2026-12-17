# AI 要闻聚合 · 部署说明

单仓库 + GitHub Pages + GitHub Actions。用户端与管理端是两条独立路径，**管理端不含鉴权，请勿在后台暴露敏感信息**；如需限制访问，用 GitHub Pages 的访问控制或自建带鉴权的中转。

## 目录结构（仓库根目录 = Pages 发布根）

```
ai-news-monitor/
├── index.html                       ← 用户端首页（只读内容，挂服务号菜单）
├── admin/
│   └── index.html                   ← 管理后台（规则、日志、服务号预览）
├── news.json                        ← 真实抓取数据（脚本自动写回）
├── weekly-preview.html              ← 每周周报预览（脚本自动生成）
├── wechat-send-log.json             ← 群发额度记录（仅月份/次数/时间，无凭证）
├── scripts/
│   ├── fetch_news.js                ← 每 12 小时抓取脚本
│   └── send_weekly.js               ← 每周周报生成/群发脚本
├── .github/workflows/
│   ├── update-news.yml              ← 每 12 小时抓取并提交（备份触发）
│   └── send-weekly.yml              ← 每周六生成周报并按需群发
└── DEPLOY.md
```

> 实际定时的主力是 `cloudflare-scheduler/`（Cloudflare Worker，每 12 小时 UTC 00:18/12:18 派发 workflow_dispatch），因为 GitHub 原生 schedule 曾长期不触发。上面 `.github/workflows/update-news.yml` 的 schedule 作为备份。

## 数据流（全部真实，无写死新闻）

1. 每 12 小时触发一次（UTC 00:18/12:18 = 北京 08:18/20:18，避开整点）→ 运行 `fetch_news.js`。降低频率是为了避免对信源站高频请求被判定为攻击行为。Worker 派发前会检查 news.json 若 12 小时内已更新则跳过。
2. 脚本并发抓 19 个实测可达的 RSS/Atom 源（中国 11 + 海外 8），单源超时 15s、失败重试 1 次；失败源跳过并记日志。
3. AI 相关性过滤 + 三类关键词分类 + URL/标题相似度去重（同事件多源合并）+ 7 天时间窗。
4. 新结果 + 上次条目增量合并（个别源临时失败不让内容骤减），取前 60 条原子写回 `news.json`；**用户端与看板最多展示 20 条**（页面内 `DISPLAY_LIMIT` 常量），周报精选 6 条。
5. 有变化则 commit + push，触发 Pages 重新发布 → 用户端页面读到最新 `news.json`。
6. `send-weekly.yml` 每周六北京 09:00 运行 `send_weekly.js`，从 `news.json` 精选周报。默认只生成预览；凭证齐全且 `SEND=1` 才调用微信群发接口，内置每月 4 次额度控制。

## 信源清单（全网 19 源，实测可达，2026-12-12）

中文源需**浏览器 UA** 才能拿到 RSS（脚本已统一设置），这是之前大量中文源"失效"的真实原因。

### 中国（11 源）

| 源 | 类型 | 地址 |
|---|---|---|
| 量子位 | 媒体 | https://www.qbitai.com/feed |
| 雷峰网 | 媒体 | https://www.leiphone.com/feed |
| IT之家 | 媒体 | https://www.ithome.com/rss/ |
| 极客公园 | 媒体 | https://www.geekpark.net/rss |
| 少数派 | 媒体 | https://sspai.com/feed |
| 掘金 | 社区 | https://juejin.cn/rss |
| 开源中国 | 社区 | https://www.oschina.net/news/rss |
| InfoQ中国 | 媒体 | https://www.infoq.cn/feed |
| 人人都是产品经理 | 媒体 | https://www.woshipm.com/feed |
| 奇客Solidot | 媒体 | https://www.solidot.org/index.rss |
| 钛媒体 | 媒体 | https://www.tmtpost.com/rss.xml |

### 海外（8 源）

| 源 | 类型 | 地址 |
|---|---|---|
| OpenAI | 官方 | https://openai.com/news/rss.xml |
| TechCrunch AI | 媒体 | https://techcrunch.com/category/artificial-intelligence/feed/ |
| The Verge AI | 媒体 | https://www.theverge.com/rss/ai-artificial-intelligence/index.xml |
| Ars Technica AI | 媒体 | https://arstechnica.com/ai/feed/ |
| WIRED AI | 媒体 | https://www.wired.com/feed/tag/ai/latest/rss |
| MIT Tech Review | 媒体 | https://www.technologyreview.com/feed/ |
| Hacker News | 社区 | https://hnrss.org/frontpage |
| Google AI Blog | 官方 | https://blog.google/technology/ai/rss/ |

**区域配额**：最终 60 条里中文至少占一半（`CN_QUOTA`，默认 `ceil(MAX_ITEMS/2)`），避免海外源淹没中文内容；不足时由另一区补足。用户端与管理端都提供「全网 / 中国 / 海外」筛选。

**已剔除**：机器之心、36氪（浏览器 UA 下仍返回反爬空 item）、虎嗅（超时）、Anthropic（404）、VentureBeat（429）、RSSHub（超时）。Google/Bing 中文聚合搜索 RSS 在当前网络不通（Google 超时、Bing 返回 HTML），未接入。公众号无官方 RSS，第三方转源易失效，不接主链路。

新增/移除信源：编辑 `scripts/fetch_news.js` 顶部 `SOURCES` 数组（注意带 `region: 'cn'` 或 `'global'`）。

## 本地运行（Node 18+，零 npm 依赖）

```bash
node scripts/fetch_news.js                 # 真实抓取，写回 news.json
node scripts/send_weekly.js                # 干跑，只生成 weekly-preview.html，不调用微信接口
SEND=1 node scripts/send_weekly.js         # 真群发（需环境变量凭证齐全）
```

可用环境变量（抓取）：`KEEP_DAYS`(7)、`MAX_ITEMS`(60)、`FETCH_TIMEOUT`(15000)、`FETCH_RETRIES`(1)、`CN_QUOTA`(默认 MAX_ITEMS 的一半，中文最低条数配额)。

## 部署步骤

### 第一步：建仓库并上传

新建一个 Public 仓库（例如 `ai-news-digest`），把上面的目录结构整体上传。隐藏目录 `.github` 传不上去时，用网页版 Create new file 直接键入 `.github/workflows/update-news.yml` 完整路径粘贴内容，或用命令行 push。

### 第二步：确认定时任务生效

两个 workflow 用 GitHub 内置 `GITHUB_TOKEN`（已声明 `contents: write`），**不需要个人访问令牌**。上传后到 Actions 页确认能看到两个工作流；点 `Run workflow` 手动触发一次抓取，确认 `news.json` 被更新并提交。

### 第三步：绑定 Pages

Settings → Pages → Source 选 `main` / **根目录（root）** → Save。得到公开链接 `https://<用户名>.github.io/<仓库名>/`。

验证：
- 用户端：`https://<用户名>.github.io/<仓库名>/` → 只读新闻列表，无任何规则字样。
- 后台：`https://<用户名>.github.io/<仓库名>/admin/` → 规则配置、日志、服务号预览。

### 第四步：挂服务号菜单

微信公众平台 → 认证服务号 → 自定义菜单 → 菜单项类型选「跳转网页」→ 填**用户端** Pages 链接 → 保存发布。后台地址不必挂菜单。

## 微信群发配置（可选，不做则只更新看板）

真群发需要认证服务号，且已开通群发接口权限。凭证**只放 GitHub Secrets，绝不写进仓库**。

在仓库 Settings → Secrets and variables → Actions 新建：

| Secret | 说明 | 必填 |
|---|---|---|
| `WECHAT_APPID` | 服务号 AppID | 是 |
| `WECHAT_APPSECRET` | 服务号 AppSecret | 是 |
| `WECHAT_THUMB_MEDIA_ID` | 已上传到永久素材库的封面图 media_id | 是 |
| `WECHAT_TAG_ID` | 按标签群发的标签 ID；留空则全量群发 | 否 |

封面图：先用公众平台或素材接口上传一张图片到**永久素材库**，拿到 `media_id` 填入 `WECHAT_THUMB_MEDIA_ID`（脚本用 `/material/add_news` 建图文，必须有封面 media_id）。

配置齐全后，`send-weekly.yml` 会自动把 `SEND=1` 传给脚本并真发；未配置则只生成 `weekly-preview.html`，跳过群发、不报错。每月额度 4 次由 `wechat-send-log.json` 控制，超出自动跳过。

## 安全与边界

- 仓库内无任何 token / AppSecret / 账户信息；access_token 只在脚本内存中，不落盘。
- 管理端无鉴权：Pages 链接公开可达，请勿在后台页面放敏感信息；如需访问限制请用 Pages 访问控制或带鉴权的中转。
- 用户端与管理端物理分离：用户端 `index.html` 不含任何抓取频率、运营指标、配置项；所有规则只在 `admin/`。
- 数据守卫：全源失败或无有效条目时保留上次 `news.json`，不写空文件；原子写盘避免半截 JSON。

## 已知限制

- 分类用关键词规则，非语义模型；误分可通过调整 `CATEGORIES` 关键词修正。
- 微信图文封面需预先上传拿 media_id；群发接口每月 4 次为平台硬限制。
- 历史推送条数、关注人数不在本仓库内，以微信公众平台后台为准。
