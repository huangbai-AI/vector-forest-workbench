"""海外原帖监测。YouTube、TikTok 详情使用公开页；X、IG 和 TikTok 搜索只读指定小号。"""
from __future__ import annotations

import importlib
import json
import os
import re
import subprocess
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote_plus

SOURCES = {
    "x": ("feed", "search", "profile", "library"),
    "instagram": ("feed", "search", "profile", "library"),
    "youtube": ("search", "profile", "library"),
    "tiktok": ("feed", "search", "profile", "library"),
}
POST = {
    "x": r"https://x\.com/(?:\w{1,15}|i/web)/status/(\d{10,22})",
    "instagram": r"https://www\.instagram\.com/(?:p|reel|tv)/([\w-]{5,24})/",
    "youtube": r"https://www\.youtube\.com/watch\?v=([\w-]{11})",
    "tiktok": r"https://www\.tiktok\.com/@[\w.-]{1,36}/(?:video|photo)/(\d{15,24})",
}
PROFILE = {
    "x": r"https://(?:www\.)?x\.com/([A-Za-z0-9_]{1,15})/?",
    "instagram": r"https://(?:www\.)?instagram\.com/([A-Za-z0-9_.]{1,30})/?",
    "tiktok": r"https://(?:www\.)?tiktok\.com/@([A-Za-z0-9_.]{1,36})/?",
    "youtube": r"https://(?:www\.)?youtube\.com/channel/(UC[\w-]{22})/?",
}


class Paused(Exception):
    """仅含固定中文消息，禁止带上原网页、原异常或账号状态。"""


class FilteredAd(Exception):
    """平台明确标记为广告的指定原作，跳过该条，不暂停整个来源。"""


def _url(platform, handle):
    return {"x": "https://x.com/", "instagram": "https://www.instagram.com/",
            "youtube": "https://www.youtube.com/channel/", "tiktok": "https://www.tiktok.com/@"}[platform] + handle


def _iso(ts=None):
    return datetime.fromtimestamp(int(ts), timezone.utc).isoformat() if ts else datetime.now(timezone.utc).isoformat()


def _number(s):
    # 不把未知值当作 0。原始页面精度低于个位时保留取整标记。
    match = re.fullmatch(r"(\d+(?:\.\d+)?)\s*([kmb万亿]|thousand|million|billion)?",
                         str(s).replace(",", "").strip().lower())
    if not match:
        return None, "missing"
    unit = match[2]
    power = {None: 1, "k": 1000, "thousand": 1000, "m": 10**6, "million": 10**6,
             "b": 10**9, "billion": 10**9, "万": 10000, "亿": 10**8}[unit]
    n = float(match[1]) * power
    if not 0 <= n < 2**53:
        return None, "missing"
    return round(n), "rounded" if unit else "exact"


def _public(url):
    proxy = ""
    if not url.startswith("https://api.bilibili.com/"):
        from vf_public_channels_collector import detect_local_proxy
        proxy = detect_local_proxy()
    # -q 禁止本机 curl 配置注入认证，拒绝跳域、重定向与隐式续用会话。
    proc = subprocess.run(["/usr/bin/curl", "-q", "-sS", "--max-time", "18", "--max-filesize", "12582912",
                           *(["--proxy", proxy] if proxy else []), "-w", "\n%{http_code}\n%{redirect_url}", url],
                          capture_output=True, timeout=22, check=True)
    page, status, redirect = proc.stdout.decode("utf-8", "replace").rsplit("\n", 2)
    if status in ("412", "429"):
        raise Paused("平台限流，已暂停")
    if re.search(r"/(?:login|signin|challenge|verify|captcha)(?:[/#?]|$)", redirect, re.I):
        raise Paused("公开页要求登录或验证，已暂停")
    if status in {"401", "403"} or re.search(
            r"(?i)<title>[^<]*(captcha|security check|verify|验证|登录|sign in)|id=[\"']captcha-verify-image", page):
        raise Paused("公开页要求登录或验证，已暂停")
    if status != "200":
        raise ValueError("未取得公开页")
    return page


def _search_url(platform, keyword, min_likes=500):
    if platform == "x":
        threshold = min_likes if type(min_likes) is int and 0 <= min_likes <= 2**53-1 else 500
        since = (datetime.now(timezone.utc) - timedelta(days=7)).date().isoformat()
        query = f"{keyword} filter:videos since:{since} min_faves:{threshold}"
        return "https://x.com/search?q="+quote_plus(query)+"&src=typed_query&f=live"
    base = {"instagram": "https://www.instagram.com/explore/search/keyword/?q=",
            "tiktok": "https://www.tiktok.com/search/video?q="}[platform]
    return base + quote_plus(keyword)


