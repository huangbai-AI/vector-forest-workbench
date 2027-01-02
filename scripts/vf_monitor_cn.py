"""Mac mini 国内平台监测。仅复用已登记的采集小号，锁和账号状态与 vf-macmini-worker 共用。"""
from __future__ import annotations

import fcntl
import importlib
import json
import os
import re
import shutil
import subprocess
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from urllib.parse import quote

SH = timezone(timedelta(hours=8))
SITES = {
    'douyin': ('https://www.douyin.com/search/{}?type=video', 'https://www.douyin.com/user/',
               r'MS4w[\w-]{16,140}', 'https://www.douyin.com/video/', r'\d{15,21}'),
    'xiaohongshu': ('https://www.xiaohongshu.com/search_result?keyword={}&type=51&sort=popularity_descending',
                     'https://www.xiaohongshu.com/user/profile/', r'[a-f0-9]{24}',
                     'https://www.xiaohongshu.com/explore/', r'[a-f0-9]{24}'),
    'bilibili': ('https://search.bilibili.com/video?keyword={}', 'https://space.bilibili.com/',
                 r'[1-9]\d{0,19}', 'https://www.bilibili.com/video/', r'BV[A-Za-z0-9]{10}'),
}


def _number(label):
    raw = str(label).strip()
    match = re.fullmatch(r'(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?([万亿wWkK]?)(\+?)', raw, re.ASCII)
    if not match or len(raw) > 20:
        return None, 'missing'
    whole, frac, unit, plus = match.groups()
    scale = {'亿': 100000000, '万': 10000, 'w': 10000, 'k': 1000, '': 1}[unit.lower()]
    value = int(Decimal(whole.replace(',', '') + (frac or '')) * scale)
    return value, 'rounded' if unit or plus or frac else 'exact'


def _published(label, now, weekly=False):
    text = str(label or '').strip(' ·').replace('年', '-').replace('月', '-').replace('日', '')
    text = re.sub('^发布时间[：:]?', '', text).strip()
    if weekly:
        # 只有本次按周筛过的搜索卡可补全年份。相对时间不伪造秒级的发布时间。
        if re.fullmatch(r'\d{1,2}-\d{1,2}', text):
            for year in (now.year, now.year - 1):
                try:
                    dt = datetime.strptime(f'{year}-{text}', '%Y-%m-%d').date()
                except ValueError:
                    continue
                if dt <= now.date():
                    return {'publishedDay': dt.isoformat()}
        relative = re.fullmatch(r'(\d{1,3})\s*(小时|分钟)前', text)
        if relative:
            seconds = 3600 if relative[2] == '小时' else 60
            newest = now - timedelta(seconds=int(relative[1]) * seconds)
            oldest = newest - timedelta(seconds=seconds)
            if oldest.date() == newest.date():
                return {'publishedDay': newest.date().isoformat()}
        if text == '刚刚':
            return {'publishedDay': now.date().isoformat()} if now.hour or now.minute else {}
    for word, days in [('昨天', 1), ('今天', 0)]:
        if text.startswith(word):
            text = (now - timedelta(days=days)).date().isoformat() + text[len(word):]
    for pattern in ('%Y-%m-%d %H:%M:%S', '%Y-%m-%d %H:%M', '%Y-%m-%d'):
        try:
            dt = datetime.strptime(text, pattern).replace(tzinfo=SH)
            if dt > now:
                return {}
            return {'publishedAt': dt.isoformat()} if ':' in pattern else {'publishedDay': dt.date().isoformat()}
        except ValueError:
            pass
    return {}


