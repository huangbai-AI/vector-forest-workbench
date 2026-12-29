/**
 * 向量森林工作台 · 本机 Ego Lite 四平台创作者后台低风控只读采集器
 *
 * 核心防风控设计：
 * 1. 只在用户本机已登录的 Ego Lite 中以慢速真人间隔（5~10 秒随机停顿）只读打开各平台创作者后台首页/管理列表页，绝不访问小红书消费者主站 www.xiaohongshu.com。
 * 2. 小红书：只读 `creator.xiaohongshu.com/new/note-manager` 页面已渲染卡片，并在 `statistics/fans-data` 顺手回填近 30 天每日粉丝历史。
 * 3. 抖音：只读 `creator.douyin.com/creator-micro/content/manage` 页面卡片挂载的 React 内存对象拿精确到个位数的播放与互动，不调加密签名接口。
 * 4. B 站：在创作中心同源读取稿件列表与近 90 天每日涨粉趋势。
 * 5. 视频号：穿透 `wujie-app` shadowRoot 只读提取近 7 天粉丝表与已发作品卡片文字。
 * 6. 任何平台若未登录或出现扫码/验证提示，立即安全跳过并汇报，绝不重试硬闯；采集结束强制执行 `task.finish({ keep: [] })` 关闭任务空间。
 */

import { spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { join } from 'node:path'
import { todayDate } from '../src/model.js'
import { mergeSnapshots, normalizeDate, normalizeNumber, normalizeSnapshot } from '../src/analytics-import.js'

export function resolveEgoBrowserBin() {
  if (process.env.EGO_BROWSER_BIN?.trim()) return process.env.EGO_BROWSER_BIN.trim()
  const home = process.env.HOME || ''
  const candidates = [
    home && join(home, '.local', 'bin', 'ego-browser'),
    '/usr/local/bin/ego-browser',
    '/opt/homebrew/bin/ego-browser',
  ].filter(Boolean)
  for (const file of candidates) {
    try {
      accessSync(file, constants.X_OK)
      return file
    } catch {}
  }
  return ''
}

// ============================================================================
// 纯数据转换与提取解析器（可在 Node 与单元测试中直接验证）
// ============================================================================

export function parseXhsFansPayload(apiPayload, accountId = 'xhs-main', accountName = '小红书账号') {
  const thirty = apiPayload?.data?.thirty || apiPayload?.thirty
  if (!thirty || typeof thirty !== 'object') return null
  const followers = normalizeNumber(thirty.fans_count, { integer: true })
  if (!Number.isFinite(followers)) return null
  const gainMap = new Map((thirty.rise_fans_list || []).map(i => [normalizeDate(i.date), normalizeNumber(i.count, { integer: true })]))
  const lossMap = new Map((thirty.leave_fans_list || []).map(i => [normalizeDate(i.date), normalizeNumber(i.count, { integer: true })]))
  const list = (thirty.fans_list || [])
    .map(item => ({ day: normalizeDate(item.date), total: normalizeNumber(item.count, { integer: true }) }))
    .filter(item => item.day && Number.isFinite(item.total))
    .sort((a, b) => a.day.localeCompare(b.day))

  const daily = list.map((row, idx) => {
    const newF = gainMap.get(row.day) ?? null
    const lostF = lossMap.get(row.day) ?? null
    const netFromDiff = idx > 0 ? row.total - list[idx - 1].total : null
    const netFromGainLoss = Number.isFinite(newF) && Number.isFinite(lostF) ? newF - lostF : null
    return {
      accountId,
      day: row.day,
      values: {
        netFollowers: netFromGainLoss ?? netFromDiff,
        ...(Number.isFinite(newF) ? { newFollowers: newF } : {}),
        ...(Number.isFinite(lostF) ? { lostFollowers: lostF } : {}),
      },
    }
  })

  return {
    account: { id: accountId, platform: 'xhs', name: accountName, followers },
    daily,
  }
}

export function parseXhsRenderedCards(rawCards = [], accountId = 'xhs-main') {
  const contents = []
  for (const card of Array.isArray(rawCards) ? rawCards : []) {
    if (!card || card.unpublished) continue
    const id = String(card.id || '').trim()
    const title = String(card.title || '').trim()
    if (!id && !title) continue
    const stats = Array.isArray(card.stats) ? card.stats : []
    // 小红书笔记管理卡片底部 5 个图标顺序：浏览、评论、点赞、收藏、分享
    const views = normalizeNumber(stats[0], { integer: true })
    const comments = normalizeNumber(stats[1], { integer: true })
    const likes = normalizeNumber(stats[2], { integer: true })
    const saves = normalizeNumber(stats[3], { integer: true })
    const shares = normalizeNumber(stats[4], { integer: true })
    const published = normalizeDate(card.time)
    const timeMatch = String(card.time || '').match(/(\d{2}:\d{2})/)
    contents.push({
      id: id || undefined,
      accountId,
      title: title || '小红书笔记',
      published,
      ...(timeMatch ? { time: timeMatch[1] } : {}),
      ...(card.isVideo === false ? { type: '图文' } : card.isVideo === true ? { type: '视频' } : {}),
      ...(id ? { url: `https://www.xiaohongshu.com/explore/${id}` } : {}),
      views,
      comments,
      likes,
      saves,
      shares,
    })
  }
  return contents
}

export function parseDouyinFiberVideos(rawVideos = [], accountId = 'douyin-main') {
  const contents = []
  for (const v of Array.isArray(rawVideos) ? rawVideos : []) {
    if (!v || v.inReview) continue
    const id = String(v.id || v.aweme_id || '').trim()
    if (!id) continue
    const published = normalizeDate(v.publish_time ?? v.create_time ?? v.published)
    const stat = v.statistics || v
    contents.push({
      id,
      accountId,
      title: String(v.title || v.item_title || v.desc || '抖音作品').trim(),
      published,
      type: v.isImage ? '图文' : '视频',
      url: `https://www.douyin.com/video/${id}`,
      views: normalizeNumber(stat.play_count ?? stat.views, { integer: true }),
      likes: normalizeNumber(stat.digg_count ?? stat.likes, { integer: true }),
      comments: normalizeNumber(stat.comment_count ?? stat.comments, { integer: true }),
      saves: normalizeNumber(stat.collect_count ?? stat.saves, { integer: true }),
      shares: normalizeNumber(stat.share_count ?? stat.shares, { integer: true }),
    })
  }
  return contents
}

export function parseBilibiliCreatorPayload({ statData, fanGraphData, archivesData, accountId = 'bilibili-main', accountName = 'B 站账号' } = {}) {
  const followers = normalizeNumber(statData?.total_fans, { integer: true })
  const todayInc = normalizeNumber(statData?.incr_fans, { integer: true })
  const tendency = Array.isArray(fanGraphData?.tendency) ? fanGraphData.tendency : []
  const daily = tendency
    .map(row => ({
      accountId,
      day: normalizeDate(Number(row?.date_key) * 1000),
      values: { netFollowers: normalizeNumber(row?.total_inc, { integer: true }) },
    }))
    .filter(row => row.day && Number.isFinite(row.values.netFollowers))

  if (Number.isFinite(todayInc)) {
    const t = todayDate()
    if (!daily.some(d => d.day === t)) {
      daily.push({ accountId, day: t, values: { netFollowers: todayInc } })
    }
  }

  const contents = []
  for (const row of Array.isArray(archivesData?.arc_audits) ? archivesData.arc_audits : []) {
    const arc = row?.Archive
    const st = row?.stat
    if (!arc?.bvid || (arc.state != null && arc.state < 0)) continue
    contents.push({
      id: String(arc.bvid),
      accountId,
      title: String(arc.title || arc.bvid).trim(),
      published: normalizeDate(Number(arc.pubdate) * 1000),
      type: '视频',
      url: `https://www.bilibili.com/video/${arc.bvid}`,
      views: normalizeNumber(st?.view, { integer: true }),
      likes: normalizeNumber(st?.like, { integer: true }),
      comments: normalizeNumber(st?.reply, { integer: true }),
      saves: normalizeNumber(st?.favorite, { integer: true }),
      shares: normalizeNumber(st?.share, { integer: true }),
      coins: normalizeNumber(st?.coin, { integer: true }),
      danmaku: normalizeNumber(st?.danmaku, { integer: true }),
    })
  }

  if (!Number.isFinite(followers) && !contents.length && !daily.length) return null
  return {
    account: {
      id: accountId,
      platform: 'bilibili',
      name: accountName,
      ...(Number.isFinite(followers) ? { followers } : {}),
    },
    daily,
    contents,
  }
}

export function parseChannelsFollowerShadowText(shadowText = '', accountId = 'channels-main', accountName = '视频号账号') {
  const text = String(shadowText || '')
  const totalMatch = text.match(/关注者总数\s*\|\s*([\d,.]+\s*[万亿]?)/)
  const followers = totalMatch ? normalizeNumber(totalMatch[1], { integer: true }) : null
  // 视频号关注者明细表行格式：2026/12/20 | 净增 | 新增关注 | 取消关注 | 总关注者
  const rowRegex = /(\d{4})\/(\d{1,2})\/(\d{1,2})\s*\|\s*(-?[\d,]+)\s*\|\s*([\d,]+)\s*\|\s*([\d,]+)\s*\|\s*([\d,]+)/g
  const daily = []
  let m
  while ((m = rowRegex.exec(text)) !== null) {
    const day = normalizeDate(`${m[1]}-${m[2]}-${m[3]}`)
    if (!day) continue
    daily.push({
      accountId,
      day,
      values: {
        netFollowers: normalizeNumber(m[4], { integer: true }),
        newFollowers: normalizeNumber(m[5], { integer: true }),
        lostFollowers: normalizeNumber(m[6], { integer: true }),
      },
    })
  }
  if (!Number.isFinite(followers) && !daily.length) return null
  return {
    account: {
      id: accountId,
      platform: 'channels',
      name: accountName,
      ...(Number.isFinite(followers) ? { followers } : {}),
    },
    daily,
  }
}

export function parseChannelsPostItems(rawPosts = [], accountId = 'channels-main') {
  const contents = []
  for (const post of Array.isArray(rawPosts) ? rawPosts : []) {
    const title = String(post?.title || '').trim()
    if (!title) continue
    const published = normalizeDate(post.published || post.time)
    contents.push({
      id: post.id ? String(post.id).trim() : undefined,
      accountId,
      title: title.slice(0, 100),
      published,
      type: '视频',
      views: normalizeNumber(post.views, { integer: true }),
      likes: normalizeNumber(post.likes, { integer: true }),
      comments: normalizeNumber(post.comments, { integer: true }),
      saves: normalizeNumber(post.saves ?? post.recommend, { integer: true }),
      shares: normalizeNumber(post.shares, { integer: true }),
    })
  }
  return contents
}

// ============================================================================
// 页面内注入的只读 DOM 提取脚本生成（仅读取渲染完的节点与内存，不做任何写操作）
// ============================================================================

const IN_PAGE_SCRIPTS = {
  xhsCards: `(() => {
    const text = document.body?.innerText || '';
    const cards = [...document.querySelectorAll('.note-card')];
    if (/\\/login(?:[/?#]|$)/.test(location.href) || (!cards.length && /扫码登录|手机号登录|验证码登录/.test(text))) {
      return { loggedIn: false };
    }
    const nick = document.querySelector('.user-name, .creator-name, [class*="account-name"], [class*="nickname"]')?.innerText?.trim() || '';
    return {
      loggedIn: true,
      accountName: nick,
      cards: cards.map(c => {
        let id = '';
        try { id = JSON.parse(c.getAttribute('data-impression'))?.noteTarget?.value?.noteId || ''; } catch {}
        const rawText = c.innerText || '';
        return {
          id,
          title: (c.querySelector('.note-card__title')?.innerText || '').trim(),
          unpublished: /审核中|审核未通过|定时发布|笔记未通过|未发布|草稿|已删除/.test(rawText),
          time: (rawText.match(/\\d{4}-\\d{2}-\\d{2}\\s+\\d{2}:\\d{2}/) || [])[0] || '',
          stats: [...c.querySelectorAll('.note-card__stat')].map(e => e.innerText.trim()),
        };
      }),
    };
  })()`,

  xhsFans: `(async () => {
    if (/\\/login(?:[/?#]|$)/.test(location.href)) return { loggedIn: false };
    try {
      const r = await fetch('/api/galaxy/creator/data/fans/overall_new', { credentials: 'include' });
      if (!r.ok) return { loggedIn: true, payload: null };
      return { loggedIn: true, payload: await r.json() };
    } catch {
      return { loggedIn: true, payload: null };
    }
  })()`,

  douyinHome: `(async () => {
    const text = document.body?.innerText || '';
    if (/扫码登录|登录后查看|请先登录/.test(text) && !document.querySelector('[class*="avatar"]')) return { loggedIn: false };
    try {
      const r = await fetch('/web/api/media/user/info/', { credentials: 'include' });
      const data = r.ok ? await r.json() : null;
      const user = data?.user;
      if (!user) return { loggedIn: !/扫码登录|请先登录/.test(text), followers: null, accountName: '' };
      return { loggedIn: true, followers: user.follower_count ?? null, accountName: user.nickname || '' };
    } catch {
      return { loggedIn: true, followers: null, accountName: '' };
    }
  })()`,

  douyinManage: `(() => {
    const cards = [...document.querySelectorAll('[class*="video-card-"]')];
    const text = document.body?.innerText || '';
    if (!cards.length && /扫码登录|登录后查看|请先登录/.test(text)) return { loggedIn: false };
    const videos = [];
    const seen = new Set();
    for (const card of cards) {
      const key = Object.keys(card).find(k => k.startsWith('__reactFiber'));
      let fiber = key ? card[key] : null;
      let video = null;
      for (let i = 0; i < 25 && fiber; i++, fiber = fiber.return) {
        const pr = fiber.memoizedProps;
        if (!pr) continue;
        video = Object.values(pr).find(v => v && typeof v === 'object' && v.aweme_id && v.desc !== undefined);
        if (video) break;
      }
      if (!video || !video.aweme_id) continue;
      const id = String(video.aweme_id);
      if (seen.has(id)) continue;
      seen.add(id);
      const pub = Number(video.publish_time || video.create_time);
      if (video.status?.in_reviewing || (pub > 0 && pub * 1000 > Date.now())) continue;
      videos.push({
        id,
        title: String(video.item_title || video.desc || id),
        publish_time: pub,
        statistics: video.statistics || {},
      });
    }
    return { loggedIn: true, videos };
  })()`,

  bilibiliAll: `(async () => {
    if (/passport\\.bilibili\\.com|login/i.test(location.href)) return { loggedIn: false };
    try {
      const [navR, statR, fanR, arcR] = await Promise.all([
        fetch('https://api.bilibili.com/x/web-interface/nav', { credentials: 'include' }).then(r => r.json()).catch(() => null),
        fetch('/x/web/index/stat', { credentials: 'include' }).then(r => r.json()).catch(() => null),
        fetch('/x/web/data/v2/overview/stat/graph?period=2&s_locale=zh_CN&type=fan', { credentials: 'include' }).then(r => r.json()).catch(() => null),
        fetch('/x/web/archives?status=pubed&pn=1&ps=50&coop=1', { credentials: 'include' }).then(r => r.json()).catch(() => null),
      ]);
      if (navR?.code === -101 || statR?.code === -101 || arcR?.code === -101) return { loggedIn: false };
      return {
        loggedIn: true,
        accountName: navR?.data?.uname || '',
        uid: navR?.data?.mid ? String(navR.data.mid) : '',
        statData: statR?.data || null,
        fanGraphData: fanR?.data || null,
        archivesData: arcR?.data || null,
      };
    } catch {
      return { loggedIn: false };
    }
  })()`,

  channelsFollowers: `(() => {
    const root = document.querySelector('wujie-app')?.shadowRoot;
    const outerText = document.body?.innerText || '';
    if (!root) {
      if (/微信扫码|扫码登录|请使用微信扫描/.test(outerText)) return { loggedIn: false };
      return { loggedIn: true, shadowText: '' };
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const parts = [];
    let node;
    while ((node = walker.nextNode())) {
      const p = node.parentElement;
      if (p && /STYLE|SCRIPT/.test(p.tagName)) continue;
      const v = node.textContent.trim().replace(/\\s+/g, ' ');
      if (v) parts.push(v);
    }
    const shadowText = parts.join(' | ');
    if (/微信扫码|扫码登录|请使用微信扫描/.test(shadowText) && !/关注者总数/.test(shadowText)) {
      return { loggedIn: false };
    }
    const nick = root.querySelector('.finder-nickname, [class*="nickname"], [class*="account-name"]')?.textContent?.trim() || '';
    return { loggedIn: true, accountName: nick, shadowText };
  })()`,

  channelsPosts: `(() => {
    const root = document.querySelector('wujie-app')?.shadowRoot;
    if (!root) return { loggedIn: true, posts: [] };
    const items = [...root.querySelectorAll('.post-feed-item')];
    const posts = items.map(card => {
      const rawText = (card.innerText || '').trim();
      const lines = rawText.split(/\\n+/).map(s => s.trim()).filter(Boolean);
      const timeLine = lines.find(l => /\\d{4}[/-]\\d{1,2}[/-]\\d{1,2}|\\d{1,2}月\\d{1,2}日/.test(l)) || '';
      const title = lines.find(l => l !== timeLine && !/^[\\d,.万]+$/.test(l) && !/^(?:已发表|审核中|定时发表)$/.test(l)) || lines[0] || '';
      const metrics = {};
      for (const d of card.querySelectorAll('.data-item')) {
        const html = d.innerHTML || '';
        const val = (d.innerText || '').trim();
        if (/eyes/i.test(html)) metrics.views = val;
        else if (/outlined-like|like/i.test(html)) metrics.likes = val;
        else if (/comment/i.test(html)) metrics.comments = val;
        else if (/icon-share|share|forward/i.test(html)) metrics.shares = val;
        else if (/thumb|fav/i.test(html)) metrics.recommend = val;
      }
      return { title, time: timeLine, ...metrics };
    }).filter(p => p.title);
    return { loggedIn: true, posts };
  })()`,
}

// ============================================================================
// Ego Lite 慢速任务空间采集执行器（每次执行完毕强制关闭任务空间）
// ============================================================================

export async function collectCreatorAnalyticsViaEgoLite({
  platforms = ['xhs', 'douyin', 'bilibili', 'channels'],
  slowMinMs = 4500,
  slowMaxMs = 8000,
} = {}) {
  const bin = resolveEgoBrowserBin()
  if (!bin) {
    throw new Error('本机未检测到 ego-browser（Ego Lite），请先打开 Ego Lite 或直接拖入后台导出的表格')
  }
  const wanted = platforms.filter(p => ['xhs', 'douyin', 'bilibili', 'channels'].includes(p))
  if (!wanted.length) {
    throw new Error('请至少选择一个要读取的平台')
  }

  const spaceName = `vf-analytics-readonly-${Date.now()}`
  const driverScript = `
const wanted = ${JSON.stringify(wanted)};
const SCRIPTS = ${JSON.stringify(IN_PAGE_SCRIPTS)};
const minWait = ${Math.max(2500, Number(slowMinMs) || 4500)};
const maxWait = ${Math.max(4000, Number(slowMaxMs) || 8000)};
const pause = (a = minWait, b = maxWait) => new Promise(r => setTimeout(r, Math.round(a + Math.random() * Math.max(0, b - a))));

const out = { platforms: {}, errors: {} };
let task = null;
try {
  task = await createTaskSpace(${JSON.stringify(spaceName)});
  const page = task.page("p1");

  for (let idx = 0; idx < wanted.length; idx++) {
    const plat = wanted[idx];
    if (idx > 0) await pause();
    try {
      if (plat === "bilibili") {
        await page.goto("https://member.bilibili.com/platform/home");
        await pause(5500, 8500);
        out.platforms.bilibili = await page.evaluate(SCRIPTS.bilibiliAll);
      } else if (plat === "xhs") {
        await page.goto("https://creator.xiaohongshu.com/statistics/fans-data");
        await pause(5500, 8500);
        const fans = await page.evaluate(SCRIPTS.xhsFans);
        if (fans?.loggedIn === false) {
          out.platforms.xhs = { loggedIn: false };
        } else {
          await pause(4500, 7500);
          await page.goto("https://creator.xiaohongshu.com/new/note-manager");
          await pause(7500, 11000);
          const notes = await page.evaluate(SCRIPTS.xhsCards);
          out.platforms.xhs = {
            loggedIn: notes?.loggedIn !== false,
            accountName: notes?.accountName || "",
            fansPayload: fans?.payload || null,
            cards: notes?.cards || [],
          };
        }
      } else if (plat === "douyin") {
        await page.goto("https://creator.douyin.com/creator-micro/home");
        await pause(5000, 8000);
        const home = await page.evaluate(SCRIPTS.douyinHome);
        if (home?.loggedIn === false) {
          out.platforms.douyin = { loggedIn: false };
        } else {
          await pause(4500, 7500);
          await page.goto("https://creator.douyin.com/creator-micro/content/manage");
          await pause(6500, 9500);
          const manage = await page.evaluate(SCRIPTS.douyinManage);
          out.platforms.douyin = {
            loggedIn: manage?.loggedIn !== false,
            accountName: home?.accountName || "",
            followers: home?.followers ?? null,
            videos: manage?.videos || [],
          };
        }
      } else if (plat === "channels") {
        await page.goto("https://channels.weixin.qq.com/platform/statistic/follower");
        await pause(8000, 11500);
        const fl = await page.evaluate(SCRIPTS.channelsFollowers);
        if (fl?.loggedIn === false) {
          out.platforms.channels = { loggedIn: false };
        } else {
          await pause(4500, 7500);
          await page.goto("https://channels.weixin.qq.com/platform/post/list");
          await pause(8500, 12000);
          const posts = await page.evaluate(SCRIPTS.channelsPosts);
          out.platforms.channels = {
            loggedIn: true,
            accountName: fl?.accountName || "",
            shadowText: fl?.shadowText || "",
            posts: posts?.posts || [],
          };
        }
      }
    } catch (e) {
      out.errors[plat] = e?.message || "页面读取失败";
    }
  }
} finally {
  if (task) {
    try { await task.finish({ keep: [] }); } catch {}
  }
}
console.log("VF_ANALYTICS_RESULT:" + JSON.stringify(out));
`

  const rawResult = await new Promise((resolve, reject) => {
    const child = spawn(bin, ['nodejs'], { stdio: ['pipe', 'pipe', 'pipe'] })
    let combinedOut = ''
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      reject(new Error('本机浏览器读取超时（已自动中止以保护账号）'))
    }, 180000)

    child.stdout.on('data', chunk => { combinedOut += chunk.toString('utf8') })
    child.stderr.on('data', chunk => { combinedOut += chunk.toString('utf8') })
    child.on('error', err => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', () => {
      clearTimeout(timer)
      const markerLine = combinedOut.split(/\r?\n/).find(line => line.includes('VF_ANALYTICS_RESULT:'))
      if (!markerLine) {
        return reject(new Error('未能从 Ego Lite 获取读取回执，请确认 Ego Lite 已正常启动'))
      }
      try {
        const jsonPart = markerLine.slice(markerLine.indexOf('VF_ANALYTICS_RESULT:') + 'VF_ANALYTICS_RESULT:'.length)
        resolve(JSON.parse(jsonPart))
      } catch {
        reject(new Error('解析 Ego Lite 返回结果失败'))
      }
    })
    child.stdin.end(driverScript)
  })

  return assembleEgoLiteSnapshot(rawResult)
}