def _tiktok(handle, keyword, limit, post_url=""):
    page = _public(post_url or (_url("tiktok", handle) if handle else "https://www.tiktok.com/foryou"))
    script = re.search(r'<script[^>]+id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>(.*?)</script>', page, re.S)
    if not script:
        return []
    scope = json.loads(script[1])["__DEFAULT_SCOPE__"]
    if handle:
        data = scope["webapp.user-detail"]["userInfo"]
        author = data["user"]
        if author["uniqueId"].lower() != handle.lower():
            return []
        exact = data.get("statsV2", {}).get("followerCount")
        followers, precision = _number(exact if exact is not None else data["stats"].get("followerCount"))
        if exact is None and followers is not None:
            precision = "rounded"
        return [dict(authorId=author["id"], author=author["nickname"], profileUrl=_url("tiktok", handle),
                     followers=followers, precision=precision)]
    rows = []
    items = ([scope["webapp.video-detail"]["itemInfo"]["itemStruct"]] if post_url
             else scope["webapp.foryou.video"]["itemList"])
    for item in items:
        if item.get("privateItem") or item.get("isProhibited") or (item.get("isAd") and not post_url):
            continue
        author = item["author"]
        name = author["uniqueId"]
        if not re.fullmatch(r"[\w.-]{1,36}", name, re.ASCII) or not re.fullmatch(r"\d{10,24}", item["id"]):
            continue
        profile = _url("tiktok", name)
        if post_url and (not post_url.lower().startswith(profile.lower()+"/") or not post_url.endswith("/"+item["id"])):
            continue
        if item.get("isAd"):
            raise FilteredAd()
        stats = item.get("statsV2") or item.get("stats") or {}
        followers, _ = _number((item.get("authorStatsV2") or item.get("authorStats") or {}).get("followerCount"))
        rows.append(dict(postId=item["id"], url=post_url or profile+"/video/"+item["id"], title=item["desc"],
                         authorId=author["id"], author=author["nickname"], profileUrl=profile,
                         followers=followers, precision="rounded" if followers is not None else "missing",
                         publishedAt=_iso(item["createTime"]) if item.get("createTime") else None,
                         topics=[c["title"] for c in item.get("challenges", []) if c.get("title")],
                         likes=stats.get("diggCount"), comments=stats.get("commentCount"), shares=stats.get("shareCount"),
                         saves=stats.get("collectCount"), views=stats.get("playCount")))
    return rows[:limit]


def _walk(tree, key):
    if isinstance(tree, list):
        for row in tree:
            yield from _walk(row, key)
    elif isinstance(tree, dict):
        if key in tree:
            yield tree[key]
        for row in tree.values():
            yield from _walk(row, key)


def _youtube(handle, keyword, limit):
    url = (_url("youtube", handle)+"/videos?hl=en" if handle else
           "https://www.youtube.com/results?search_query="+quote_plus(keyword)+"&hl=en&sp=EgIIAw%3D%3D")
    raw = _public(url)
    data = json.JSONDecoder().raw_decode(raw.split("var ytInitialData = ", 1)[1])[0]
    rows = []
    if handle:
        m = data["metadata"]["channelMetadataRenderer"]
        if m["externalId"] != handle:
            return []
        labels = list(_walk(data["header"], "accessibilityLabel")) + list(_walk(data["header"], "simpleText"))
        count = next((s for s in labels if isinstance(s, str) and " subscribers" in s), "")
        followers, _ = _number(count.split(" subscribers")[0])
        user = dict(authorId=handle, author=m["title"], profileUrl=_url("youtube", handle),
                    followers=followers, precision="rounded" if followers is not None else "missing")
        for card in _walk(data["contents"], "lockupViewModel"):
            vid = card.get("contentId", "")
            if not re.fullmatch(r"[\w-]{11}", vid):
                continue
            meta = card.get("metadata", {}).get("lockupMetadataViewModel", {})
            title = meta.get("title", {}).get("content")
            if not title:
                continue
            views = next((s[:-6] for s in _walk(meta, "accessibilityLabel")
                          if isinstance(s, str) and s.endswith(" views")), "")
            rows.append(dict(**user, postId=vid, title=title, url="https://www.youtube.com/watch?v="+vid, views=views))
        return rows[:limit] or [user]
    for video in _walk(data["contents"], "videoRenderer"):
        vid = video.get("videoId", "")
        owner = (video.get("ownerText", {}).get("runs") or [{}])[0]
        uid = owner.get("navigationEndpoint", {}).get("browseEndpoint", {}).get("browseId", "")
        if not re.fullmatch(r"UC[\w-]{22}", uid) or not re.fullmatch(r"[\w-]{11}", vid):
            continue
        title = "".join(r["text"] for r in video["title"]["runs"])
        views = video.get("viewCountText", {}).get("simpleText", "").removesuffix(" views")
        rows.append(dict(authorId=uid, author=owner.get("text"), profileUrl=_url("youtube", uid),
                         postId=vid, title=title, url="https://www.youtube.com/watch?v="+vid, views=views))
    # 搜索结果没有赞数。只补前两条详情，出现访问限制立即停止。
    rows = rows[:limit]
    for row in rows[:2]:
        try:
            for detail in _youtube_post(row["url"]):
                if detail["postId"] == row["postId"] and detail["authorId"] == row["authorId"]:
                    row.update({k: detail[k] for k in ("likes", "publishedAt", "publishedDay") if k in detail})
        except (ValueError, IndexError, KeyError, TypeError, subprocess.SubprocessError):
            continue
    return rows