def _row(platform, raw, now, weekly=False):
    _, home, aid_pattern, link, pid_pattern = SITES[platform]
    aid, pid = str(raw.get('aid') or ''), str(raw.get('pid') or '')
    if not re.fullmatch(aid_pattern, aid, re.ASCII):
        aid = ''
    if not re.fullmatch(pid_pattern, pid, re.ASCII):
        pid = ''
    if not pid and not aid:
        return None
    fans, precision = _number(raw.get('fans') if aid else None)
    row = dict(authorId=aid, author=str(raw.get('name') or '')[:100], profileUrl=home + aid if aid else '',
               followers=fans, precision=precision, observedAt=raw.get('time') or now.isoformat())
    if pid:
        title = str(raw.get('title') or '').strip()[:500]
        if not title:
            return None
        row.update(postId=pid, url=link + pid, title=title, pinned=bool(raw.get('pinned')),
                   topics=list(dict.fromkeys(re.findall(r'#([^#\s，。！!]{1,48})', title)))[:10],
                   **_published(raw.get('published'), now, weekly))
        for key in ('likes', 'views', 'comments', 'saves', 'shares', 'coins'):
            row[key], row[key + 'Precision'] = _number(raw.get(key))
    return row


def _account(platform, verify=False):
    home = Path.home()
    if not (home / '.vf-macmini-worker.json').is_file():
        return None
    if platform == 'xiaohongshu':
        path = Path(os.getenv('VF_XHS_SLOT_STATE_FILE') or home / '.vf-xhs-accounts-state.json')
        slot = 'xhs-backup'
        record = json.loads(path.read_text()).get('slots', {}).get(slot, {})
        if record.get('status') != 'ok':
            return None
        nick = record.get('accountName')
    else:
        path = Path(os.getenv('VF_PLATFORM_STATE_FILE') or home / '.vf-platform-accounts-state.json')
        record = json.loads(path.read_text()).get(platform, {})
        slot = record.get('slot')
        nick = record.get('accountNamesBySlot', {}).get(slot)
        if (slot not in ('default', 'xhs-backup') or record.get('status', 'ok') != 'ok'
                or record.get('accountNameSlot') != slot or not nick):
            return None
    # 默认槽也可能是个人账号。必须与独立监测名单以及实际登录身份同时相符。
    from vf_monitor_global import monitor_account_allowed
    if not monitor_account_allowed(platform, nick):
        return None
    if verify:
        # 旧版国内记录只存绑定，不写 status。任何显式的非 ok 状态已在上文拦截。
        if not nick or record.get('accountName') != nick:
            return None
        try:
            worker = importlib.import_module('vf_macmini_worker')
        except ModuleNotFoundError:
            worker = importlib.import_module('vf-macmini-worker')
        if worker._probe_single_account_nickname(platform, slot, persist=False) != nick:
            return None
    return slot


def _requests(job, now=None):
    search, profile, pattern, link, pid_pattern = SITES[job['platform']]
    if job['source'] == 'library':
        targets = job.get('targets') or []
        if len(targets) != 1:
            return []
        pid = str(targets[0].get('postId') or '')
        url = targets[0].get('url')
        if not re.fullmatch(pid_pattern, pid, re.ASCII):
            return []
        if url != link + pid and not (job['platform'] == 'douyin' and url == 'https://www.douyin.com/note/' + pid):
            return []
        return [{'pid': pid, 'url': url}]
    if job['source'] == 'search':
        keyword = str(job.get('keyword') or '').strip()[:80]
        if not keyword:
            return []
        url = search.format(quote(keyword, safe=''))
        if job['platform'] == 'bilibili':
            end = now or datetime.now(SH)
            start = end.replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(days=6)
            url += f'&order=click&pubtime_begin_s={int(start.timestamp())}&pubtime_end_s={int(end.timestamp())}'
        return [{'url': url}]
    pages = {}
    if job['source'] == 'profile':
        for target in job.get('targets') or []:
            aid = str(target.get('authorId') or '')
            if re.fullmatch(pattern, aid, re.ASCII):
                pages[aid] = {'url': profile + aid, 'aid': aid}
    return list(pages.values())