export function assembleEgoLiteSnapshot(rawResult) {
  let combined = normalizeSnapshot(null)
  const report = []
  const platData = rawResult?.platforms || {}
  const platErrors = rawResult?.errors || {}

  // 1. Bilibili
  if (platData.bilibili) {
    if (!platData.bilibili.loggedIn) {
      report.push({ platform: 'bilibili', status: 'not_logged_in', message: 'B 站创作者后台未登录' })
    } else {
      const accountId = platData.bilibili.uid ? `bilibili-${platData.bilibili.uid}` : 'bilibili-main'
      const parsed = parseBilibiliCreatorPayload({
        ...platData.bilibili,
        accountId,
        accountName: platData.bilibili.accountName || 'B 站账号',
      })
      if (parsed) {
        combined = mergeSnapshots(combined, {
          kind: 'backend',
          date: todayDate(),
          accounts: [parsed.account],
          daily: parsed.daily,
          contents: parsed.contents,
        })
        report.push({
          platform: 'bilibili',
          status: 'ok',
          followers: parsed.account.followers ?? null,
          backfilledDays: parsed.daily.length,
          contents: parsed.contents.length,
          message: `B 站：已读 ${parsed.contents.length} 条作品，回填 ${parsed.daily.length} 天涨粉趋势`,
        })
      } else {
        report.push({ platform: 'bilibili', status: 'empty', message: 'B 站未读到有效作品或粉丝数据' })
      }
    }
  } else if (platErrors.bilibili) {
    report.push({ platform: 'bilibili', status: 'error', message: `B 站：${platErrors.bilibili}` })
  }

  // 2. Xiaohongshu
  if (platData.xhs) {
    if (!platData.xhs.loggedIn) {
      report.push({ platform: 'xhs', status: 'not_logged_in', message: '小红书创作者后台未登录' })
    } else {
      const accountName = platData.xhs.accountName || '小红书账号'
      const accountId = 'xhs-main'
      const fansParsed = parseXhsFansPayload(platData.xhs.fansPayload, accountId, accountName)
      const contents = parseXhsRenderedCards(platData.xhs.cards, accountId)
      const account = fansParsed?.account || { id: accountId, platform: 'xhs', name: accountName }
      const daily = fansParsed?.daily || []
      if (Number.isFinite(account.followers) || contents.length || daily.length) {
        combined = mergeSnapshots(combined, {
          kind: 'backend',
          date: todayDate(),
          accounts: [account],
          daily,
          contents,
        })
        report.push({
          platform: 'xhs',
          status: 'ok',
          followers: account.followers ?? null,
          backfilledDays: daily.length,
          contents: contents.length,
          message: `小红书：已读 ${contents.length} 条笔记，回填 ${daily.length} 天粉丝历史`,
        })
      } else {
        report.push({ platform: 'xhs', status: 'empty', message: '小红书后台未读到笔记卡片或粉丝数据' })
      }
    }
  } else if (platErrors.xhs) {
    report.push({ platform: 'xhs', status: 'error', message: `小红书：${platErrors.xhs}` })
  }

  // 3. Douyin
  if (platData.douyin) {
    if (!platData.douyin.loggedIn) {
      report.push({ platform: 'douyin', status: 'not_logged_in', message: '抖音创作者后台未登录' })
    } else {
      const accountId = 'douyin-main'
      const accountName = platData.douyin.accountName || '抖音账号'
      const followers = normalizeNumber(platData.douyin.followers, { integer: true })
      const contents = parseDouyinFiberVideos(platData.douyin.videos, accountId)
      if (Number.isFinite(followers) || contents.length) {
        combined = mergeSnapshots(combined, {
          kind: 'backend',
          date: todayDate(),
          accounts: [{ id: accountId, platform: 'douyin', name: accountName, ...(Number.isFinite(followers) ? { followers } : {}) }],
          contents,
        })
        report.push({
          platform: 'douyin',
          status: 'ok',
          followers,
          backfilledDays: 0,
          contents: contents.length,
          message: `抖音：已读 ${contents.length} 条作品精确统计${Number.isFinite(followers) ? `（粉丝 ${followers}）` : ''}`,
        })
      } else {
        report.push({ platform: 'douyin', status: 'empty', message: '抖音后台未读到作品卡片' })
      }
    }
  } else if (platErrors.douyin) {
    report.push({ platform: 'douyin', status: 'error', message: `抖音：${platErrors.douyin}` })
  }

  // 4. Channels (视频号)
  if (platData.channels) {
    if (!platData.channels.loggedIn) {
      report.push({ platform: 'channels', status: 'not_logged_in', message: '视频号助手未登录或扫码已过期' })
    } else {
      const accountId = 'channels-main'
      const accountName = platData.channels.accountName || '视频号账号'
      const fansParsed = parseChannelsFollowerShadowText(platData.channels.shadowText, accountId, accountName)
      const contents = parseChannelsPostItems(platData.channels.posts, accountId)
      const account = fansParsed?.account || { id: accountId, platform: 'channels', name: accountName }
      const daily = fansParsed?.daily || []
      if (Number.isFinite(account.followers) || contents.length || daily.length) {
        combined = mergeSnapshots(combined, {
          kind: 'backend',
          date: todayDate(),
          accounts: [account],
          daily,
          contents,
        })
        report.push({
          platform: 'channels',
          status: 'ok',
          followers: account.followers ?? null,
          backfilledDays: daily.length,
          contents: contents.length,
          message: `视频号：已读 ${contents.length} 条作品，回填 ${daily.length} 天粉丝数据`,
        })
      } else {
        report.push({ platform: 'channels', status: 'empty', message: '视频号助手未读到有效内容（可能扫码登录已过期）' })
      }
    }
  } else if (platErrors.channels) {
    report.push({ platform: 'channels', status: 'error', message: `视频号：${platErrors.channels}` })
  }

  return { snapshot: combined, report }
}