def _youtube_post(url):
    raw = _public(url + "&hl=en")
    player = json.JSONDecoder().raw_decode(raw.split("var ytInitialPlayerResponse = ", 1)[1])[0]
    status = player.get("playabilityStatus", {}).get("status")
    if status == "LOGIN_REQUIRED":
        raise Paused("公开页要求登录，已暂停")
    if status != "OK":
        return []
    video = player["videoDetails"]
    if video.get("isPrivate") or video.get("isLive"):
        return []
    uid = video["channelId"]
    row = dict(postId=video["videoId"], title=video["title"], url=url, views=video.get("viewCount"),
               authorId=uid, author=video["author"], profileUrl=_url("youtube", uid))
    published = player.get("microformat", {}).get("playerMicroformatRenderer", {}).get("publishDate", "")
    if re.fullmatch(r"\d{4}-\d\d-\d\d", published):
        row["publishedDay"] = published
    elif re.fullmatch(r"\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)", published):
        row["publishedAt"] = published
    # 点赞按钮的可访问标签，不能读相关推荐里的数字。
    if "var ytInitialData = " in raw:
        try:
            data = json.JSONDecoder().raw_decode(raw.split("var ytInitialData = ", 1)[1])[0]
            for primary in _walk(data.get("contents"), "videoPrimaryInfoRenderer"):
                for label in _walk(primary, "accessibilityText"):
                    match = re.fullmatch(r"(?:like this video along with )?([\d,.]+[KMB]?) (?:other people|likes?)", str(label), re.I)
                    if match:
                        row["likes"] = match[1]
                        return [row]
                for button in _walk(primary, "likeButtonViewModel"):
                    for title in _walk(button, "title"):
                        if _number(title)[0] is not None:
                            row["likes"] = title
                            return [row]
        except (IndexError, ValueError, TypeError, AttributeError):
            pass
    return [row]


def _fill_tiktok(rows):
    # 搜索卡没有账号编号或只给相对时间。只核第一条，且原作编号和作者路径都须一致。
    for row in rows[:1]:
        url = row.get("url", "")
        match = re.fullmatch(POST["tiktok"], url, re.ASCII)
        if not match or match[1] != row.get("postId") or not url.startswith(row.get("profileUrl", "")+"/video/"):
            continue
        try:
            for detail in _tiktok("", "", 1, url):
                if detail["postId"] == row["postId"] and detail["profileUrl"] == row["profileUrl"]:
                    row.update({k: v for k, v in detail.items() if v is not None and v != ""})
                    row["observedAt"] = _iso()
        except FilteredAd:
            rows.remove(row)
        except (ValueError, KeyError, IndexError, TypeError, subprocess.SubprocessError):
            continue


def _library(platform, targets):
    if not targets or len(targets) != 1:
        return []
    url = targets[0].get("url", "")
    match = re.fullmatch(POST[platform], url, re.ASCII)
    if not match or match[1] != targets[0].get("postId"):
        return []
    if platform == "youtube":
        raw = _youtube_post(url)
    elif platform == "tiktok":
        raw = _tiktok("", "", 1, url)
    else:
        raw = _browser(platform, "library", "", "", 1, url)
    metric = "views" if platform in ("youtube", "tiktok") else "likes"
    return [r for r in _prepare(raw, platform, "")
            if r.get("postId") == match[1] and r[metric] is not None][:1]