def _run(slot, config):
    binary = shutil.which('ego-browser') or str(Path.home() / '.local/bin/ego-browser')
    cmd = [binary] + ([] if slot == 'default' else ['--ego-server-name=' + slot]) + ['nodejs']
    name = 'vf-cn-monitor-' + uuid.uuid4().hex
    js = 'const cfg=' + json.dumps(dict(config, name=name)) + ';\n' + _SCRIPT

    def invoke(code, timeout):
        proc = subprocess.run(cmd, input=code, text=True, capture_output=True, timeout=timeout)
        return (proc.stdout + '\n' + proc.stderr).splitlines()

    try:
        lines = invoke(js, 145)
        result = next((json.loads(s[5:]) for s in lines if s.startswith('VFMON')), None)
        if result is None:
            result = {'rows': [], 'error': '采集页未返回数据，请检查 Mac mini 浏览器连接'}
    finally:
        # 只清理本轮空间，发生接管时保留用户页。
        closed = invoke('const name=' + json.dumps(name) + ';' + r"""
const space = (await listTaskSpaces()).find(s => s.name === name)
if (!space) console.log("CLOSED")
else if (space.ownership === "agent") {
  const task = await useTaskSpace(name)
  if ((await task.finish({keep:[]})).closedSpace) console.log("CLOSED")
}
""", 25)
    if 'CLOSED' not in closed:
        result.update(blocked=True, error='本轮采集空间未关闭，请在 Mac mini 核对')
    return result


def _bili_post(pid):
    # 官方稿件页的公开统计，无会话、不跟随跳转。接口未给出的数字保持空值。
    from vf_monitor_global import _public, Paused
    try:
        packet = json.loads(_public('https://api.bilibili.com/x/web-interface/view?bvid=' + pid))
        if packet.get('code') in (-101, -352, -412, -509):
            raise Paused('平台限流或要求登录，已暂停')
        item = packet.get('data') or {}
        if packet.get('code') != 0 or item.get('bvid') != pid:
            return {'rows': [], 'error': '未核实原作编号'}
        owner, stat = item['owner'], item['stat']
        published = datetime.fromtimestamp(item['pubdate'], SH).strftime('%Y-%m-%d %H:%M:%S') if item.get('pubdate') else ''
        raw = dict(pid=pid, name=owner['name'], aid=owner['mid'], title=item['title'], published=published,
                   views=stat.get('view'), likes=stat.get('like'), comments=stat.get('reply'),
                   saves=stat.get('favorite'), shares=stat.get('share'), coins=stat.get('coin'))
        row = _row('bilibili', raw, datetime.now(SH))
        if row and row['authorId'] and row['views'] is not None:
            return {'rows': [row]}
    except Paused as exc:
        return {'rows': [], 'blocked': True, 'error': str(exc)}
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, AttributeError, TypeError):
        pass
    return {'rows': [], 'error': '未读到公开稿件数据'}


def _week_rows(platform, raw_rows, now):
    metric = 'views' if platform == 'bilibili' else 'likes'
    cutoff = (now.date() - timedelta(days=6)).isoformat()
    rows = []
    for raw in raw_rows:
        label = str(raw.get('published') or '').strip(' ·')
        if re.search('周前|月前|年前', label):
            continue
        days = re.fullmatch(r'(\d+)\s*天前', label)
        if days and int(days[1]) >= 7:
            continue
        row = _row(platform, raw, now, weekly=True)
        if not row or not row.get('postId'):
            continue
        day = row.get('publishedDay') or row.get('publishedAt', '')[:10]
        if day and day < cutoff:
            continue
        rows.append(row)
    # 平台偶有插入、逆序。按同一站的可见数值重排，日期或数值未知留作观察。
    return sorted(rows, key=lambda r: -1 if r[metric] is None else r[metric], reverse=True)