def _prepare(raw, platform, expected):
    rows = []
    observed_at = _iso()
    for row in raw:
        uid = str(row.get("authorId") or "")
        if uid and not re.fullmatch(r"UC[\w-]{22}" if platform == "youtube" else r"[1-9]\d{0,21}", uid, re.ASCII):
            continue
        if expected and uid != expected:
            continue
        if not re.fullmatch(PROFILE[platform], row.get("profileUrl", "")):
            continue
        row["authorId"] = uid
        row.setdefault("observedAt", observed_at)
        for field in ("followers", "likes", "views", "comments", "saves", "shares", "impressions", "reposts"):
            value, prec = _number(row.get(field))
            if value is not None and platform == "tiktok" and row.get("postId"):
                prec = "rounded"
            key = "precision" if field == "followers" else field+"Precision"
            if value is not None and row.get(key) == "rounded":
                prec = "rounded"
            row[field], row[key] = value, prec
        if row.get("postId"):
            title = " ".join((row.get("title") or "").split())[:500]
            row["title"] = title
            row.setdefault("topics", re.findall(r"#([\w]{2,60})", title)[:12])
        rows.append(row)
    return rows


def collect(job):
    platform, source = job.get("platform"), job.get("source")
    if source not in SOURCES.get(platform, ()):
        return {"rows": [], "error": "不支持的海外监测来源"}
    rows = []
    try:
        if source == "library":
            rows = _library(platform, job.get("targets"))
            return {"rows": rows} if rows else {"rows": [], "error": "未核实原作编号或公开统计"}
        limit = max(1, min(12, int(job.get("limit", 4))))
        keyword = str(job.get("keyword") or "").strip()[:100]
        if source == "search" and not keyword:
            return {"rows": [], "error": "缺少搜索词"}
        targets = job.get("targets") if source == "profile" else [{}]
        if not targets:
            return {"rows": [], "error": "缺少作者主页"}
        for target in targets:
            handle, expected = "", ""
            if source == "profile":
                match = re.fullmatch(PROFILE[platform], target.get("profileUrl") or "")
                if not match:
                    return {"rows": rows, "error": "主页链接无效"}
                handle, expected = match[1], str(target.get("authorId") or "")
                if handle.lower() in {".", "..", "home", "explore", "reels", "search", "accounts", "login", "settings", "i"}:
                    return {"rows": rows, "error": "主页地址不属于作者"}
            if source == "search" and platform in ("x", "instagram", "tiktok"):
                raw = _browser(platform, source, handle, keyword, limit, min_likes=job.get("minLikes", 500))
            elif platform in ("x", "instagram"):
                raw = _browser(platform, source, handle, keyword, limit)
            else:
                raw = (_youtube if platform == "youtube" else _tiktok)(handle, keyword, limit)
            if not raw:
                return {"rows": rows, "error": "未读到公开作品或作者信息"}
            if platform == "tiktok" and source == "search":
                _fill_tiktok(raw)
            batch = _prepare(raw, platform, expected)
            if platform == "x" and source == "search":
                threshold = job.get("minLikes", 500)
                if type(threshold) is not int or not 0 <= threshold <= 2**53-1:
                    threshold = 500
                batch = [r for r in batch if r["likes"] is not None and r["likes"] >= threshold]
                if not batch:
                    return {"rows": [], "error": "暂无达到最低点赞数的搜索结果"}
            if not batch:
                return {"rows": rows, "error": "未核对到原作者编号，请检查主页"}
            rows.extend(batch)
        return {"rows": rows}
    except FilteredAd:
        return {"rows": [], "error": "平台标记为广告，已跳过"}
    except Paused as exc:
        return {"rows": rows, "error": str(exc), "blocked": True}
    except BlockingIOError:
        return {"rows": rows, "error": "采集机忙，请稍后重试"}
    except (TimeoutError, subprocess.TimeoutExpired):
        return {"rows": rows, "error": "平台访问超时，请稍后重试"}
    except (OSError, subprocess.SubprocessError):
        return {"rows": rows, "error": "采集设备未能访问平台"}
    except Exception:
        return {"rows": rows, "error": "页面数据不完整或采集组件不可用"}