def collect(job):
    platform = job.get('platform')
    if platform not in SITES or not (pages := _requests(job)):
        return {'rows': [], 'error': '请检查搜索词、作品链接或作者编号'}
    library = job['source'] == 'library'
    if library and platform == 'bilibili':
        return _bili_post(pages[0]['pid'])
    limit = max(1, min(int(job.get('limit') or 10), 20))
    lock = Path(os.getenv('VF_BROWSER_LOCK_FILE') or Path.home() / '.vf-macmini-browser.lock')
    try:
        with lock.open('r+b') as fd:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            slot = _account(platform, verify=True)
            if not slot:
                return {'rows': [], 'blocked': True, 'error': '请在 Mac mini 核对独立小号绑定与验证状态'}
            result = _run(slot, dict(platform=platform, pages=pages, limit=limit))
    except BlockingIOError:
        return {'rows': [], 'error': 'Mac mini 浏览器忙，正在运行其他任务'}
    except subprocess.TimeoutExpired:
        return {'rows': [], 'error': '采集页面超时，请检查 Mac mini 网络'}
    except (OSError, ValueError, AttributeError):
        return {'rows': [], 'error': '请检查 Mac mini 采集配置或浏览器'}
    now = datetime.now(SH)
    if job['source'] == 'search':
        result['rows'] = _week_rows(platform, result['rows'], now)
    else:
        result['rows'] = [row for raw in result['rows'] if (row := _row(platform, raw, now))]
    if library:
        result['rows'] = [{**r, 'url': pages[0]['url']} for r in result['rows']
                          if r.get('postId') == pages[0]['pid'] and r['authorId'] and r['likes'] is not None]
    if not result['rows'] and not result.get('error'):
        result['error'] = '页面未读到可核实的作品或作者'
    return result