_BROWSER = r"""
const cfg = __CFG__
const task = await createTaskSpace(cfg.space)
let result = {rows: []}
try {
  const p = task.page("p1")
  const visit = async (url, mode, handle = "", postId = cfg.postId) => {
    await p.goto(url, {timeout: 16000})
    try {
      // X 路由先变化，旧首页的帖子仍可能留在页面。等待当前搜索的可读视频卡片。
      await p.waitForFunction(({platform, mode, url}) => {
        const x = platform === "x"
        const who = platform === "tiktok" ? "[data-e2e=nav-profile],[data-e2e=profile-icon]" : x ? "[data-testid=AppTabBar_Profile_Link]" : "a[href='/explore/'],a[href='/reels/']"
        if(x && mode==="search"){
          if(document.querySelector('input[type=password],iframe[src*="captcha"]')) return true
          const actual=new URL(location.href), requested=new URL(url)
          return actual.pathname==="/search" && actual.searchParams.get("f")==="live" &&
            actual.searchParams.get("q")===requested.searchParams.get("q") && !!document.querySelector(who) &&
            [...document.querySelectorAll("main article[data-testid=tweet]")].some(el=>
              el.querySelector('video,[data-testid="videoPlayer"],[data-testid="videoComponent"]') &&
              el.querySelector("time") && el.querySelector("[data-testid=like],[data-testid=unlike]"))
        }
        const ready = mode === "home" ? who : x ? "article[data-testid=tweet]"
          : platform === "tiktok" ? 'a[href*="/video/"]'
          : mode === "search" ? 'main a[href*="/reel/"],main a[href*="/p/"]'
          : mode === "profile" ? 'main a[href*="/p/"],main a[href*="/reel/"]'
          : mode === "library" ? "main article,main video" : "main video"
        return document.querySelector(who) && document.querySelector(ready) ||
            document.querySelector('input[type=password],iframe[src*="captcha"]')
      }, {platform:cfg.platform, mode, url}, {timeout:8500})
      if(cfg.platform==="x" && mode==="search") await new Promise(resolve=>setTimeout(resolve,1200))
    } catch {}
    const page = await p.evaluate(({plat, mode, handle, postId, expectedUrl}) => {
      __GATE__
      __NICK__
      if (location.protocol !== "https:" || ![plat+".com","www."+plat+".com"].includes(location.hostname)
          || /\/(?:login|challenge|checkpoint|account\/access|i\/flow)\b/.test(location.pathname)
          || detectPageGateInDom() || /rate limit exceeded|too many requests|请求过于频繁/i.test(document.body.innerText.slice(0,500)))
        return {gate:true}
      const nick = extractAccountNicknameInDom(plat, "")
      if (mode === "home" || !nick) return {nick}
      if(mode==="search"){
        const requested=new URL(expectedUrl)
        const arrived=new URL(location.href)
        if((plat==="x" && arrived.searchParams.get("f")!=="live") ||
           requested.pathname.replace(/\/$/,"")!==arrived.pathname.replace(/\/$/,"") ||
           requested.searchParams.get("q")!==arrived.searchParams.get("q"))return {nick,rows:[]}
      }
      if (plat === "tiktok") {
        if (location.pathname.replace(/\/$/,"") !== "/search/video") return {nick,rows:[]}
        const rows=[], seen=new Set()
        for(const a of document.querySelectorAll('a[href*="/video/"]')){
          const m=a.pathname.match(/^\/@([\w.-]{1,36})\/video\/(\d{15,24})\/?$/)
          if(!m || a.origin!==location.origin || seen.has(m[2])) continue
          let card=a
          for(let i=0;i<8 && card.parentElement;i++){
            const next=card.parentElement
            if([...next.querySelectorAll('a[href*="/video/"]')].some(other=>other.pathname!==a.pathname)) break
            card=next
            if(card.matches('[data-e2e="search_top-item"],[data-e2e="search-card-item"],[data-e2e="search_top-item-container"],[data-e2e="search-item"]')) break
          }
          if(/^(sponsored|推广|广告)$/im.test(card.innerText)) continue
          const pick=sel=>card.querySelector(sel)?.innerText?.trim()
          const title=pick('[data-e2e="search-card-desc"],[data-e2e="video-desc"],[data-e2e="search-card-video-caption"]') || card.querySelector('img')?.alt || ''
          const lines=card.innerText.split("\n").map(x=>x.trim()).filter(Boolean)
          const label=pick('[data-e2e="search-card-like-count"],[data-e2e="video-like-count"],[data-e2e="like-count"],strong[class*="LikeCount"]')
          const date=pick('[data-e2e="search-card-time"],[data-e2e="video-info-date"]') || lines.find(x=>/^\d{4}-\d{1,2}-\d{1,2}$/.test(x))
          const d=date?.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
          const publishedDay=d ? [d[1],d[2].padStart(2,"0"),d[3].padStart(2,"0")].join("-") : ""
          const profileUrl="https://www.tiktok.com/@"+m[1]
          seen.add(m[2])
          rows.push({postId:m[2],author:m[1],profileUrl,url:profileUrl+"/video/"+m[2],title,likes:label,publishedDay,format:"video",observedAt:new Date().toISOString()})
        }
        return {nick,rows}
      }
      const main = document.querySelector("main")
      if (!main) return {nick, rows:[]}
      const rows = []
      const key = handle.toLowerCase()
      if (mode === "profile" && location.pathname.replaceAll("/","").toLowerCase() !== key)
        return {nick, rows}
      if (plat === "x") {
        if (mode === "library" && location.pathname.match(/\/status\/(\d{10,22})\/?$/)?.[1] !== postId)
          return {nick,rows}
        let profile = null
        if (mode === "profile") {
          for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
            let info
            try { info = JSON.parse(script.textContent).mainEntity } catch { continue }
            if (info?.additionalName?.toLowerCase() !== key || !/^\d+$/.test(info.identifier)) continue
            const stat = info.interactionStatistic?.find(v=>v.name==="Follows" && /FollowAction$/.test(v.interactionType))
            profile = {authorId:info.identifier, author:info.name || handle, profileUrl:"https://x.com/"+handle,
                       followers:stat?.userInteractionCount}
          }
          if (!profile) return {nick,rows}
        }
        for (const el of main.querySelectorAll('article[data-testid=tweet]')) {
          const anchor=el.querySelector("time")?.closest("a")
          const match=anchor?.pathname.match(/^\/([\w]{1,15})\/status\/(\d{10,22})$/)
          if (!match || (key && match[1].toLowerCase()!==key)) continue
          // placementTracking 也出现在普通视频中。只过滤明确标明广告或赞助的帖子。
          if (el.querySelector('[data-testid="promotedIndicator"],[data-testid="promotedTweet"]') ||
              [...el.querySelectorAll('span,[aria-label]')].some(n=>
                !n.closest('[data-testid="tweetText"]') &&
                /^(ad|promoted|sponsored|广告|推广|赞助|廣告|推廣)$/i.test((n.getAttribute("aria-label")||n.innerText||"").trim()))) continue
          if (mode === "library" && match[2] !== postId) continue
          if (mode === "search") {
            const age=Date.now()-Date.parse(anchor.querySelector("time")?.dateTime)
            if (!(age>=0 && age<=7*86400000) ||
                !el.querySelector('video,[data-testid="videoPlayer"],[data-testid="videoComponent"]')) continue
          }
          const label=el.querySelector("[data-testid=socialContext]")?.innerText || ""
          if (/reposted|转帖|转发/i.test(label)) continue
          const value = sel => {
            const node=el.querySelector(sel)
            return node?.getAttribute("aria-label")?.match(/^([\d,.]+[kmb万亿]?)/i)?.[1] || node?.innerText
          }
          rows.push({postId:match[2],url:"https://x.com"+anchor.pathname,
            title:el.querySelector("[data-testid=tweetText]")?.innerText,
            author:el.querySelector("[data-testid=User-Name]")?.innerText.split("\n")[0] || match[1],
            profileUrl:"https://x.com/"+match[1], ...profile,
            pinned:/pinned|置顶/i.test(label), publishedAt:anchor.querySelector("time")?.dateTime,
            likes:value("[data-testid=like],[data-testid=unlike]"), comments:value("[data-testid=reply]"),
            impressions:value('a[href$="/analytics"]'), reposts:value("[data-testid=retweet],[data-testid=unretweet]")})
        }
        if (!rows.length && profile) rows.push(profile)
      } else if (mode === "search") {
        if(!location.pathname.startsWith("/explore/search/keyword"))return {nick,rows}
        const codes=new Set()
        for (const a of main.querySelectorAll('a[href*="/reel/"],a[href*="/p/"]')){
          const m=a.pathname.match(/^\/(?:[\w.]+\/)?(reel|p)\/([\w-]{5,24})\/?$/)
          if(!m||a.origin!==location.origin||codes.has(m[2]))continue
          if(m[1]==="p"&&!a.querySelector('video,[aria-label*="Reel"],[aria-label*="短视频"]'))continue
          codes.add(m[2])
          rows.push({url:"https://www.instagram.com/"+m[1]+"/"+m[2]+"/",postId:m[2]})
        }
      } else if (mode === "profile") {
        const ids = new Set()
        // 只读用户名匹配的作者对象，不能使用浏览者、相关账号或首个出现的数字。
        function find(o) {
          if (!o || typeof o !== "object") return
          const route=o.initialRouteInfo?.route
          if (route?.params?.username?.toLowerCase()===key) {
            for (const view of [route.rootView, route.hostableView]) {
              const id=view?.props?.page_logging?.params?.profile_id
              if (typeof id==="string" && /^\d+$/.test(id)) ids.add(id)
            }
          }
          if (typeof o.username==="string" && o.username.toLowerCase()===key) {
            const uid=o.profile_id||o.pk||o.id
            if (typeof uid==="string" && /^\d+$/.test(uid)) ids.add(uid)
          }
          Object.values(o).forEach(find)
        }
        for (const script of document.querySelectorAll('script[type="application/json"]')) {
          if (!script.textContent.toLowerCase().includes(key)) continue
          try { find(JSON.parse(script.textContent)) } catch {}
        }
        if (ids.size!==1) return {nick,rows}
        const followers=main.innerText.slice(0,500).match(/([\d,.]+\s*[kmb万亿]?)\s*(?:位?粉丝|followers)/i)?.[1]
        const profile={authorId:[...ids][0],author:handle,profileUrl:"https://www.instagram.com/"+handle+"/",followers}
        for (const a of main.querySelectorAll('a[href*="/p/"],a[href*="/reel/"]')) {
          const m=a.pathname.match(/^\/([\w.]+)\/(?:p|reel)\/([\w-]{5,24})\/?$/)
          if (!m || m[1].toLowerCase()!==key) continue
          rows.push({...profile,postId:m[2],url:"https://www.instagram.com"+a.pathname,
            title:a.querySelector("img")?.alt || "", pinned:!!a.querySelector('[aria-label*="置顶"],[aria-label*="Pinned"]')})
        }
        if (!rows.length) rows.push(profile)
      } else {
        const code=location.pathname.match(/^\/(?:[\w.]+\/)?(?:reels?|p|tv)\/([\w-]{5,24})\/?$/)?.[1]
        if (mode === "library") {
          if (code !== postId) return {nick,rows}
          // 只使用与当前短码一致的原帖对象。详情页还可能包含推荐作品和评论作者。
          function media(o) {
            if (!o || typeof o !== "object") return
            if ((o.code === code || o.shortcode === code) && (o.user || o.owner)
                && (o.like_count != null || o.edge_media_preview_like?.count != null)) return o
            for (const item of Object.values(o)) {
              const found=media(item)
              if (found) return found
            }
          }
          for (const script of document.querySelectorAll('script[type="application/json"]')) {
            if (!script.textContent.includes(code)) continue
            let item
            try { item=media(JSON.parse(script.textContent)) } catch { continue }
            if (!item || item.like_and_view_counts_disabled || item.is_ad) continue
            const user=item.user || item.owner
            if (!/^[\w.]{1,30}$/.test(user.username || "") || user.is_private) continue
            const uid=user.pk || user.id
            const published=item.taken_at || item.taken_at_timestamp
            rows.push({postId:code,url:"https://www.instagram.com"+location.pathname,
              title:item.caption?.text || item.edge_media_to_caption?.edges?.[0]?.node?.text || "",
              author:user.username,authorId:typeof uid==="string" ? uid : "",
              profileUrl:"https://www.instagram.com/"+user.username+"/",
              likes:item.like_count ?? item.edge_media_preview_like?.count,comments:item.comment_count,
              publishedAt:published && new Date(Number(published)*1000).toISOString()})
            return {nick,rows}
          }
          return {nick,rows}
        }
        let card=[...main.querySelectorAll("video")].find(v=>{
          const b=v.getBoundingClientRect()
          return b.top<=innerHeight/2 && b.bottom>=innerHeight/2
        })
        while (card && card!==main && !(card.querySelector('a[href$="/reels/"]') &&
               card.querySelector('svg[aria-label="赞"],svg[aria-label="Like"],svg[aria-label="评论"],svg[aria-label="Comment"]')))
          card=card.parentElement
        if (!card || !code || card.querySelectorAll("video").length!==1) return {nick,rows}
        const name=card.querySelector('a[href$="/reels/"]')?.pathname.match(/^\/([\w.]+)\/reels\/$/)?.[1]
        if (!name) return {nick,rows}
        const lines=card.innerText.split("\n").map(s=>s.trim()).filter(Boolean)
        const metric = labels => {
          let node=[...card.querySelectorAll("svg[aria-label]")].find(n=>labels.includes(n.getAttribute("aria-label")))
          while (node && node!==card) {
            if (/^[\d,.]+[kmb万亿]?$/i.test(node.innerText?.trim())) return node.innerText.trim()
            node=node.parentElement
          }
        }
        rows.push({author:name,profileUrl:"https://www.instagram.com/"+name+"/",postId:code,
          url:"https://www.instagram.com/reel/"+code+"/",
          title:lines.filter(s=>s!==name && !/^(?:关注|已关注|follow|following|[\d,.]+[kmb万亿]?)$/i.test(s)).sort((a,b)=>b.length-a.length)[0],
          likes:metric(["赞","Like","取消赞","Unlike"]),comments:metric(["评论","Comment"])})
      }
      return {nick, rows}
    },{plat:cfg.platform,mode,handle,postId,expectedUrl:url})
    if(page.gate || page.nick!==cfg.nick) throw new Error("gate")
    return page.rows || []
  }
  if (cfg.source!=="feed") await visit(cfg.home, "home")
  const rows=await visit(cfg.url, cfg.source, cfg.handle)
  if (cfg.source==="profile" || cfg.source==="library") result.rows=rows.slice(0,cfg.limit)
  else if (cfg.source==="search" && cfg.platform==="instagram"){
    for (const item of rows.slice(0,Math.min(2,cfg.limit))) {
      const details=await visit(item.url,"library","",item.postId)
      result.rows.push(...details.map(r=>({...r,format:"Reels",observedAt:new Date().toISOString()})))
    }
  } else if(cfg.platform==="tiktok") result.rows=rows.slice(0,cfg.limit)
  else if (rows.length) {
    // 一次只复查一位作者。不把可改名的 handle 当作平台编号。
    const first=rows[0], handle=first.profileUrl.split("/")[3]
    const [profile]=await visit(first.profileUrl,"profile",handle)
    for(const row of rows.slice(0,cfg.limit)) {
      if(profile?.authorId && first.profileUrl===row.profileUrl) row.authorId=profile.authorId
      result.rows.push(row)
    }
  }
} catch(e) {
  result={rows:[], gate:e.message==="gate", failed:true}
} finally {
  result.closed=(await task.finish({keep:[]})).closedSpace
  console.log("MONITOR:"+JSON.stringify(result))
}
"""


def monitor_account_allowed(platform, nickname):
    value = os.environ.get("VF_MONITOR_" + platform.upper() + "_ACCOUNT", "").strip()
    return bool(value and nickname and value == nickname.strip())


def _browser(platform, source, handle, keyword, limit, post_url="", min_likes=500):
    # Mac mini 上原有部署脚本名用下划线，源码仓库中用短横线。
    try:
        worker = importlib.import_module("vf_macmini_worker")
    except ModuleNotFoundError:
        worker = importlib.import_module("vf-macmini-worker")
    state_file = Path(os.environ.get("VF_PLATFORM_STATE_FILE", str(Path.home()/".vf-platform-accounts-state.json")))
    if not (Path.home()/".vf-macmini-worker.json").is_file() or not state_file.is_file():
        raise Paused("请核对 Mac mini 采集账号绑定")
    with worker.browser_operation_lock(blocking=False) as acquired:
        if not acquired:
            raise BlockingIOError("采集机忙")
        account = json.loads(state_file.read_text()).get(platform) or {}
        slot = account.get("slot")
        nick = (account.get("accountNamesBySlot") or {}).get(slot)
        if (slot not in ("default", "xhs-backup") or account.get("status") != "ok" or not nick
                or account.get("accountNameSlot") != slot or account.get("accountName") != nick):
            raise Paused("请先核对采集小号的登录状态")
        # 采集机上的通用登记可能包含个人账号，监测需另行指定已核实的小号。
        if not monitor_account_allowed(platform, nick):
            raise Paused("请在 Mac mini 指定独立小号")
        cmd = [worker.resolve_ego_browser_bin()]
        if slot == "xhs-backup":
            cmd.append("--ego-server-name=xhs-backup")
        cmd.append("nodejs")
        home = {"x": "https://x.com/home", "instagram": "https://www.instagram.com/",
                "tiktok": "https://www.tiktok.com/"}[platform]
        url = home
        post_id = ""
        if source == "library":
            url = post_url
            post_id = re.fullmatch(POST[platform], url, re.ASCII)[1]
        elif source == "profile":
            url = _url(platform, handle) + ("/" if platform == "instagram" else "")
        elif source == "search":
            url = _search_url(platform, keyword, min_likes)
        cfg = dict(platform=platform, source=source, handle=handle, url=url, home=home, nick=nick, limit=limit, postId=post_id,
                   space="vf-hot-"+uuid.uuid4().hex[:12])
        js = (_BROWSER.replace("__GATE__", worker._JS_DETECT_PAGE_GATE_FN)
              .replace("__NICK__", worker._JS_EXTRACT_ACCOUNT_NICK_FN).replace("__CFG__", json.dumps(cfg)))
        closed = False
        try:
            proc = subprocess.run(cmd, input=js, text=True, capture_output=True, timeout=80)
            line = next(s for s in (proc.stdout+"\n"+proc.stderr).splitlines() if s.startswith("MONITOR:"))
            result = json.loads(line[8:])
            closed = result["closed"] is True
            if result.get("gate"):
                raise Paused("采集小号未匹配或平台要求登录、验证，请核对后恢复")
            if not closed:
                raise Paused("请在采集机核对临时空间关闭情况")
            if result.get("failed"):
                raise RuntimeError("页面读取失败")
            return result["rows"]
        finally:
            if not closed:
                worker._cleanup_agent_only_nick_probe_spaces(cmd, "", cfg["space"])