_SCRIPT = r"""
const task=await createTaskSpace(cfg.name), page=task.page('p1')
const result={rows:[]}
// 同 egolite_keyword_search.py，先选站内条件再核实选中态。遇到验证不重试。
async function weeklyFilter(url) {
  const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
  const inspect=label=>page.evaluate(({label,url})=>{
    const expected=new URL(url)
    const visible=el=>el.getClientRects().length && getComputedStyle(el).visibility!=='hidden'
    if (location.origin!==expected.origin || /验证码|安全验证/.test(document.title) ||
        /\/login|\/captcha|\/website-login/.test(location.pathname) ||
        [...document.querySelectorAll('.login-container,.captcha-container,#captcha_container,.captcha_verify_container,iframe[src*="captcha"],iframe[src*="verify"]')].some(visible) ||
        /扫码验证身份|为保护账号安全|请完成安全验证|访问过于频繁|登录后查看|请先登录|拖动完成上方拼图/.test((document.body?.innerText||'').slice(0,1400)))
      return {blocked:true}
    // 小红书可能重写搜索页路径。必须同时匹配原站、原关键词及真实搜索控件。
    const xhs=expected.hostname==='www.xiaohongshu.com'
    if (xhs) {
      if (!expected.searchParams.get('keyword') ||
          new URL(location.href).searchParams.get('keyword')!==expected.searchParams.get('keyword') ||
          ![...document.querySelectorAll('.filter')].some(visible) ||
          ![...document.querySelectorAll('.channel')].some(el=>visible(el)&&el.innerText.trim()==='视频') ||
          [...document.querySelectorAll('#noteContainer')].some(visible)) return null
    } else if (decodeURIComponent(location.pathname)!==decodeURIComponent(expected.pathname)) return null
    const labels=Array.isArray(label)?label:[label]
    const selector=xhs && label==='视频'?'.channel':'div,span,button,li'
    const nodes=[...document.querySelectorAll(selector)].filter(el=>labels.includes(el.innerText?.trim()) && visible(el))
    const el=nodes.reverse().find(el=>!el.children.length)||nodes[0]
    if (!el) return null
    const rect=el.getBoundingClientRect()
    const classes=(el.className||'')+' '+(label==='视频'?'':el.parentElement?.className||'')
    return {x:rect.x+rect.width/2,y:rect.y+rect.height/2,
      selected:/active|selected|checked/i.test(classes)||el.getAttribute('aria-checked')==='true',
      style:el.className+' '+getComputedStyle(el).color}
  },{label,url})
  const ready=async label=>{
    let opt=await inspect(label)
    if (opt) return opt
    const filter=await inspect(['筛选','已筛选'])
    if (!filter || filter.blocked) return filter
    await page.mouse.move(filter.x,filter.y,{label:'展开作品筛选'})
    await sleep(650)
    opt=await inspect(label)
    if (!opt && cfg.platform==='xiaohongshu') {
      await page.mouse.click(filter.x,filter.y,{label:'展开作品筛选'})
      await sleep(700)
      opt=await inspect(label)
    }
    return opt
  }
  if (cfg.platform==='xiaohongshu') {
    // type=51 可能仍落在「全部」，不能把混排笔记当作视频。
    const tab=await inspect('视频')
    if (tab?.blocked) return tab
    if (!tab) return {filterError:true}
    if (!tab.selected) {
      await page.mouse.click(tab.x,tab.y,{label:'作品筛选 视频'})
      await sleep(1600)
      const active=await inspect('视频')
      if (active?.blocked) return active
      if (!active?.selected) return {filterError:true}
    }
  }
  const opts=[['最多点赞','综合排序'],['一周内','一天内']]
  for (const [label] of opts) {
    const opt=await ready(label)
    if (opt?.blocked) return opt
    if (!opt) return {filterError:true}
    if (!opt.selected) {
      await page.mouse.click(opt.x,opt.y,{label:'作品筛选 '+label})
      await sleep(label==='一周内'?2800:1400)
    }
  }
  for (const [label,other] of opts) {
    const opt=await ready(label)
    if (opt?.blocked) return opt
    if (!opt) return {filterError:true}
    if (!opt.selected) {
      const alt=await inspect(other)
      if (alt?.blocked) return alt
      if (cfg.platform!=='douyin' || !alt || opt.style===alt.style) return {filterError:true}
    }
  }
  return null
}
async function read(target) {
  const args={...target,platform:cfg.platform,limit:cfg.limit}
  await page.goto(target.url)
  await page.waitForFunction(({platform, aid, pid})=>{
    if (/验证码|安全验证/.test(document.title)||document.querySelector('.login-container,.captcha-container,#captcha_container')) return true
    if (platform==='xiaohongshu') return !!document.querySelector(pid?'#noteContainer .like-wrapper .count':'section.note-item .title')
    if (platform==='bilibili') return !!document.querySelector(aid?'.items .bili-video-card__wrap a[href*="/video/BV"]':'.bili-video-card__wrap a[href*="/video/BV"]')
    if (pid) return !!document.querySelector('[data-e2e="user-info"] a[href*="/user/MS4w"]') && !!document.querySelector('[data-e2e="detail-video-publish-time"]')
    return !!document.querySelector(aid?'[data-e2e="user-post-list"] a[href*="/video/"]':'.search-result-card a[href*="/video/"]')
  },args,{timeout:9500}).catch(()=>{})
  if (!target.aid && !target.pid && cfg.platform!=='bilibili') {
    const problem=await weeklyFilter(target.url)
    if (problem) return problem
  }
  return page.evaluate(({platform, url, aid, pid, limit})=>{
    const text=el=>el?.innerText?.trim()||''
    const lines=el=>text(el).split(/\n+/).map(s=>s.trim()).filter(Boolean)
    const expected=new URL(url)
    const visible=sel=>[...document.querySelectorAll(sel)].some(e=>e.getClientRects().length)
    if (location.origin!==expected.origin || /验证码|安全验证/.test(document.title) ||
        /\/login|\/captcha|\/website-login/.test(location.pathname) ||
        visible('.login-container,.captcha-container,#captcha_container,.captcha_verify_container,iframe[src*="captcha"],iframe[src*="verify"]') ||
        /扫码验证身份|为保护账号安全|请完成安全验证|访问过于频繁|登录后查看|请先登录后/.test(text(document.body).slice(0,1400)))
      return {blocked:true}
    if (platform==='xiaohongshu' && !aid && !pid) {
      const video=[...document.querySelectorAll('.channel')].find(el=>el.getClientRects().length&&text(el)==='视频')
      if (!expected.searchParams.get('keyword') ||
          new URL(location.href).searchParams.get('keyword')!==expected.searchParams.get('keyword') ||
          !visible('.filter') || visible('#noteContainer') || !video ||
          !(video.classList.contains('active') || video.getAttribute('aria-checked')==='true')) return {filterError:true}
    } else if (decodeURIComponent(location.pathname).replace(/\/$/,'')!==decodeURIComponent(expected.pathname).replace(/\/$/,'')) return {mismatch:true}
    if (!aid && !pid && platform==='bilibili' &&
        [...expected.searchParams].some(([key,value])=>new URL(location.href).searchParams.get(key)!==value))
      return {filterError:true}
    const rows=[], seen=new Set(), time=new Date().toISOString()
    const add=row=>{
      if (!row.pid || !row.title || seen.has(row.pid) || rows.length>=limit) return
      seen.add(row.pid)
      rows.push({...row,time})
    }
    let name='', fans=''
    if (platform==='xiaohongshu' && pid) {
      const note=document.querySelector('#noteContainer')
      const user=note?.querySelector('.author-wrapper a[href*="/user/profile/"], .author a[href*="/user/profile/"]')
      const id=user?.pathname.match(/^\/user\/profile\/([a-f\d]{24})\/?$/)?.[1]
      const field=sel=>text(note?.querySelector(sel))
      if (id) add({pid,aid:id,name:field('.author-wrapper .name, .author .name')||text(user),
        title:field('#detail-title')||field('#detail-desc'),published:field('.date').split(' ')[0],
        likes:field('.like-wrapper .count'),saves:field('.collect-wrapper .count'),comments:field('.chat-wrapper .count')})
    } else if (platform==='xiaohongshu') {
      if (aid) {
        name=document.title.split(' - 小红书')[0]
        const el=[...document.querySelectorAll('.shows, .interactions span')].find(e=>text(e)==='粉丝')
        fans=lines(el?.parentElement).find(s=>/^\d/.test(s))
      }
      for(const card of document.querySelectorAll('section.note-item')){
        const user=card.querySelector('a[href*="/user/profile/"].author, .author-wrapper a[href*="/user/profile/"], .footer a[href*="/user/profile/"]')
        const id=user?.pathname.match(/^\/user\/profile\/([a-f\d]{24})\/?$/)?.[1]
        if (aid && id && id!==aid) continue
        const post=card.querySelector('a[href*="/explore/"],a[href*="/search_result/"]')
        const parts=lines(user)
        add({pid:post?.pathname.split('/')[2],aid:aid||id,name:name||parts[0],fans,
          title:text(card.querySelector('.title')),likes:text(card.querySelector('.like-wrapper .count, .like-wrapper')),
          pinned:lines(card)[0]==='置顶',published:text(card.querySelector('.time,.date,time'))||parts[1]})
      }
    } else if (platform==='bilibili') {
      if (aid) {
        name=document.title.split('的个人空间')[0]
        const el=[...document.querySelectorAll('.nav-statistics__item')].find(e=>lines(e)[0]==='粉丝数')
        const full=el?.querySelector('[title]')?.title
        fans=/^[\d,]+$/.test(full||'')?full:lines(el)[1]
      }
      for(const card of document.querySelectorAll('.bili-video-card__wrap')){
        const post=card.querySelector('a[href*="/video/BV"]')
        const user=card.querySelector('a[href*="space.bilibili.com/"]')
        const parts=lines(card), creator=lines(user)
        const date=card.querySelector('time,.bili-video-card__info--date,.bili-video-card__stats--date')
        const published=date?.title||text(date)||creator[1]||parts.at(-1)
        // 只收主页最新投稿，避免将代表作、收藏和其他人的投稿归给主页作者。
        if (aid && ((user && user.pathname.split('/')[1]!==aid) || !card.closest('.items') || !/年.*月.*日|分钟前|小时前|昨天|今天|天前|^\d+-\d+/.test(published))) continue
        add({pid:post?.pathname.split('/')[2],aid:aid||user?.pathname.split('/')[1],name:name||creator[0],fans,
          views:lines(post).find(s=>/^[\d,.]+[万亿]?$/.test(s)),published,
          title:text(card.querySelector('h3, .bili-video-card__title')) || post?.querySelector('img')?.alt})
      }
    } else if (pid) {
      const user=document.querySelector('[data-e2e="user-info"]')
      const link=[...(user?.querySelectorAll('a[href*="/user/MS4w"]')||[])].find(e=>text(e))
      const metric=key=>text(document.querySelector('[data-e2e="'+key+'"]'))
      const published=metric('detail-video-publish-time')
      if (link && published) add({pid,aid:link.pathname.split('/')[2],name:text(link),
        title:document.title.replace(/ - 抖音$/,''),published,
        likes:metric('video-player-digg'),saves:metric('video-player-collect'),shares:metric('video-player-share'),
        fans:text(user).match(/粉丝\s*([\d,.]+[万亿]?\+?)/)?.[1]})
    } else if (aid) {
      name=document.title.split('的抖音')[0]
      fans=lines(document.querySelector('[data-e2e="user-info-fans"]')).find(s=>/^\d/.test(s))
      for(const a of document.querySelectorAll('[data-e2e="user-post-list"] a[href*="/video/"]')){
        const parts=lines(a), pinned=parts[0]==='置顶'
        if (pinned) parts.shift()
        add({pid:a.pathname.split('/')[2],aid,name,fans,pinned,likes:parts.shift(),title:parts.join(' ')})
      }
    } else {
      for(const a of document.querySelectorAll('.search-result-card a[href*="/video/"]')){
        const parts=lines(a), at=parts.findLastIndex(s=>s.startsWith('@'))
        const duration=parts.findIndex(s=>/^(?:\d+:)?\d+:\d+$/.test(s))
        if (at<=0 || duration<0) continue
        add({pid:a.pathname.split('/')[2],name:parts[at].slice(1),likes:parts[duration+1],title:parts.slice(duration+2,at).join(' '),published:parts[at+1]})
      }
    }
    if (aid && !rows.length && fans) rows.push({aid,name,fans,time})
    return {rows}
  },args)
}
try {
  for(const target of cfg.pages) {
    const found=await read(target)
    if(found.blocked) {result.blocked=true;break}
    if(found.filterError) {result.error='未确认一周内筛选和排序，已跳过本轮';break}
    if(found.mismatch || !found.rows.length) {result.error='页面未返回该作者或匹配的作品';continue}
    if(cfg.platform==='douyin' && !target.aid && !target.pid) {
      // 搜索卡只有昵称，取少量原帖核实作者；未核实的作品仍独立保留。
      for (const row of found.rows.slice(0,3)) {
        if (!/^\d{15,21}$/.test(row.pid)) continue
        const detail=await read({pid:row.pid,url:'https://www.douyin.com/video/'+row.pid})
        if(detail.blocked) {result.blocked=true;break}
        const post=detail.rows?.[0]
        if (post) Object.assign(row,{...post,likes:post.likes||row.likes})
      }
    }
    result.rows.push(...found.rows)
    if(result.blocked) break
  }
} catch {result.error='采集页加载失败，请检查网络或页面状态'}
if(result.blocked) result.error='需要小号登录、安全验证或已限频，请在 Mac mini 核对'
console.log('VFMON'+JSON.stringify(result))
"""
