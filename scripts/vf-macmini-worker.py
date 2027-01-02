#!/usr/bin/env python3
"""
向量森林 · Mac mini 低频心跳、远程控制与串行任务队列守护脚本
- 默认每 1 小时（带 ±10 分钟随机浮动）向中台发送一次心跳并同步最新抓取规则；
- 休眠期间通过轻量长轮询秒级响应远程打开窗口、内存级隔空扫码截图、扫码核验、空闲浏览器释压及手动入队唤醒；
- 严格单机串行执行队列任务，并通过跨进程文件锁保证抓取、人工扫码与浏览器内存释压严格互斥。
"""

from __future__ import annotations

import argparse
import base64
import contextlib
import fcntl
import hashlib
import json
import os
import random
import re
import shlex
import shutil
import signal
import socket
import sqlite3
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections import OrderedDict
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

SH_TZ = ZoneInfo("Asia/Shanghai")
C_LOCALE_ENV = {**os.environ, "LC_ALL": "C", "LANG": "C"}
NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

PLATFORM_LOGIN_URLS = {
    "xiaohongshu": "https://www.xiaohongshu.com/explore",
    "douyin": "https://www.douyin.com/",
    "bilibili": "https://www.bilibili.com/",
    "x": "https://x.com/home",
    "tiktok": "https://www.tiktok.com/",
    "instagram": "https://www.instagram.com/",
    "youtube": "https://www.youtube.com/",
}

PLATFORM_EXPECTED_HOSTS = {
    "xiaohongshu": ("xiaohongshu.com",),
    "douyin": ("douyin.com",),
    "bilibili": ("bilibili.com",),
    "x": ("x.com", "twitter.com"),
    "tiktok": ("tiktok.com",),
    "instagram": ("instagram.com",),
    "youtube": ("youtube.com", "accounts.google.com"),
}

MAX_QR_DATA_URL_CHARS = 740_000
SOFT_QR_DATA_URL_CHARS = 660_000

MAX_REDACT_DEPTH = 12

_SENSITIVE_KEY_BODY_PATTERN = (
    r"(?:set-cookie|cookie|cookies|authorization|x-vf-automation-key|api[-_]?key|access[-_]?token|"
    r"refresh[-_]?token|id[-_]?token|csrf[-_]?token|xsec[-_]?token|web[-_]?session|a1|"
    r"sessionid(?:_ss)?|sid_tt|uid_tt|odin_tt|sessdata|bili_jct|dedeuserid|mstoken|"
    r"auth_token|ct0|ds_user_id|csrftoken|workbench_account|password|passwd|secret|token|qrImageDataUrl)"
)

_SENSITIVE_KEY_EXACT_RE = re.compile(rf"^{_SENSITIVE_KEY_BODY_PATTERN}$", re.IGNORECASE)

_SENSITIVE_LOG_RE = re.compile(
    rf"(?i)((?:(?<=[\"''])|(?<![A-Za-z0-9_-]))(?:\\?[\"''])?{_SENSITIVE_KEY_BODY_PATTERN}(?:\\?[\"''])?\s*[:=]\s*)"
    r"(?:(?:\\+\"(?:[^\"\\]|\\.)*(?:\\+\"|$))|\"[^\"]*(?:\"|$)|'[^']*(?:'|$)|[^\s,;&\"')}\]]+)"
)


def _redact_embedded_json_spans(text: str, depth: int = 0) -> str:
    if not text or ("{" not in text and "[" not in text):
        return text
    if depth > MAX_REDACT_DEPTH:
        return "[已省略深层嵌套内容]"
    decoder = json.JSONDecoder()
    parts: list[str] = []
    pos = 0
    n = len(text)
    while pos < n:
        next_brace = text.find("{", pos)
        next_bracket = text.find("[", pos)
        candidates = [i for i in (next_brace, next_bracket) if i != -1]
        if not candidates:
            parts.append(text[pos:])
            break
        start = min(candidates)
        if start > pos:
            parts.append(text[pos:start])
        try:
            parsed, end = decoder.raw_decode(text, start)
        except Exception:
            parts.append(text[start])
            pos = start + 1
            continue
        if isinstance(parsed, (dict, list)):
            parts.append(json.dumps(_redact_structured_obj(parsed, depth), ensure_ascii=False))
            pos = end
        else:
            parts.append(text[start:end])
            pos = end
    return "".join(parts)


def _redact_structured_obj(val: object, depth: int = 0) -> object:
    if val is None:
        return None
    if depth > MAX_REDACT_DEPTH:
        if isinstance(val, (dict, list)):
            return "[已省略深层嵌套内容]"
        if isinstance(val, str) and ("{" in val or "[" in val or ":" in val or "=" in val):
            return "[已省略深层嵌套内容]"
        return val
    if isinstance(val, str):
        redacted_str = _redact_embedded_json_spans(val, depth + 1) if ("{" in val or "[" in val) else val
        return _SENSITIVE_LOG_RE.sub(r"\1[已脱敏凭据]", redacted_str)
    if isinstance(val, list):
        return [_redact_structured_obj(item, depth + 1) for item in val]
    if isinstance(val, dict):
        cand_name = str(val.get("name") or val.get("key") or "").strip()
        is_nv_cookie = bool(cand_name and _SENSITIVE_KEY_EXACT_RE.match(cand_name) and ("value" in val or "val" in val))
        out: dict = {}
        for k, v in val.items():
            ks = str(k).strip()
            if _SENSITIVE_KEY_EXACT_RE.match(ks) or (is_nv_cookie and ks in ("value", "val")):
                out[k] = "[已脱敏凭据]"
            else:
                out[k] = _redact_structured_obj(v, depth + 1)
        return out
    return val


def sanitize_log_text(raw: object, limit: int = 260) -> str:
    if isinstance(raw, (dict, list)):
        text = json.dumps(_redact_structured_obj(raw, 0), ensure_ascii=False)
    else:
        text = _redact_embedded_json_spans(str(raw or ""), 0)

    text = re.sub(r"data:image/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+", "[已省略图像数据]", text)
    text = re.sub(r"(?i)\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*", "[已脱敏凭据]", text)
    text = _SENSITIVE_LOG_RE.sub(r"\1[已脱敏凭据]", text)
    text = re.sub(r"\b[A-Za-z0-9_-]{42,}\b", "[已脱敏凭据]", text)
    return " ".join(text.split())[:limit]


def log(msg: str) -> None:
    now = datetime.now(SH_TZ).strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{now}] {sanitize_log_text(msg, 420)}", flush=True)


def cleanup_stale_qr_temp_files() -> None:
    """启动时清理历史遗留的超时二维码临时目录/文件，防止异常崩溃残留。"""
    tmp_root = Path(tempfile.gettempdir())
    cutoff = time.time() - 300
    for pattern in ("vf_qr_*", "vf-qr-tmp-*"):
        for item in tmp_root.glob(pattern):
            try:
                if item.stat().st_mtime < cutoff:
                    if item.is_dir():
                        shutil.rmtree(item, ignore_errors=True)
                    else:
                        item.unlink(missing_ok=True)
            except Exception:
                pass


@contextlib.contextmanager
def browser_operation_lock(blocking: bool = True):
    """跨进程浏览器互斥锁：保护抓取任务与浏览器释压不会并发冲突。"""
    lock_path = Path(os.environ.get("VF_BROWSER_LOCK_FILE", str(Path.home() / ".vf-macmini-browser.lock")))
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
    acquired = False
    try:
        flags = fcntl.LOCK_EX if blocking else (fcntl.LOCK_EX | fcntl.LOCK_NB)
        fcntl.flock(fd, flags)
        acquired = True
        yield True
    except BlockingIOError:
        yield False
    finally:
        if acquired:
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            except Exception:
                pass
        os.close(fd)


def _locked_update_json_file(target_path: Path, updater) -> None:
    """带独占文件锁与唯一临时文件原子替换的 JSON 状态更新，防止与抓取子进程并发写互相覆盖。"""
    target_path.parent.mkdir(parents=True, exist_ok=True)
    lock_file = target_path.with_suffix(target_path.suffix + ".lock")
    fd = os.open(str(lock_file), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        current: dict = {}
        if target_path.is_file():
            try:
                parsed = json.loads(target_path.read_text(encoding="utf-8"))
                if isinstance(parsed, dict):
                    current = parsed
            except Exception:
                current = {}
        updated = updater(current)
        if not isinstance(updated, dict):
            return
        unique_tmp = target_path.parent / f".{target_path.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
        try:
            unique_tmp.write_text(json.dumps(updated, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(str(unique_tmp), str(target_path))
        finally:
            unique_tmp.unlink(missing_ok=True)
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        except Exception:
            pass
        os.close(fd)


def load_xhs_accounts_slots() -> dict:
    slot_file = Path(os.environ.get("VF_XHS_SLOT_STATE_FILE", str(Path.home() / ".vf-xhs-accounts-state.json")))
    if not slot_file.is_file():
        return {}
    try:
        raw = json.loads(slot_file.read_text(encoding="utf-8"))
        slots = raw.get("slots") if isinstance(raw, dict) else {}
        return slots if isinstance(slots, dict) else {}
    except Exception:
        return {}


def load_platform_accounts_state() -> dict:
    p_file = Path(os.environ.get("VF_PLATFORM_STATE_FILE", str(Path.home() / ".vf-platform-accounts-state.json")))
    if not p_file.is_file():
        return {}
    try:
        raw = json.loads(p_file.read_text(encoding="utf-8"))
        return raw if isinstance(raw, dict) else {}
    except Exception:
        return {}


_AUTO_RECOVERY_FIELDS = (
    "autoRecovered",
    "recoveredAt",
    "recoveredFromBlockedAt",
    "recoveredKeyword",
    "recoveredReason",
    "verifiedAt",
)


def _strip_recovery_fields(obj: dict) -> dict:
    return {k: v for k, v in obj.items() if k not in _AUTO_RECOVERY_FIELDS}


def mark_local_pending_account_verify(platform: str, slot: str, request_id: str = "") -> None:
    """后台点击『已恢复』后先标记为 pending_verify（继续禁止领单与定时抓取），并清理旧自动恢复字段，待实时核验通过后再真正解锁。"""
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    if platform == "xiaohongshu":
        slot_file = Path(os.environ.get("VF_XHS_SLOT_STATE_FILE", str(Path.home() / ".vf-xhs-accounts-state.json")))

        def _mark_xhs(cur: dict) -> dict:
            slots = cur.get("slots") if isinstance(cur.get("slots"), dict) else {}
            prev = _strip_recovery_fields(slots.get(clean_slot) if isinstance(slots.get(clean_slot), dict) else {})
            slots[clean_slot] = {
                **prev,
                "status": "pending_verify",
                **({"resetRequestId": request_id} if request_id else {}),
            }
            cur["slots"] = slots
            return cur

        _locked_update_json_file(slot_file, _mark_xhs)
        return

    p_file = Path(os.environ.get("VF_PLATFORM_STATE_FILE", str(Path.home() / ".vf-platform-accounts-state.json")))

    def _mark_plat(cur: dict) -> dict:
        prev_raw = cur.get(platform) if isinstance(cur.get(platform), dict) else {}
        prev = _strip_recovery_fields(prev_raw)
        nick_fields = _merge_slot_nickname_into_plat_record(prev_raw, clean_slot)
        next_rec = {
            **prev,
            "status": "pending_verify",
            "slot": clean_slot,
            **({"resetRequestId": request_id} if request_id else {}),
        }
        next_rec.pop("accountName", None)
        next_rec.pop("accountNameSlot", None)
        next_rec.pop("accountNamesBySlot", None)
        next_rec.update(nick_fields)
        cur[platform] = next_rec
        return cur

    _locked_update_json_file(p_file, _mark_plat)


def restore_local_blocked_account_state(platform: str, slot: str, reason: str = "", request_id: str = "") -> None:
    """当恢复核验未通过时，将本地状态立即还原为 blocked（清理旧自动恢复字段、保留原 blockedAt 指纹与已清洗昵称并记录 verifyFailedAt 以通知服务端恢复红灯）。"""
    now_iso = datetime.now(SH_TZ).isoformat()
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    if platform == "xiaohongshu":
        slot_file = Path(os.environ.get("VF_XHS_SLOT_STATE_FILE", str(Path.home() / ".vf-xhs-accounts-state.json")))

        def _restore_xhs(cur: dict) -> dict:
            slots = cur.get("slots") if isinstance(cur.get("slots"), dict) else {}
            prev_raw = slots.get(clean_slot) if isinstance(slots.get(clean_slot), dict) else {}
            prev = _strip_recovery_fields(prev_raw)
            prev_nick = sanitize_account_nickname(prev_raw.get("accountName"))
            next_slot = {
                **prev,
                "status": "blocked",
                "blockedAt": prev.get("blockedAt") or now_iso,
                "verifyFailedAt": now_iso,
                **({"resetRequestId": request_id} if request_id else {}),
            }
            if prev_nick:
                next_slot["accountName"] = prev_nick
            else:
                next_slot.pop("accountName", None)
            slots[clean_slot] = next_slot
            cur["slots"] = slots
            return cur

        _locked_update_json_file(slot_file, _restore_xhs)
        return

    p_file = Path(os.environ.get("VF_PLATFORM_STATE_FILE", str(Path.home() / ".vf-platform-accounts-state.json")))

    def _restore_plat(cur: dict) -> dict:
        prev_raw = cur.get(platform) if isinstance(cur.get(platform), dict) else {}
        prev = _strip_recovery_fields(prev_raw)
        nick_fields = _merge_slot_nickname_into_plat_record(prev_raw, clean_slot)
        next_rec = {
            **prev,
            "status": "blocked",
            "slot": clean_slot,
            "blockedAt": prev.get("blockedAt") or now_iso,
            "verifyFailedAt": now_iso,
            **({"resetRequestId": request_id} if request_id else {}),
            **({"reason": reason[:100]} if reason else {}),
        }
        next_rec.pop("accountName", None)
        next_rec.pop("accountNameSlot", None)
        next_rec.pop("accountNamesBySlot", None)
        next_rec.update(nick_fields)
        cur[platform] = next_rec
        return cur

    _locked_update_json_file(p_file, _restore_plat)


_GENERIC_NON_NICK_RE = re.compile(
    r"^(?:登录|立即登录|未登录|扫码登录|请登录|个人主页|主页|首页|我的|我|消息|通知|设置|发布|创作中心|创作服务|"
    r"小红书|抖音|哔哩哔哩|B站|TikTok|Instagram|X|Twitter|YouTube|"
    r"Log\s*in|Sign\s*in|Sign\s*up|Profile|Home|Explore|Settings|Notifications|Messages|More|Post)$",
    re.IGNORECASE,
)
_RAW_DISALLOWED_NICK_RE = re.compile(
    r"<[a-z!/]|</[a-z]|https?://|data:image/|[\{\}\[\]]|"
    r"\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{3,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|"
    r"\b(?:cookie|set-cookie|authorization|bearer|basic|x-vf-automation-key|api[-_]?key|access[-_]?token|refresh[-_]?token|"
    r"csrf[-_]?token|web[-_]?session|sessionid(?:_ss)?|sid_tt|uid_tt|sessdata|bili_jct|auth_token|ct0|ds_user_id|"
    r"csrftoken|workbench_account|password|passwd|secret|token)\b\s*[:=]",
    re.IGNORECASE,
)
_SANITIZED_PLACEHOLDER_NICK_RE = re.compile(r"\[已过滤页面HTML\]|\[已脱敏凭据\]|\[已脱敏参数\]|\*\*\*REDACTED\*\*\*|\[REDACTED\]", re.IGNORECASE)


def sanitize_account_nickname(raw: object) -> str:
    if not isinstance(raw, str):
        return ""
    collapsed = re.sub(r"[\r\n\t]+", " ", raw).strip()
    if not collapsed or len(collapsed) > 80:
        return ""
    if "<" in collapsed or ">" in collapsed or _RAW_DISALLOWED_NICK_RE.search(collapsed) or _SANITIZED_PLACEHOLDER_NICK_RE.search(collapsed):
        return ""
    cleaned = sanitize_log_text(collapsed, 48).strip()
    if not cleaned or _RAW_DISALLOWED_NICK_RE.search(cleaned) or _SANITIZED_PLACEHOLDER_NICK_RE.search(cleaned) or _GENERIC_NON_NICK_RE.match(cleaned):
        return ""
    return cleaned


def _extract_plat_slot_nick_map(rec: object) -> dict[str, str]:
    out: dict[str, str] = {}
    if not isinstance(rec, dict):
        return out
    by_slot = rec.get("accountNamesBySlot")
    if isinstance(by_slot, dict):
        for sl_k, raw_v in by_slot.items():
            if sl_k not in ("default", "xhs-backup"):
                continue
            nick = sanitize_account_nickname(raw_v)
            if nick:
                out[sl_k] = nick
    direct_nick = sanitize_account_nickname(rec.get("accountName"))
    if direct_nick:
        explicit_sl = rec.get("accountNameSlot")
        rec_sl = rec.get("slot")
        if not explicit_sl or not rec_sl or explicit_sl == rec_sl:
            bound_sl = explicit_sl or rec_sl or "default"
            clean_bound = "xhs-backup" if bound_sl == "xhs-backup" else "default"
            if clean_bound not in out:
                out[clean_bound] = direct_nick
    return out


def _resolve_slot_nickname_from_plat_record(rec: object, target_slot: str) -> str:
    clean_slot = "xhs-backup" if target_slot == "xhs-backup" else "default"
    return _extract_plat_slot_nick_map(rec).get(clean_slot, "")


def _merge_slot_nickname_into_plat_record(prev: object, target_slot: str, new_nick: object = "") -> dict:
    clean_slot = "xhs-backup" if target_slot == "xhs-backup" else "default"
    by_slot = _extract_plat_slot_nick_map(prev)
    clean_new = sanitize_account_nickname(new_nick)
    if clean_new:
        by_slot[clean_slot] = clean_new
    active_nick = by_slot.get(clean_slot, "")
    return {
        **({"accountNamesBySlot": by_slot} if by_slot else {}),
        **({"accountName": active_nick, "accountNameSlot": clean_slot} if active_nick else {}),
    }


def save_local_account_nickname(platform: str, slot: str, nickname: object) -> str:
    """将实时识别到的平台账号昵称按 (platform, slot) 严格隔离持久化写入本机状态文件（禁止跨槽污染）。"""
    clean_nick = sanitize_account_nickname(nickname)
    if not clean_nick:
        return ""
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    if platform == "xiaohongshu":
        slot_file = Path(os.environ.get("VF_XHS_SLOT_STATE_FILE", str(Path.home() / ".vf-xhs-accounts-state.json")))

        def _save_xhs_nick(cur: dict) -> dict:
            slots = cur.get("slots") if isinstance(cur.get("slots"), dict) else {}
            prev = slots.get(clean_slot) if isinstance(slots.get(clean_slot), dict) else {}
            slots[clean_slot] = {**prev, "accountName": clean_nick}
            cur["slots"] = slots
            return cur

        _locked_update_json_file(slot_file, _save_xhs_nick)
        return clean_nick

    p_file = Path(os.environ.get("VF_PLATFORM_STATE_FILE", str(Path.home() / ".vf-platform-accounts-state.json")))

    def _save_plat_nick(cur: dict) -> dict:
        prev = cur.get(platform) if isinstance(cur.get(platform), dict) else {}
        active_slot = "xhs-backup" if prev.get("slot") == "xhs-backup" else (clean_slot if not prev.get("slot") else "default")
        by_slot = _extract_plat_slot_nick_map(prev)
        by_slot[clean_slot] = clean_nick
        active_nick = by_slot.get(active_slot, "")
        next_rec = {**prev, "slot": active_slot, "accountNamesBySlot": by_slot}
        if active_nick:
            next_rec["accountName"] = active_nick
            next_rec["accountNameSlot"] = active_slot
        else:
            next_rec.pop("accountName", None)
            next_rec.pop("accountNameSlot", None)
        cur[platform] = next_rec
        return cur

    _locked_update_json_file(p_file, _save_plat_nick)
    return clean_nick


def _persist_passive_blocked_state(platform: str, slot: str, blocked_at: str, reason: str = "") -> None:
    """被动读库确认缺失会话或同步服务端遗留红灯时，将首次 blocked 事件持久化到本地状态，使后续可进入低频自动复检闭环。"""
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    eff_blocked_at = blocked_at or datetime.now(SH_TZ).isoformat()
    if platform == "xiaohongshu":
        slot_file = Path(os.environ.get("VF_XHS_SLOT_STATE_FILE", str(Path.home() / ".vf-xhs-accounts-state.json")))

        def _write_xhs(cur: dict) -> dict:
            slots = cur.get("slots") if isinstance(cur.get("slots"), dict) else {}
            prev = slots.get(clean_slot) if isinstance(slots.get(clean_slot), dict) else {}
            if prev.get("status") in ("blocked", "pending_verify"):
                if not prev.get("blockedAt"):
                    slots[clean_slot] = {**prev, "blockedAt": eff_blocked_at}
                    cur["slots"] = slots
                return cur
            cleaned = _strip_recovery_fields(prev)
            prev_nick = sanitize_account_nickname(prev.get("accountName"))
            next_slot = {
                **cleaned,
                "status": "blocked",
                "blockedAt": eff_blocked_at,
                **({"keyword": reason[:60]} if reason else {}),
            }
            if prev_nick:
                next_slot["accountName"] = prev_nick
            else:
                next_slot.pop("accountName", None)
            slots[clean_slot] = next_slot
            cur["slots"] = slots
            return cur

        _locked_update_json_file(slot_file, _write_xhs)
        return

    p_file = Path(os.environ.get("VF_PLATFORM_STATE_FILE", str(Path.home() / ".vf-platform-accounts-state.json")))

    def _write_plat(cur: dict) -> dict:
        prev = cur.get(platform) if isinstance(cur.get(platform), dict) else {}
        if prev.get("status") in ("blocked", "pending_verify"):
            if not prev.get("blockedAt"):
                cur[platform] = {**prev, "blockedAt": eff_blocked_at}
            return cur
        cleaned = _strip_recovery_fields(prev)
        nick_fields = _merge_slot_nickname_into_plat_record(prev, clean_slot)
        next_rec = {
            **cleaned,
            "status": "blocked",
            "slot": clean_slot,
            "blockedAt": eff_blocked_at,
            **({"reason": reason[:100]} if reason else {}),
        }
        next_rec.pop("accountName", None)
        next_rec.pop("accountNameSlot", None)
        next_rec.pop("accountNamesBySlot", None)
        next_rec.update(nick_fields)
        cur[platform] = next_rec
        return cur

    _locked_update_json_file(p_file, _write_plat)


def _reconcile_server_blocked_at(platform: str, slot: str, server_blocked_at: str) -> None:
    """当本机与服务端同处 blocked 但服务端记录了更早的首次 blockedAt 时，对齐首次时间并保留本机较新时间作为 verifyFailedAt（冷却仍以较新时间为准）。"""
    srv_ts = _parse_iso_ts(server_blocked_at)
    if srv_ts is None:
        return
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    if platform == "xiaohongshu":
        slot_file = Path(os.environ.get("VF_XHS_SLOT_STATE_FILE", str(Path.home() / ".vf-xhs-accounts-state.json")))

        def _reconcile_xhs(cur: dict) -> dict:
            slots = cur.get("slots") if isinstance(cur.get("slots"), dict) else {}
            prev = slots.get(clean_slot) if isinstance(slots.get(clean_slot), dict) else {}
            if prev.get("status") != "blocked":
                return cur
            loc_blk = str(prev.get("blockedAt") or "")
            loc_ts = _parse_iso_ts(loc_blk)
            if loc_ts is not None and srv_ts >= loc_ts:
                return cur
            next_obj = {**prev, "blockedAt": server_blocked_at}
            if loc_blk and loc_ts is not None:
                prev_vf_ts = _parse_iso_ts(prev.get("verifyFailedAt"))
                if prev_vf_ts is None or loc_ts > prev_vf_ts:
                    next_obj["verifyFailedAt"] = loc_blk
            slots[clean_slot] = next_obj
            cur["slots"] = slots
            return cur

        _locked_update_json_file(slot_file, _reconcile_xhs)
        return

    p_file = Path(os.environ.get("VF_PLATFORM_STATE_FILE", str(Path.home() / ".vf-platform-accounts-state.json")))

    def _reconcile_plat(cur: dict) -> dict:
        prev = cur.get(platform) if isinstance(cur.get(platform), dict) else {}
        if prev.get("status") != "blocked":
            return cur
        loc_blk = str(prev.get("blockedAt") or "")
        loc_ts = _parse_iso_ts(loc_blk)
        if loc_ts is not None and srv_ts >= loc_ts:
            return cur
        next_obj = {**prev, "blockedAt": server_blocked_at}
        if loc_blk and loc_ts is not None:
            prev_vf_ts = _parse_iso_ts(prev.get("verifyFailedAt"))
            if prev_vf_ts is None or loc_ts > prev_vf_ts:
                next_obj["verifyFailedAt"] = loc_blk
        cur[platform] = next_obj
        return cur

    _locked_update_json_file(p_file, _reconcile_plat)


def sync_server_blocked_for_reprobe(server_worker: dict | None) -> None:
    """将服务端仍处于 blocked 但本机未落盘记录或 blockedAt 晚于服务端的槽位同步为同一自动复检事件，避免历史被动红灯永久挂起或恢复回执时间失配。"""
    if not isinstance(server_worker, dict):
        return
    srv_xhs = server_worker.get("xhsAccounts")
    if isinstance(srv_xhs, dict) and isinstance(srv_xhs.get("slots"), list):
        local_xhs = load_xhs_accounts_slots()
        for ent in srv_xhs["slots"]:
            if not isinstance(ent, dict) or ent.get("status") != "blocked":
                continue
            sl = "xhs-backup" if ent.get("slot") == "xhs-backup" else "default"
            cur_local = local_xhs.get(sl) if isinstance(local_xhs.get(sl), dict) else {}
            srv_blk_iso = str(ent.get("blockedAt") or "")
            if cur_local.get("status") not in ("blocked", "pending_verify"):
                _persist_passive_blocked_state(
                    "xiaohongshu",
                    sl,
                    srv_blk_iso or datetime.now(SH_TZ).isoformat(),
                    str(ent.get("keyword") or "服务端待复检红灯"),
                )
            elif cur_local.get("status") == "blocked" and srv_blk_iso:
                _reconcile_server_blocked_at("xiaohongshu", sl, srv_blk_iso)
    local_plats = load_platform_accounts_state()
    for p_key, field in (
        ("douyin", "douyinAccount"),
        ("bilibili", "bilibiliAccount"),
        ("x", "xAccount"),
        ("tiktok", "tiktokAccount"),
        ("instagram", "instagramAccount"),
        ("youtube", "youtubeAccount"),
    ):
        ent = server_worker.get(field)
        if not isinstance(ent, dict) or ent.get("status") != "blocked":
            continue
        cur_local = local_plats.get(p_key) if isinstance(local_plats.get(p_key), dict) else {}
        sl = "xhs-backup" if ent.get("slot") == "xhs-backup" else "default"
        srv_blk_iso = str(ent.get("blockedAt") or ent.get("lastCheckedAt") or "")
        if cur_local.get("status") not in ("blocked", "pending_verify"):
            _persist_passive_blocked_state(
                p_key,
                sl,
                srv_blk_iso or datetime.now(SH_TZ).isoformat(),
                str(ent.get("reason") or "服务端待复检红灯"),
            )
        elif cur_local.get("status") == "blocked" and srv_blk_iso:
            _reconcile_server_blocked_at(p_key, sl, srv_blk_iso)


def mark_local_auto_recovered_account_state(
    platform: str,
    slot: str,
    prev_blocked_at: str = "",
    prev_reason: str = "",
    expected_blocked_at: str = "",
) -> bool:
    """在文件锁内核对仍为同一原 blocked 事件后，一次性原子写入 ok + autoRecovered（工作台亮黄灯提醒，绝不先写纯绿再写黄）。"""
    now_iso = datetime.now(SH_TZ).isoformat()
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    wrote = {"ok": False}
    if platform == "xiaohongshu":
        slot_file = Path(os.environ.get("VF_XHS_SLOT_STATE_FILE", str(Path.home() / ".vf-xhs-accounts-state.json")))

        def _mark_recovered_xhs(cur: dict) -> dict:
            slots = cur.get("slots") if isinstance(cur.get("slots"), dict) else {}
            prev = slots.get(clean_slot) if isinstance(slots.get(clean_slot), dict) else {}
            if prev.get("status") == "pending_verify":
                return cur
            if expected_blocked_at:
                if prev.get("status") != "blocked":
                    return cur
                cur_blk = str(prev.get("blockedAt") or "")
                if cur_blk != expected_blocked_at:
                    return cur
            eff_blocked_at = prev_blocked_at or str(prev.get("blockedAt") or prev.get("recoveredFromBlockedAt") or "")
            eff_kw = prev_reason or str(prev.get("keyword") or prev.get("recoveredKeyword") or "")
            prev_nick = sanitize_account_nickname(prev.get("accountName"))
            slots[clean_slot] = {
                "status": "ok",
                "slot": clean_slot,
                "platform": "xiaohongshu",
                "lastSuccessAt": now_iso,
                "checkedAt": now_iso,
                "verifiedAt": now_iso,
                "autoRecovered": True,
                "recoveredAt": now_iso,
                **({"accountName": prev_nick} if prev_nick else {}),
                **({"recoveredFromBlockedAt": eff_blocked_at} if eff_blocked_at else {}),
                **({"recoveredKeyword": eff_kw[:60]} if eff_kw else {}),
            }
            cur["slots"] = slots
            wrote["ok"] = True
            return cur

        _locked_update_json_file(slot_file, _mark_recovered_xhs)
        return wrote["ok"]

    p_file = Path(os.environ.get("VF_PLATFORM_STATE_FILE", str(Path.home() / ".vf-platform-accounts-state.json")))

    def _mark_recovered_plat(cur: dict) -> dict:
        prev = cur.get(platform) if isinstance(cur.get(platform), dict) else {}
        if prev.get("status") == "pending_verify":
            return cur
        if expected_blocked_at:
            if prev.get("status") != "blocked":
                return cur
            cur_blk = str(prev.get("blockedAt") or "")
            if cur_blk != expected_blocked_at:
                return cur
        eff_blocked_at = prev_blocked_at or str(prev.get("blockedAt") or prev.get("recoveredFromBlockedAt") or "")
        eff_reason = prev_reason or str(prev.get("reason") or prev.get("recoveredReason") or "")
        nick_fields = _merge_slot_nickname_into_plat_record(prev, clean_slot)
        cur[platform] = {
            "status": "ok",
            "slot": clean_slot,
            "platform": platform,
            "checkedAt": now_iso,
            "verifiedAt": now_iso,
            "autoRecovered": True,
            "recoveredAt": now_iso,
            **nick_fields,
            **({"recoveredFromBlockedAt": eff_blocked_at} if eff_blocked_at else {}),
            **({"recoveredReason": eff_reason[:100]} if eff_reason else {}),
        }
        wrote["ok"] = True
        return cur

    _locked_update_json_file(p_file, _mark_recovered_plat)
    return wrote["ok"]


def _record_local_auto_reprobe_attempt(platform: str, slot: str, attempt_iso: str, ensure_blocked_at: str = "") -> None:
    """记录本次自动复检时间（缺失有效 blockedAt 时顺带锚定起点），确保单槽在冷却窗口内绝不重复打扰原站。"""
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    if platform == "xiaohongshu":
        slot_file = Path(os.environ.get("VF_XHS_SLOT_STATE_FILE", str(Path.home() / ".vf-xhs-accounts-state.json")))

        def _touch_xhs(cur: dict) -> dict:
            slots = cur.get("slots") if isinstance(cur.get("slots"), dict) else {}
            prev = slots.get(clean_slot) if isinstance(slots.get(clean_slot), dict) else {}
            if prev.get("status") == "blocked":
                next_obj = {**prev, "lastAutoReprobeAt": attempt_iso}
                if ensure_blocked_at and _parse_iso_ts(next_obj.get("blockedAt")) is None:
                    next_obj["blockedAt"] = ensure_blocked_at
                slots[clean_slot] = next_obj
                cur["slots"] = slots
            return cur

        _locked_update_json_file(slot_file, _touch_xhs)
        return

    p_file = Path(os.environ.get("VF_PLATFORM_STATE_FILE", str(Path.home() / ".vf-platform-accounts-state.json")))

    def _touch_plat(cur: dict) -> dict:
        prev = cur.get(platform) if isinstance(cur.get(platform), dict) else {}
        if prev.get("status") == "blocked":
            next_obj = {**prev, "lastAutoReprobeAt": attempt_iso}
            if ensure_blocked_at and _parse_iso_ts(next_obj.get("blockedAt")) is None:
                next_obj["blockedAt"] = ensure_blocked_at
            cur[platform] = next_obj
        return cur

    _locked_update_json_file(p_file, _touch_plat)


def _parse_iso_ts(raw: object) -> float | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        s = raw.strip()
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return datetime.fromisoformat(s).timestamp()
    except Exception:
        return None


def auto_reprobe_blocked_accounts(only_if_cookie_present: bool = True, time_budget_s: float = 45.0) -> list[dict]:
    """
    温和低频自动复检：
    - 冷却起点严格取 blockedAt / verifyFailedAt / statusUpdatedAt 中最新有效时间，缺失/非法时先锚定当前时间并跳过；
    - 带总时间预算与逐槽异常隔离，绝不阻塞主心跳；
    - 核验采用 write_state=False，通过后在锁内一次性原子写为 ok + autoRecovered（亮黄灯，绝不先写纯绿再写黄）。
    """
    cooldown_sec = max(0, int(os.environ.get("VF_AUTO_REPROBE_COOLDOWN_SEC", "2700")))
    interval_sec = max(0, int(os.environ.get("VF_AUTO_REPROBE_INTERVAL_SEC", "7200")))
    now_ts = time.time()
    now_iso = datetime.now(SH_TZ).isoformat()
    deadline_mono = time.monotonic() + max(5.0, float(time_budget_s))

    candidates: list[tuple[str, str, dict]] = []
    saved_xhs = load_xhs_accounts_slots()
    for sl in ("default", "xhs-backup"):
        st = saved_xhs.get(sl) if isinstance(saved_xhs.get(sl), dict) else {}
        if st.get("status") == "blocked":
            candidates.append(("xiaohongshu", sl, st))
    plat_state = load_platform_accounts_state()
    for p_key in ("douyin", "bilibili", "x", "tiktok", "instagram", "youtube"):
        st = plat_state.get(p_key) if isinstance(plat_state.get(p_key), dict) else {}
        if st.get("status") == "blocked":
            sl = "xhs-backup" if st.get("slot") == "xhs-backup" else "default"
            candidates.append((p_key, sl, st))

    if not candidates:
        return []

    presence_cache: dict[str, dict] = {}
    results: list[dict] = []
    for plat, sl, prev_st in candidates:
        rem_budget = deadline_mono - time.monotonic()
        if rem_budget < 6.0:
            log(f"自动复检达到时间预算上限（{int(time_budget_s)}s），剩余槽位顺延至下次心跳")
            break
        try:
            # 取 blockedAt / verifyFailedAt / statusUpdatedAt 中最新的有效失败时间作为冷却起点
            fail_ts_cands = [
                ts for ts in (
                    _parse_iso_ts(prev_st.get("blockedAt")),
                    _parse_iso_ts(prev_st.get("verifyFailedAt")),
                    _parse_iso_ts(prev_st.get("statusUpdatedAt")),
                )
                if ts is not None
            ]
            if not fail_ts_cands:
                if cooldown_sec > 0:
                    _record_local_auto_reprobe_attempt(plat, sl, now_iso, ensure_blocked_at=now_iso)
                    continue
            else:
                latest_fail_ts = max(fail_ts_cands)
                if (now_ts - latest_fail_ts) < cooldown_sec:
                    continue

            last_probe_ts = _parse_iso_ts(prev_st.get("lastAutoReprobeAt"))
            if last_probe_ts is not None and (now_ts - last_probe_ts) < interval_sec:
                continue
            if only_if_cookie_present:
                if sl not in presence_cache:
                    presence_cache[sl] = _check_slot_cookie_presence(sl)
                if not presence_cache[sl].get(plat):
                    continue

            rem_before_verify = deadline_mono - time.monotonic()
            if rem_before_verify < 6.0:
                log(f"自动复检剩余预算不足（{rem_before_verify:.1f}s），停止后续槽位复检")
                break

            with browser_operation_lock(blocking=False) as locked:
                if not locked:
                    log(f"自动复检跳过 ({plat}:{sl})：当前浏览器锁被占用")
                    break
                orig_blocked_at = str(prev_st.get("blockedAt") or prev_st.get("verifyFailedAt") or now_iso)
                _record_local_auto_reprobe_attempt(plat, sl, now_iso, ensure_blocked_at=orig_blocked_at)
                verify_timeout = min(25.0, max(5.0, deadline_mono - time.monotonic()))
                msg, ok_verified = verify_platform_login(
                    plat, sl, allow_probe_open=True, _already_locked=True, write_state=False, timeout_s=verify_timeout
                )
                if ok_verified:
                    prev_reason = str(prev_st.get("keyword") or prev_st.get("reason") or "")
                    wrote = mark_local_auto_recovered_account_state(
                        plat, sl, orig_blocked_at, prev_reason, expected_blocked_at=orig_blocked_at
                    )
                    if wrote:
                        log(f"自动复检恢复 ({plat}:{sl}) -> 已恢复正常登录，将亮黄灯提示人工确认")
                        results.append({"platform": plat, "slot": sl, "recovered": True, "message": msg})
                else:
                    log(f"自动复检维持拦截 ({plat}:{sl}) -> {msg}")
                    results.append({"platform": plat, "slot": sl, "recovered": False, "message": msg})
        except Exception as slot_exc:
            log(f"自动复检单槽异常 ({plat}:{sl})，跳过并继续其他槽位: {sanitize_log_text(slot_exc, 120)}")
            results.append({"platform": plat, "slot": sl, "recovered": False, "message": sanitize_log_text(slot_exc, 120)})
    return results


_LAST_NICK_PROBE_AT: dict[str, float] = {}
_NICK_PROBE_BG_LOCK = threading.Lock()
_NICK_PROBE_BG_RUNNING = False
_MAIN_DAEMON_ACTIVE = False

_NICK_DISCOVERY_URLS = {
    "xiaohongshu": "https://www.xiaohongshu.com/explore",
    "douyin": "https://www.douyin.com/user/self",
    "bilibili": "https://www.bilibili.com/",
    "x": "https://x.com/home",
    "tiktok": "https://www.tiktok.com/",
    "instagram": "https://www.instagram.com/",
    "youtube": "https://www.youtube.com/account",
}


def _cleanup_agent_only_nick_probe_spaces(cmd: list[str], space_prefix: str, exact_name: str = "") -> bool:
    """异常或超时兜底清理：仅关闭 ownership === 'agent' 的本次/历史昵称探测空间，绝不触碰任何 user 或 agentDelegatedToUser 空间。"""
    cleanup_js = r"""
const CFG = __CLEANUP_CFG__;
const before = await listTaskSpaces();
let allClosed = true;
if (Array.isArray(before)) {
  for (const s of before) {
    if (!s || typeof s !== "object") continue;
    const sName = String(s.name || "");
    const matched = (CFG.exactName && sName === CFG.exactName) || (CFG.prefix && sName.startsWith(CFG.prefix));
    if (!matched) continue;
    if (s.ownership !== "agent") continue;
    const ref = typeof s.id === "number" ? s.id : sName;
    try {
      const task = await useTaskSpace(ref);
      const fin = await task.finish({ keep: [] });
      if (!fin || fin.closedSpace !== true) allClosed = false;
    } catch {
      allClosed = false;
    }
  }
}
const after = await listTaskSpaces();
const remainingAgent = Array.isArray(after) && after.some((s) => {
  if (!s || s.ownership !== "agent") return false;
  const sName = String(s.name || "");
  return (CFG.exactName && sName === CFG.exactName) || (CFG.prefix && sName.startsWith(CFG.prefix));
});
console.log("VF_NICK_CLEANUP:" + JSON.stringify({ ok: Boolean(allClosed && !remainingAgent) }));
""".replace("__CLEANUP_CFG__", json.dumps({"prefix": space_prefix, "exactName": exact_name}, ensure_ascii=False))
    try:
        c_proc = subprocess.run(cmd, input=cleanup_js, capture_output=True, text=True, encoding="utf-8", timeout=10)
        if c_proc.returncode != 0:
            return False
        c_res = _extract_marker_json(_proc_ego_output(c_proc), "VF_NICK_CLEANUP:")
        return bool(c_res.get("ok") is True)
    except Exception:
        return False


def _probe_single_account_nickname(platform: str, slot: str, *, persist: bool = True) -> str:
    """在已持有 browser_operation_lock 的前提下，通过独立自建短命探测空间只读提取本人已登录账号昵称：内部提前超时保留清理预算，复核 closedSpace，异常仅回收自建 agent 空间。"""
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    target_url = _NICK_DISCOVERY_URLS.get(platform) or PLATFORM_LOGIN_URLS.get(platform, "")
    if not target_url:
        return ""
    allowed_hosts = list(PLATFORM_EXPECTED_HOSTS.get(platform, ()))
    space_prefix = f"vf-nick-{platform}-{clean_slot}-"
    space_name = f"{space_prefix}{uuid.uuid4().hex[:6]}"
    cmd = _prepare_ego_slot_cmd(clean_slot)
    probe_cfg_json = json.dumps({
        "spaceName": space_name,
        "spacePrefix": space_prefix,
        "platform": platform,
        "targetUrl": target_url,
        "allowedHosts": allowed_hosts,
        "internalBudgetMs": 14500,
    }, ensure_ascii=False)
    js_script = (
        r"""
const CFG = __PROBE_CFG__;
const NAME = CFG.spaceName;
const PLAT = CFG.platform;
const TARGET_URL = CFG.targetUrl;
const ALLOWED_HOSTS = CFG.allowedHosts;
const isAllowedHttpsUrl = (rawUrl) => {
  try {
    const u = new URL(String(rawUrl || ""));
    if (u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase().replace(/^\.+/, "");
    return ALLOWED_HOSTS.some((d) => h === d || h.endsWith("." + d));
  } catch {
    return false;
  }
};
const preSpaces = await listTaskSpaces();
if (Array.isArray(preSpaces)) {
  for (const oldSp of preSpaces) {
    if (oldSp && oldSp.ownership === "agent" && typeof oldSp.name === "string" && oldSp.name.startsWith(CFG.spacePrefix)) {
      try {
        const oldTask = await useTaskSpace(typeof oldSp.id === "number" ? oldSp.id : oldSp.name);
        await oldTask.finish({ keep: [] });
      } catch {}
    }
  }
}
const task = await createTaskSpace(NAME);
let nick = "";
let timedOutInternally = false;
let closedSpaceOk = false;
const deadlineAt = Date.now() + Number(CFG.internalBudgetMs || 14500);
const sleepBounded = (ms) => {
  const rem = deadlineAt - Date.now();
  if (rem <= 0) return Promise.resolve(false);
  return new Promise((r) => setTimeout(() => r(true), Math.min(ms, rem)));
};
const withRemainingBudget = (promise) => {
  const rem = deadlineAt - Date.now();
  if (rem <= 200) {
    timedOutInternally = true;
    return Promise.reject(new Error("INTERNAL_PROBE_BUDGET_EXCEEDED"));
  }
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, rej) => {
      timer = setTimeout(() => {
        timedOutInternally = true;
        rej(new Error("INTERNAL_PROBE_BUDGET_EXCEEDED"));
      }, rem);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
};
try {
  const tabs = await withRemainingBudget(task.tabs());
  const firstTab = Array.isArray(tabs) ? tabs.find((t) => t && t.label) : null;
  const page = firstTab ? task.page(firstTab.label) : task.page("p1");
  await withRemainingBudget(page.goto(TARGET_URL));
  let firstPass = null;
  for (let passIdx = 0; passIdx < 3; passIdx++) {
    const waitMs = passIdx === 0 ? 1600 : 1200;
    if (passIdx > 0 && (deadlineAt - Date.now() <= 2600)) break;
    if (!(await sleepBounded(waitMs))) break;
    const curUrl = await withRemainingBudget(page.url());
    if (!isAllowedHttpsUrl(curUrl)) {
      firstPass = null;
      break;
    }
    firstPass = await withRemainingBudget(page.evaluate((plat) => {
      __DETECT_GATE__
      __EXTRACT_NICK__
      if (detectPageGateInDom()) return { onGate: true, nick: "", profileUrl: "", selfUid: "" };
      const found = extractAccountNicknameInDom(plat, "");
      let profileUrl = "";
      let selfUid = "";
      if (!found && plat === "xiaohongshu") {
        const rawU = window.__INITIAL_STATE__ && window.__INITIAL_STATE__.user && window.__INITIAL_STATE__.user.userInfo;
        const u = (rawU && (rawU.value || rawU._value || rawU._rawValue)) || rawU;
        if (u && (u.guest === true || u.isLogin === false)) {
          return { onGate: false, nick: "", profileUrl: "", selfUid: "" };
        }
        const stateUid = String((u && !u.guest && (u.userId || u.user_id || u.redId || u.red_id)) || "").trim();
        const isFeedNode = (el) => Boolean(el && el.closest("main, article, [role='main'], .feeds-container, .note-item, section.note-item, .note-detail-mask, .author-wrapper, [class*='feed' i], [class*='search-result' i]"));
        const navLinks = [
          ...document.querySelectorAll(".side-bar a[href*='/user/profile/'], .sidebar a[href*='/user/profile/'], .left-side-bar a[href*='/user/profile/'], nav a[href*='/user/profile/']")
        ].filter((a) => !isFeedNode(a));
        const selfA = navLinks.find((a) => {
          const label = ((a.textContent || "") + " " + (a.getAttribute("aria-label") || "")).trim();
          return /^(?:我|个人主页|主页|Profile)$/i.test((a.textContent || "").trim()) || /^(?:我|个人主页|主页|Profile)$/i.test(label);
        });
        if (selfA && selfA.href) {
          let linkPath = "";
          try { linkPath = new URL(selfA.href, location.origin).pathname; } catch { linkPath = String(selfA.getAttribute("href") || ""); }
          const m = linkPath.match(/^\/user\/profile\/([A-Za-z0-9_-]{6,64})\/?$/);
          if (m) {
            if (stateUid && m[1] !== stateUid) {
              return { onGate: false, nick: "", profileUrl: "", selfUid: "" };
            }
            selfUid = m[1];
            profileUrl = String(selfA.href);
          }
        } else if (stateUid && /^[A-Za-z0-9_-]{6,64}$/.test(stateUid)) {
          selfUid = stateUid;
          profileUrl = "https://www.xiaohongshu.com/user/profile/" + stateUid;
        }
      }
      return { onGate: false, nick: found || "", profileUrl, selfUid };
    }, PLAT));
    if (!firstPass || firstPass.onGate || firstPass.nick || (PLAT === "xiaohongshu" && firstPass.selfUid)) {
      break;
    }
  }
  if (firstPass && !firstPass.onGate) {
    nick = String(firstPass.nick || "");
    if (!nick && PLAT === "bilibili" && (deadlineAt - Date.now() > 1500)) {
      nick = await withRemainingBudget(page.evaluate(async () => {
        try {
          const r = await fetch("https://api.bilibili.com/x/web-interface/nav", { credentials: "include" });
          const j = await r.json();
          return (j && j.data && j.data.isLogin && j.data.uname) ? String(j.data.uname) : "";
        } catch {
          return "";
        }
      }));
    } else if (!nick && PLAT === "xiaohongshu" && firstPass.selfUid && firstPass.profileUrl && isAllowedHttpsUrl(firstPass.profileUrl) && (deadlineAt - Date.now() > 2800)) {
      await withRemainingBudget(page.goto(firstPass.profileUrl));
      if (await sleepBounded(1300)) {
        const profLandedUrl = await withRemainingBudget(page.url());
        if (isAllowedHttpsUrl(profLandedUrl)) {
          nick = await withRemainingBudget(page.evaluate((arg) => {
            __DETECT_GATE__
            __EXTRACT_NICK__
            if (detectPageGateInDom()) return "";
            return extractAccountNicknameInDom(arg.plat, arg.selfUid) || "";
          }, { plat: PLAT, selfUid: firstPass.selfUid }));
        }
      }
    }
  }
} catch {
} finally {
  try {
    const fin = await task.finish({ keep: [] });
    const afterList = await listTaskSpaces();
    const stillThere = Array.isArray(afterList) && afterList.some((s) => s && s.name === NAME);
    closedSpaceOk = Boolean(fin && fin.closedSpace === true && !stillThere);
  } catch {
    closedSpaceOk = false;
  }
}
console.log("VF_NICK_RESULT:" + JSON.stringify({
  accountName: String(nick || ""),
  closedSpace: closedSpaceOk,
  timedOutInternally,
}));
"""
        .replace("__PROBE_CFG__", probe_cfg_json)
        .replace("__DETECT_GATE__", _JS_DETECT_PAGE_GATE_FN)
        .replace("__EXTRACT_NICK__", _JS_EXTRACT_ACCOUNT_NICK_FN)
    )
    try:
        proc = subprocess.run(cmd, input=js_script, capture_output=True, text=True, encoding="utf-8", timeout=26)
        if proc.returncode != 0:
            _cleanup_agent_only_nick_probe_spaces(cmd, space_prefix, space_name)
            return ""
        res = _extract_marker_json(_proc_ego_output(proc), "VF_NICK_RESULT:")
        if res.get("closedSpace") is not True:
            cleaned_ok = _cleanup_agent_only_nick_probe_spaces(cmd, space_prefix, space_name)
            if not cleaned_ok:
                log(f"警告：昵称探测空间 ({space_name}) 未能确认完全关闭")
                if not persist:
                    return ""
        # 监测任务只比对事先登记的小号，不能把临时登录的其他账号写成已绑定账号。
        if not persist:
            return sanitize_account_nickname(res.get("accountName"))
        saved = save_local_account_nickname(platform, clean_slot, res.get("accountName"))
        if saved:
            log(f"自动识别账号昵称成功 ({platform}:{clean_slot}) -> {saved}")
        return saved
    except subprocess.TimeoutExpired:
        _cleanup_agent_only_nick_probe_spaces(cmd, space_prefix, space_name)
        return ""
    except Exception:
        _cleanup_agent_only_nick_probe_spaces(cmd, space_prefix, space_name)
        return ""


def discover_missing_account_nicknames(max_probes: int = 7) -> list[dict]:
    """低频补齐在线账号缺失的真实昵称（已有昵称直接跳过；空结果 10 分钟后可重试，已探测冷却默认 1 小时，仅对存在有效 Cookie 且未处于拦截/待核验状态的槽位在空闲时探测）。"""
    if os.environ.get("VF_DISABLE_AUTO_NICK_PROBE") == "1":
        return []
    interval_sec = max(60, int(os.environ.get("VF_NICK_PROBE_INTERVAL_SEC", "3600")))
    empty_retry_sec = min(interval_sec, max(60, int(os.environ.get("VF_NICK_EMPTY_RETRY_SEC", "600"))))
    now_ts = time.time()

    saved_xhs = load_xhs_accounts_slots()
    plat_state = load_platform_accounts_state()
    presence_cache: dict[str, dict] = {}

    def _slot_pres(sl_name: str) -> dict:
        if sl_name not in presence_cache:
            presence_cache[sl_name] = _check_slot_cookie_presence(sl_name)
        return presence_cache[sl_name]

    candidates: list[tuple[str, str]] = []
    for sl in ("default", "xhs-backup"):
        st = saved_xhs.get(sl) if isinstance(saved_xhs.get(sl), dict) else {}
        if st.get("status") in ("blocked", "pending_verify"):
            continue
        if not sanitize_account_nickname(st.get("accountName")):
            candidates.append(("xiaohongshu", sl))
    for p_key in ("douyin", "bilibili", "x", "tiktok", "instagram", "youtube"):
        st = plat_state.get(p_key) if isinstance(plat_state.get(p_key), dict) else {}
        if st.get("status") in ("blocked", "offline", "pending_verify"):
            continue
        pref_sl = "xhs-backup" if st.get("slot") == "xhs-backup" else "default"
        other_sl = "default" if pref_sl == "xhs-backup" else "xhs-backup"
        eff_sl = pref_sl if _slot_pres(pref_sl).get(p_key) else (other_sl if _slot_pres(other_sl).get(p_key) else pref_sl)
        if not _resolve_slot_nickname_from_plat_record(st, eff_sl):
            candidates.append((p_key, eff_sl))

    if not candidates:
        return []

    found_list: list[dict] = []
    probed_count = 0
    for plat, sl in candidates:
        if probed_count >= max_probes:
            break
        tag = f"{plat}:{sl}"
        last_ts = _LAST_NICK_PROBE_AT.get(tag)
        if last_ts is not None and (now_ts - last_ts) < interval_sec:
            continue
        if not _slot_pres(sl).get(plat):
            continue
        with browser_operation_lock(blocking=False) as locked:
            if not locked:
                break
            _LAST_NICK_PROBE_AT[tag] = time.time()
            probed_count += 1
            nick = _probe_single_account_nickname(plat, sl)
            if nick:
                _LAST_NICK_PROBE_AT[tag] = time.time()
                found_list.append({"platform": plat, "slot": sl, "accountName": nick})
            else:
                _LAST_NICK_PROBE_AT[tag] = time.time() - max(0, interval_sec - empty_retry_sec)
    return found_list


def schedule_background_nickname_discovery(base_url: str, api_key: str, host: str) -> None:
    """在真实守护进程收到 refresh_metrics 等只读指令后异步后台补齐缺失昵称，完成后推送一次无副作用心跳，不阻塞秒级刷新回执。"""
    global _NICK_PROBE_BG_RUNNING
    if not _MAIN_DAEMON_ACTIVE or os.environ.get("VF_DISABLE_AUTO_NICK_PROBE") == "1":
        return
    with _NICK_PROBE_BG_LOCK:
        if _NICK_PROBE_BG_RUNNING:
            return
        _NICK_PROBE_BG_RUNNING = True

    def _runner() -> None:
        global _NICK_PROBE_BG_RUNNING
        try:
            discovered = discover_missing_account_nicknames(max_probes=7)
            if discovered:
                post_workbench(base_url, api_key, "ops.workerHeartbeat", {
                    "workerId": _ACTIVE_WORKER_ID,
                    "host": host,
                    "state": "idle",
                    **safe_collect_metrics_and_health(),
                    "claimNext": False,
                })
        except Exception:
            pass
        finally:
            with _NICK_PROBE_BG_LOCK:
                _NICK_PROBE_BG_RUNNING = False

    threading.Thread(target=_runner, name="vf-nick-discovery", daemon=True).start()


def clear_local_blocked_account_state(platform: str, slot: str, request_id: str = "", account_name: str = "") -> None:
    """当扫码核验确认目标槽浏览器会话已恢复在线时，加锁原子更新对应单槽状态，不覆盖其他槽并发记录。"""
    now_iso = datetime.now(SH_TZ).isoformat()
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    clean_nick = sanitize_account_nickname(account_name)
    if platform == "xiaohongshu":
        slot_file = Path(os.environ.get("VF_XHS_SLOT_STATE_FILE", str(Path.home() / ".vf-xhs-accounts-state.json")))

        def _update_xhs(cur: dict) -> dict:
            slots = cur.get("slots") if isinstance(cur.get("slots"), dict) else {}
            prev = slots.get(clean_slot) if isinstance(slots.get(clean_slot), dict) else {}
            eff_req_id = request_id or str(prev.get("resetRequestId") or "")
            eff_nick = clean_nick or sanitize_account_nickname(prev.get("accountName"))
            slots[clean_slot] = {
                "status": "ok",
                "lastSuccessAt": now_iso,
                "checkedAt": now_iso,
                "verifiedAt": now_iso,
                **({"accountName": eff_nick} if eff_nick else {}),
                **({"resetRequestId": eff_req_id} if eff_req_id else {}),
            }
            cur["slots"] = slots
            return cur

        _locked_update_json_file(slot_file, _update_xhs)
        return

    p_file = Path(os.environ.get("VF_PLATFORM_STATE_FILE", str(Path.home() / ".vf-platform-accounts-state.json")))

    def _update_plat(cur: dict) -> dict:
        prev = cur.get(platform) if isinstance(cur.get(platform), dict) else {}
        eff_req_id = request_id or str(prev.get("resetRequestId") or "")
        nick_fields = _merge_slot_nickname_into_plat_record(prev, clean_slot, clean_nick)
        cur[platform] = {
            "status": "ok",
            "slot": clean_slot,
            "checkedAt": now_iso,
            "verifiedAt": now_iso,
            **nick_fields,
            **({"resetRequestId": eff_req_id} if eff_req_id else {}),
        }
        return cur

    _locked_update_json_file(p_file, _update_plat)


def _host_matches_domain(host_key: str, domain: str) -> bool:
    h = (host_key or "").strip().lower().lstrip(".")
    d = domain.strip().lower().lstrip(".")
    return h == d or h.endswith("." + d)


def _evaluate_cookie_names_by_host(rows: list[tuple[str, str, int]], now_chrome: int) -> dict[str, bool]:
    res = {
        "douyin": False,
        "xiaohongshu": False,
        "bilibili": False,
        "x": False,
        "tiktok": False,
        "instagram": False,
        "youtube": False,
    }
    active = [(h or "", n or "") for h, n, exp in rows if not exp or exp > now_chrome]
    dy_names = {n for h, n in active if _host_matches_domain(h, "douyin.com")}
    xhs_names = {n for h, n in active if _host_matches_domain(h, "xiaohongshu.com")}
    bili_names = {n for h, n in active if _host_matches_domain(h, "bilibili.com")}
    x_names = {n for h, n in active if _host_matches_domain(h, "x.com") or _host_matches_domain(h, "twitter.com")}
    tt_names = {n for h, n in active if _host_matches_domain(h, "tiktok.com")}
    ig_names = {n for h, n in active if _host_matches_domain(h, "instagram.com")}
    yt_names = {n for h, n in active if _host_matches_domain(h, "youtube.com")}
    if dy_names & {"sessionid", "sessionid_ss", "sid_tt", "uid_tt"}:
        res["douyin"] = True
    if "web_session" in xhs_names:
        res["xiaohongshu"] = True
    if bili_names & {"SESSDATA", "DedeUserID"}:
        res["bilibili"] = True
    if "auth_token" in x_names and "ct0" in x_names:
        res["x"] = True
    if tt_names & {"sessionid", "sessionid_ss", "sid_tt"}:
        res["tiktok"] = True
    if "sessionid" in ig_names and ("ds_user_id" in ig_names or "csrftoken" in ig_names):
        res["instagram"] = True
    if (
        ({"SAPISID", "SID"} <= yt_names)
        or ({"__Secure-3PAPISID", "__Secure-3PSID"} <= yt_names)
        or ({"__Secure-1PAPISID", "__Secure-1PSID"} <= yt_names)
    ):
        res["youtube"] = True
    return res


_COOKIE_BACKUP_GUARD = threading.Lock()
_COOKIE_BACKUP_INFLIGHT: dict[str, object] = {}


def _query_cookie_db_rows(db_path: Path, max_wait_s: float = 1.2) -> tuple[bool, list[tuple[str, str, int]]]:
    sql = (
        "SELECT host_key, name, expires_utc FROM cookies "
        "WHERE host_key LIKE '%douyin.com' OR host_key LIKE '%xiaohongshu.com' "
        "OR host_key LIKE '%bilibili.com' OR host_key LIKE '%x.com' OR host_key LIKE '%twitter.com' "
        "OR host_key LIKE '%tiktok.com' OR host_key LIKE '%instagram.com' OR host_key LIKE '%youtube.com'"
    )
    # P1-15：原子占用令牌（登记即视为占用，消除登记与 Thread.start 之间的并发窗口）+ 短 busy_timeout + 进度回调截止检查
    if not db_path.is_file():
        return False, []
    resolved_key = str(db_path.resolve())
    flight_token = object()
    with _COOKIE_BACKUP_GUARD:
        if resolved_key in _COOKIE_BACKUP_INFLIGHT:
            return False, []
        _COOKIE_BACKUP_INFLIGHT[resolved_key] = flight_token

    effective_wait = max(0.15, float(max_wait_s))
    busy_ms = max(40, min(250, int(effective_wait * 400)))
    deadline_mono = time.monotonic() + effective_wait
    cancel_evt = threading.Event()
    result_box: dict = {"ok": False, "rows": [], "src_con": None}

    def _backup_worker() -> None:
        src_con = None
        mem_con = None
        try:
            uri = f"file:{urllib.parse.quote(resolved_key)}?mode=ro"
            src_con = sqlite3.connect(uri, uri=True, timeout=busy_ms / 1000.0, check_same_thread=False)
            result_box["src_con"] = src_con
            src_con.execute(f"PRAGMA busy_timeout = {busy_ms}")
            mem_con = sqlite3.connect(":memory:")

            def _on_progress(_status: int, _remaining: int, _total: int) -> None:
                if cancel_evt.is_set() or time.monotonic() >= deadline_mono:
                    raise RuntimeError("cookie_backup_deadline_exceeded")

            src_con.backup(mem_con, pages=64, progress=_on_progress, sleep=0.005)
            if cancel_evt.is_set() or time.monotonic() >= deadline_mono:
                return
            result_box["rows"] = mem_con.execute(sql).fetchall()
            result_box["ok"] = True
        except Exception:
            result_box["ok"] = False
            result_box["rows"] = []
        finally:
            if mem_con is not None:
                try:
                    mem_con.close()
                except Exception:
                    pass
            if src_con is not None:
                try:
                    src_con.close()
                except Exception:
                    pass
            with _COOKIE_BACKUP_GUARD:
                if _COOKIE_BACKUP_INFLIGHT.get(resolved_key) is flight_token:
                    _COOKIE_BACKUP_INFLIGHT.pop(resolved_key, None)

    worker = threading.Thread(target=_backup_worker, name=f"vf-ck-backup-{os.path.basename(resolved_key)}", daemon=True)
    try:
        worker.start()
    except Exception:
        with _COOKIE_BACKUP_GUARD:
            if _COOKIE_BACKUP_INFLIGHT.get(resolved_key) is flight_token:
                _COOKIE_BACKUP_INFLIGHT.pop(resolved_key, None)
        return False, []
    worker.join(timeout=effective_wait)
    if worker.is_alive():
        cancel_evt.set()
        live_con = result_box.get("src_con")
        if live_con is not None:
            try:
                live_con.interrupt()
            except Exception:
                pass
        worker.join(timeout=0.35)
        return False, []
    return bool(result_box["ok"]), list(result_box["rows"])


def _check_slot_cookie_presence(slot: str) -> dict:
    """只读检查目标槽位 Ego Lite 本地 Cookies（同时区分目录存在但尚无数据库 vs 数据库读取失败）。"""
    merged: dict = {
        "has_dir": False,
        "db_count": 0,
        "read_ok": False,
        "read_error": False,
        "douyin": False,
        "xiaohongshu": False,
        "bilibili": False,
        "x": False,
        "tiktok": False,
        "instagram": False,
        "youtube": False,
    }
    citro_base = Path.home() / "Library" / "Application Support" / "Citro Labs"
    folder_names = ["ego-lite-backup"] if slot == "xhs-backup" else ["ego lite", "Ego Lite"]
    app_dirs = [citro_base / name for name in folder_names if (citro_base / name).is_dir()]
    if not app_dirs:
        return merged
    merged["has_dir"] = True
    now_chrome = int((time.time() + 11644473600) * 1_000_000)
    db_paths: list[Path] = []
    for app_dir in app_dirs:
        db_paths.extend(sorted(app_dir.glob("*/Cookies")))
        db_paths.extend(sorted(app_dir.glob("*/Network/Cookies")))
        if (app_dir / "Cookies").is_file():
            db_paths.append(app_dir / "Cookies")
        if (app_dir / "Network" / "Cookies").is_file():
            db_paths.append(app_dir / "Network" / "Cookies")
    merged["db_count"] = len(db_paths)
    for db_path in db_paths:
        ok_read, rows = _query_cookie_db_rows(db_path)
        if ok_read:
            merged["read_ok"] = True
        else:
            merged["read_error"] = True
        if not rows:
            continue
        found = _evaluate_cookie_names_by_host(rows, now_chrome)
        for k, val in found.items():
            if val:
                merged[k] = True
    return merged


def probe_all_accounts_health() -> dict:
    """汇总国内外六平台（小红书双小号、抖音、B站、X、TikTok、Instagram）实时在线状态随心跳上报。"""
    now_iso = datetime.now(SH_TZ).isoformat()
    default_presence = _check_slot_cookie_presence("default")
    backup_presence = _check_slot_cookie_presence("xhs-backup")
    has_ego_dir = bool(default_presence.get("has_dir") or backup_presence.get("has_dir"))
    any_read_ok = bool(default_presence.get("read_ok") or backup_presence.get("read_ok"))

    saved_xhs = load_xhs_accounts_slots()
    xhs_out: dict = {}
    for slot, pres in [("default", default_presence), ("xhs-backup", backup_presence)]:
        prev = saved_xhs.get(slot) if isinstance(saved_xhs.get(slot), dict) else {}
        prev_nick = sanitize_account_nickname(prev.get("accountName"))
        nick_extra = {"accountName": prev_nick} if prev_nick else {}
        if prev.get("status") == "blocked":
            next_b = {**prev, "slot": slot, "platform": "xiaohongshu", "checkedAt": now_iso}
            if prev_nick:
                next_b["accountName"] = prev_nick
            else:
                next_b.pop("accountName", None)
            xhs_out[slot] = next_b
        elif prev.get("status") == "pending_verify":
            xhs_out[slot] = {"status": "idle", "slot": slot, "platform": "xiaohongshu", "pendingVerification": True, "checkedAt": now_iso, **nick_extra}
        elif pres.get("xiaohongshu"):
            prev_ver = prev.get("verifiedAt") if prev.get("status") == "ok" else None
            prev_req = prev.get("resetRequestId") if prev.get("status") == "ok" else None
            prev_auto_rec = bool(prev.get("status") == "ok" and prev.get("autoRecovered") is True)
            xhs_out[slot] = {
                "status": "ok",
                "slot": slot,
                "platform": "xiaohongshu",
                "checkedAt": now_iso,
                "lastSuccessAt": prev.get("lastSuccessAt") or now_iso,
                **nick_extra,
                **({"verifiedAt": prev_ver} if prev_ver else {"passiveProbe": True}),
                **({"resetRequestId": prev_req} if prev_req else {}),
                **(
                    {
                        "autoRecovered": True,
                        **({"recoveredAt": prev.get("recoveredAt")} if prev.get("recoveredAt") else {}),
                        **({"recoveredFromBlockedAt": prev.get("recoveredFromBlockedAt")} if prev.get("recoveredFromBlockedAt") else {}),
                        **({"recoveredKeyword": prev.get("recoveredKeyword")} if prev.get("recoveredKeyword") else {}),
                    }
                    if prev_auto_rec
                    else {}
                ),
            }
        elif pres.get("has_dir"):
            if pres.get("read_ok") and not pres.get("read_error"):
                prev_blocked_at = (
                    prev.get("blockedAt")
                    if prev.get("status") == "blocked" and prev.get("blockedAt")
                    else now_iso
                )
                reason_kw = "未检测到登录态"
                _persist_passive_blocked_state("xiaohongshu", slot, prev_blocked_at, reason_kw)
                xhs_out[slot] = {
                    "status": "blocked",
                    "slot": slot,
                    "platform": "xiaohongshu",
                    "blockedAt": prev_blocked_at,
                    "checkedAt": now_iso,
                    "keyword": reason_kw,
                    **nick_extra,
                }
            elif int(pres.get("db_count") or 0) == 0:
                xhs_out[slot] = {
                    "status": "blocked",
                    "slot": slot,
                    "platform": "xiaohongshu",
                    "blockedAt": prev.get("blockedAt") or now_iso,
                    "checkedAt": now_iso,
                    "keyword": "尚未生成浏览器登录库",
                    **nick_extra,
                }
            else:
                # 全部或部分会话库文件本次读取失败（如多 Profile 下空库可读但主库被浏览器锁库/IO异常），绝不误报或落盘新红灯
                xhs_out[slot] = {
                    "status": "idle",
                    "slot": slot,
                    "platform": "xiaohongshu",
                    "checkedAt": now_iso,
                    "probeUnknown": True,
                    "readError": True,
                    **nick_extra,
                }
        else:
            xhs_out[slot] = {"status": "idle", "slot": slot, "platform": "xiaohongshu", "checkedAt": now_iso, "probeUnknown": not has_ego_dir, **nick_extra}

    plat_state = load_platform_accounts_state()

    def _nick_extra_for_slot(prev_rec: dict, actual_slot: str) -> dict:
        return _merge_slot_nickname_into_plat_record(prev_rec, actual_slot)

    def _eval_single(plat_key: str, label: str) -> dict:
        prev = plat_state.get(plat_key) if isinstance(plat_state.get(plat_key), dict) else {}
        preferred_slot = prev.get("slot") if prev.get("slot") in ("default", "xhs-backup") else "default"
        pref_nick_extra = _nick_extra_for_slot(prev, preferred_slot)
        if prev.get("status") == "blocked":
            out_blocked = {**prev, "slot": preferred_slot, "platform": plat_key, "checkedAt": now_iso}
            out_blocked.pop("accountName", None)
            out_blocked.pop("accountNameSlot", None)
            out_blocked.pop("accountNamesBySlot", None)
            out_blocked.update(pref_nick_extra)
            return out_blocked
        if prev.get("status") == "pending_verify":
            return {"status": "idle", "slot": preferred_slot, "platform": plat_key, "pendingVerification": True, "checkedAt": now_iso, **pref_nick_extra}
        prev_ver = prev.get("verifiedAt") if prev.get("status") == "ok" else None
        prev_req = prev.get("resetRequestId") if prev.get("status") == "ok" else None
        prev_auto_rec = bool(prev.get("status") == "ok" and prev.get("autoRecovered") is True)
        auto_rec_extra = (
            {
                "autoRecovered": True,
                **({"recoveredAt": prev.get("recoveredAt")} if prev.get("recoveredAt") else {}),
                **({"recoveredFromBlockedAt": prev.get("recoveredFromBlockedAt")} if prev.get("recoveredFromBlockedAt") else {}),
                **({"recoveredReason": prev.get("recoveredReason")} if prev.get("recoveredReason") else {}),
            }
            if (prev_auto_rec and prev.get("slot", "default") == preferred_slot)
            else {}
        )
        ver_extra = (
            {
                "verifiedAt": prev_ver,
                **({"resetRequestId": prev_req} if prev_req else {}),
                **auto_rec_extra,
            }
            if (prev_ver and prev.get("slot") == preferred_slot)
            else {"passiveProbe": True}
        )
        # 优先按该平台绑定的槽位判断；当跨槽切换时严格按实际生效槽位提取对应昵称，严禁跨槽继承另一槽旧昵称
        if preferred_slot == "xhs-backup":
            if backup_presence.get(plat_key):
                return {"status": "ok", "slot": "xhs-backup", "platform": plat_key, "checkedAt": now_iso, **_nick_extra_for_slot(prev, "xhs-backup"), **ver_extra}
            if default_presence.get(plat_key):
                return {"status": "ok", "slot": "default", "platform": plat_key, "checkedAt": now_iso, "passiveProbe": True, **_nick_extra_for_slot(prev, "default")}
        else:
            if default_presence.get(plat_key):
                return {"status": "ok", "slot": "default", "platform": plat_key, "checkedAt": now_iso, **_nick_extra_for_slot(prev, "default"), **ver_extra}
            if backup_presence.get(plat_key):
                return {"status": "ok", "slot": "xhs-backup", "platform": plat_key, "checkedAt": now_iso, "passiveProbe": True, **_nick_extra_for_slot(prev, "xhs-backup")}
        preferred_pres = backup_presence if preferred_slot == "xhs-backup" else default_presence
        if preferred_pres.get("read_ok") and not preferred_pres.get("read_error"):
            prev_blocked_at = (
                prev.get("blockedAt")
                if prev.get("status") in ("offline", "blocked") and prev.get("blockedAt")
                else (prev.get("checkedAt") if prev.get("status") in ("offline", "blocked") and prev.get("checkedAt") else now_iso)
            )
            reason_txt = f"未检测到有效 {label} 登录态"
            _persist_passive_blocked_state(plat_key, preferred_slot, prev_blocked_at, reason_txt)
            return {
                "status": "offline",
                "slot": preferred_slot,
                "platform": plat_key,
                "blockedAt": prev_blocked_at,
                "checkedAt": now_iso,
                "reason": reason_txt,
                **pref_nick_extra,
            }
        return {
            "status": "idle",
            "slot": preferred_slot,
            "platform": plat_key,
            "checkedAt": now_iso,
            "probeUnknown": True,
            **({"readError": True} if preferred_pres.get("read_error") else {}),
            **pref_nick_extra,
        }

    douyin_account = _eval_single("douyin", "抖音")
    x_account = _eval_single("x", "X")
    tiktok_account = _eval_single("tiktok", "TikTok")
    instagram_account = _eval_single("instagram", "Instagram")

    bili_prev = plat_state.get("bilibili") if isinstance(plat_state.get("bilibili"), dict) else {}
    bili_slot = bili_prev.get("slot") if bili_prev.get("slot") in ("default", "xhs-backup") else "default"
    bili_ver = bili_prev.get("verifiedAt") if bili_prev.get("status") == "ok" else None
    bili_req = bili_prev.get("resetRequestId") if bili_prev.get("status") == "ok" else None
    bili_auto_rec = bool(bili_prev.get("status") == "ok" and bili_prev.get("autoRecovered") is True)
    bili_auto_extra = (
        {
            "autoRecovered": True,
            **({"recoveredAt": bili_prev.get("recoveredAt")} if bili_prev.get("recoveredAt") else {}),
            **({"recoveredFromBlockedAt": bili_prev.get("recoveredFromBlockedAt")} if bili_prev.get("recoveredFromBlockedAt") else {}),
            **({"recoveredReason": bili_prev.get("recoveredReason")} if bili_prev.get("recoveredReason") else {}),
        }
        if bili_auto_rec
        else {}
    )
    if bili_prev.get("status") == "blocked":
        bilibili_account = {**bili_prev, "slot": bili_slot, "platform": "bilibili", "checkedAt": now_iso}
        bilibili_account.pop("accountName", None)
        bilibili_account.pop("accountNameSlot", None)
        bilibili_account.pop("accountNamesBySlot", None)
        bilibili_account.update(_nick_extra_for_slot(bili_prev, bili_slot))
    elif bili_prev.get("status") == "pending_verify":
        bilibili_account = {"status": "idle", "slot": bili_slot, "platform": "bilibili", "pendingVerification": True, "checkedAt": now_iso, **_nick_extra_for_slot(bili_prev, bili_slot)}
    elif default_presence.get("bilibili"):
        bilibili_account = {
            "status": "ok",
            "slot": "default",
            "platform": "bilibili",
            "checkedAt": now_iso,
            **_nick_extra_for_slot(bili_prev, "default"),
            **({"verifiedAt": bili_ver, **({"resetRequestId": bili_req} if bili_req else {}), **bili_auto_extra} if (bili_ver and bili_slot == "default") else {"passiveProbe": True}),
        }
    elif backup_presence.get("bilibili"):
        bilibili_account = {
            "status": "ok",
            "slot": "xhs-backup",
            "platform": "bilibili",
            "checkedAt": now_iso,
            **_nick_extra_for_slot(bili_prev, "xhs-backup"),
            **({"verifiedAt": bili_ver, **({"resetRequestId": bili_req} if bili_req else {}), **bili_auto_extra} if (bili_ver and bili_slot == "xhs-backup") else {"passiveProbe": True}),
        }
    else:
        bili_pref_pres = backup_presence if bili_slot == "xhs-backup" else default_presence
        bili_has_read_err = bool(bili_pref_pres.get("read_error") or default_presence.get("read_error") or backup_presence.get("read_error"))
        bilibili_account = {
            "status": "idle",
            "slot": bili_slot,
            "platform": "bilibili",
            "checkedAt": now_iso,
            **({"probeUnknown": True} if (not any_read_ok or bili_has_read_err) else {}),
            **({"readError": True} if bili_has_read_err else {}),
            **_nick_extra_for_slot(bili_prev, bili_slot),
        }

    def _eval_dual_mode_optional_login(plat_key: str) -> dict:
        prev = plat_state.get(plat_key) if isinstance(plat_state.get(plat_key), dict) else {}
        p_slot = prev.get("slot") if prev.get("slot") in ("default", "xhs-backup") else "default"
        p_ver = prev.get("verifiedAt") if prev.get("status") == "ok" else None
        p_req = prev.get("resetRequestId") if prev.get("status") == "ok" else None
        p_auto_rec = bool(prev.get("status") == "ok" and prev.get("autoRecovered") is True)
        p_auto_extra = (
            {
                "autoRecovered": True,
                **({"recoveredAt": prev.get("recoveredAt")} if prev.get("recoveredAt") else {}),
                **({"recoveredFromBlockedAt": prev.get("recoveredFromBlockedAt")} if prev.get("recoveredFromBlockedAt") else {}),
                **({"recoveredReason": prev.get("recoveredReason")} if prev.get("recoveredReason") else {}),
            }
            if p_auto_rec
            else {}
        )
        if prev.get("status") == "blocked":
            out_b = {**prev, "slot": p_slot, "platform": plat_key, "checkedAt": now_iso}
            out_b.pop("accountName", None)
            out_b.pop("accountNameSlot", None)
            out_b.pop("accountNamesBySlot", None)
            out_b.update(_nick_extra_for_slot(prev, p_slot))
            return out_b
        if prev.get("status") == "pending_verify":
            return {"status": "idle", "slot": p_slot, "platform": plat_key, "pendingVerification": True, "checkedAt": now_iso, **_nick_extra_for_slot(prev, p_slot)}
        if default_presence.get(plat_key):
            return {
                "status": "ok",
                "slot": "default",
                "platform": plat_key,
                "checkedAt": now_iso,
                **_nick_extra_for_slot(prev, "default"),
                **({"verifiedAt": p_ver, **({"resetRequestId": p_req} if p_req else {}), **p_auto_extra} if (p_ver and p_slot == "default") else {"passiveProbe": True}),
            }
        if backup_presence.get(plat_key):
            return {
                "status": "ok",
                "slot": "xhs-backup",
                "platform": plat_key,
                "checkedAt": now_iso,
                **_nick_extra_for_slot(prev, "xhs-backup"),
                **({"verifiedAt": p_ver, **({"resetRequestId": p_req} if p_req else {}), **p_auto_extra} if (p_ver and p_slot == "xhs-backup") else {"passiveProbe": True}),
            }
        pref_pres = backup_presence if p_slot == "xhs-backup" else default_presence
        has_read_err = bool(pref_pres.get("read_error") or default_presence.get("read_error") or backup_presence.get("read_error"))
        return {
            "status": "idle",
            "slot": p_slot,
            "platform": plat_key,
            "checkedAt": now_iso,
            **({"probeUnknown": True} if (not any_read_ok or has_read_err) else {}),
            **({"readError": True} if has_read_err else {}),
            **_nick_extra_for_slot(prev, p_slot),
        }

    youtube_account = _eval_dual_mode_optional_login("youtube")

    out: dict = {
        "xhsAccounts": xhs_out,
        "douyinAccount": douyin_account,
        "bilibiliAccount": bilibili_account,
        "xAccount": x_account,
        "tiktokAccount": tiktok_account,
        "instagramAccount": instagram_account,
        "youtubeAccount": youtube_account,
    }
    return out


def _probe_nas_disk_with_timeout(timeout_s: float = 2.5) -> dict:
    """在带硬超时的独立子进程中探测外接素材盘挂载与剩余容量：严格校验真实挂载点，兼容重挂载后缀与异名盘「黄白存储」特征目录。"""
    explicit_env_path = os.environ.get("VF_NAS_MOUNT_PATH", "").strip()
    probe_code = (
        "import json, os, re, shutil, sys\n"
        "explicit_path = sys.argv[1]\n"
        "def find_mount_root(p):\n"
        "    if not p or not os.path.exists(p):\n"
        "        return ''\n"
        "    cur = os.path.abspath(p)\n"
        "    while True:\n"
        "        if os.path.ismount(cur):\n"
        "            return cur if cur != '/' else ''\n"
        "        parent = os.path.dirname(cur)\n"
        "        if parent == cur:\n"
        "            return ''\n"
        "        cur = parent\n"
        "cands = []\n"
        "seen = set()\n"
        "def add_cand(path, need_marker):\n"
        "    if path and path not in seen:\n"
        "        seen.add(path)\n"
        "        cands.append((path, need_marker))\n"
        "if explicit_path:\n"
        "    add_cand(explicit_path, False)\n"
        "add_cand('/Volumes/SANDISK ELE', False)\n"
        "add_cand('/Volumes/SANDISK_ELE', False)\n"
        "vol_entries = []\n"
        "saw_access_error = False\n"
        "err_vol_name = ''\n"
        "try:\n"
        "    vol_entries = sorted(os.listdir('/Volumes'))\n"
        "except FileNotFoundError:\n"
        "    vol_entries = []\n"
        "except OSError:\n"
        "    saw_access_error = True\n"
        "    vol_entries = []\n"
        "for entry in vol_entries:\n"
        "    if re.match(r'^sandisk[ _]ele(?: \\d+)?$', entry.strip(), re.IGNORECASE):\n"
        "        add_cand(os.path.join('/Volumes', entry), False)\n"
        "for entry in vol_entries:\n"
        "    add_cand(os.path.join('/Volumes', entry), True)\n"
        "out = {'nasMounted': False, 'nasStatus': 'unmounted', 'nasName': 'SANDISK ELE', 'nasFreeGb': None, 'nasTotalGb': None}\n"
        "for raw, need_marker in cands:\n"
        "    mroot = find_mount_root(raw) if raw == explicit_path else (raw if (os.path.exists(raw) and os.path.ismount(raw)) else '')\n"
        "    if not mroot:\n"
        "        continue\n"
        "    if need_marker and not (os.path.isdir(os.path.join(raw, '黄白存储')) or os.path.isdir(os.path.join(raw, 'topic-reference-kb'))):\n"
        "        continue\n"
        "    vol_name = os.path.basename(raw.rstrip('/')) or os.path.basename(mroot.rstrip('/')) or 'SANDISK ELE'\n"
        "    try:\n"
        "        du = shutil.disk_usage(raw)\n"
        "        out['nasName'] = vol_name\n"
        "        out['nasMounted'] = True\n"
        "        out['nasTotalGb'] = round(du.total / (1024 ** 3), 1)\n"
        "        out['nasFreeGb'] = round(du.free / (1024 ** 3), 1)\n"
        "        out['nasStatus'] = 'mounted'\n"
        "        saw_access_error = False\n"
        "        break\n"
        "    except Exception:\n"
        "        saw_access_error = True\n"
        "        if not err_vol_name:\n"
        "            err_vol_name = vol_name\n"
        "        continue\n"
        "if not out['nasMounted'] and saw_access_error:\n"
        "    out['nasStatus'] = 'access_error'\n"
        "    if err_vol_name:\n"
        "        out['nasName'] = err_vol_name\n"
        "print(json.dumps(out))\n"
    )
    try:
        proc = subprocess.run(
            [sys.executable, "-c", probe_code, explicit_env_path],
            capture_output=True,
            text=True,
            env=C_LOCALE_ENV,
            timeout=timeout_s,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            parsed = json.loads(proc.stdout.strip().splitlines()[-1])
            if isinstance(parsed, dict):
                if (
                    not parsed.get("nasMounted")
                    and parsed.get("nasStatus") == "unmounted"
                    and not explicit_env_path
                    and (
                        os.environ.get("VF_NAS_OPTIONAL", "").strip() == "1"
                        or not (Path.home() / "Library" / "LaunchAgents" / "com.huangbai.nas-backup.plist").is_file()
                    )
                ):
                    return {
                        "nasMounted": None,
                        "nasStatus": "optional",
                        "nasName": "无外接盘（本机暂存）",
                        "nasFreeGb": None,
                        "nasTotalGb": None,
                    }
                return parsed
    except subprocess.TimeoutExpired:
        return {
            "nasMounted": False,
            "nasStatus": "timeout",
            "nasName": "SANDISK ELE",
            "nasFreeGb": None,
            "nasTotalGb": None,
        }
    except Exception:
        pass
    nas_optional = os.environ.get("VF_NAS_OPTIONAL", "").strip() == "1" or not (
        Path.home() / "Library" / "LaunchAgents" / "com.huangbai.nas-backup.plist"
    ).is_file()
    if nas_optional and not explicit_env_path:
        return {
            "nasMounted": None,
            "nasStatus": "optional",
            "nasName": "无外接盘（本机暂存）",
            "nasFreeGb": None,
            "nasTotalGb": None,
        }
    return {
        "nasMounted": False,
        "nasStatus": "unmounted",
        "nasName": "SANDISK ELE",
        "nasFreeGb": None,
        "nasTotalGb": None,
    }


def probe_screen_locked() -> bool | None:
    """只读探测 macOS 控制台会话当前是否处于锁屏状态（CGSSessionScreenIsLocked）。"""
    if sys.platform != "darwin":
        return None
    try:
        import plistlib

        p = _ORIG_SUBPROCESS_RUN(
            ["/usr/sbin/ioreg", "-n", "Root", "-d1", "-a"],
            capture_output=True,
            timeout=2,
        )
        if p.returncode != 0 or not p.stdout:
            return None
        pl = plistlib.loads(p.stdout)
        users = pl.get("IOConsoleUsers") if isinstance(pl, dict) else None
        if isinstance(users, list) and users:
            dict_users = [u for u in users if isinstance(u, dict)]
            cgs = next((u for u in dict_users if u.get("kCGSSessionOnConsoleKey") is True), None) or (dict_users[0] if dict_users else None)
            if isinstance(cgs, dict):
                if "CGSSessionScreenIsLocked" in cgs:
                    return bool(cgs.get("CGSSessionScreenIsLocked"))
                return False
    except Exception:
        return None
    return None


def collect_system_metrics() -> dict:
    """使用固定 C 语言环境与独立超时子进程采集 CPU/负载/内存/本机磁盘/外接 NAS 盘与 Ego Lite 进程占用。"""
    now_iso = datetime.now(SH_TZ).isoformat()
    cores = os.cpu_count() or 1
    la1: float | None = None
    la5: float | None = None
    la15: float | None = None
    try:
        raw_la1, raw_la5, raw_la15 = os.getloadavg()
        la1, la5, la15 = round(raw_la1, 2), round(raw_la5, 2), round(raw_la15, 2)
    except Exception:
        pass

    # CPU 实时总占用（固定 C locale 防止逗号小数点解析异常，失败时返回 None 而非用负载均值冒充）
    cpu_pct: float | None = None
    try:
        ps_cpu = subprocess.run(
            ["/bin/ps", "-A", "-o", "%cpu="],
            capture_output=True,
            text=True,
            env=C_LOCALE_ENV,
            timeout=3,
        )
        if ps_cpu.returncode == 0 and ps_cpu.stdout.strip():
            vals = [float(x) for x in ps_cpu.stdout.split() if x.strip()]
            if vals:
                cpu_pct = round(min(100.0, max(0.0, sum(vals) / max(1, cores))), 1)
    except Exception:
        cpu_pct = None

    # 物理总内存与已用内存（严格校验退出码与关键页字段，缺字段返回 None 而非 0%）
    mem_total_gb: float | None = None
    mem_used_gb: float | None = None
    mem_pct: float | None = None
    try:
        sys_mem = subprocess.run(
            ["/usr/sbin/sysctl", "-n", "hw.memsize"],
            capture_output=True,
            text=True,
            env=C_LOCALE_ENV,
            timeout=2,
        )
        vm_proc = subprocess.run(
            ["/usr/bin/vm_stat"],
            capture_output=True,
            text=True,
            env=C_LOCALE_ENV,
            timeout=2,
        )
        if sys_mem.returncode == 0 and vm_proc.returncode == 0:
            total_bytes = int(sys_mem.stdout.strip())
            if total_bytes > 0:
                mem_total_gb = round(total_bytes / (1024 ** 3), 2)
                vm_out = vm_proc.stdout
                ps_match = re.search(r"page size of (\d+) bytes", vm_out)
                page_size = int(ps_match.group(1)) if ps_match else 0
                pages: dict[str, int] = {}
                for line in vm_out.splitlines():
                    if ":" not in line:
                        continue
                    k, v = line.split(":", 1)
                    num_str = v.strip().rstrip(".")
                    if num_str.isdigit():
                        pages[k.strip()] = int(num_str)
                if page_size > 0 and ("Pages active" in pages or "Pages wired down" in pages):
                    used_pages = (
                        pages.get("Pages active", 0)
                        + pages.get("Pages wired down", 0)
                        + pages.get("Pages occupied by compressor", 0)
                    )
                    used_bytes = min(total_bytes, max(0, used_pages * page_size))
                    mem_used_gb = round(used_bytes / (1024 ** 3), 2)
                    mem_pct = round((used_bytes / total_bytes) * 100.0, 1)
    except Exception:
        pass

    # 本机磁盘空间
    disk_free_gb: float | None = None
    disk_total_gb: float | None = None
    disk_used_pct: float | None = None
    try:
        du = shutil.disk_usage("/")
        if du.total > 0:
            disk_total_gb = round(du.total / (1024 ** 3), 1)
            disk_free_gb = round(min(du.total, max(0, du.free)) / (1024 ** 3), 1)
            disk_used_pct = round(((du.total - min(du.total, max(0, du.free))) / du.total) * 100.0, 1)
    except Exception:
        pass

    nas_info = _probe_nas_disk_with_timeout(2.5)

    # 系统开机连续运行时长
    uptime_seconds: int | None = None
    try:
        bt = subprocess.run(
            ["/usr/sbin/sysctl", "-n", "kern.boottime"],
            capture_output=True,
            text=True,
            env=C_LOCALE_ENV,
            timeout=2,
        )
        if bt.returncode == 0:
            m_sec = re.search(r"sec\s*=\s*(\d+)", bt.stdout)
            if m_sec:
                uptime_seconds = max(0, int(time.time()) - int(m_sec.group(1)))
    except Exception:
        pass

    # Ego Lite 浏览器进程数与 RSS 内存汇总（失败返回 None 而非伪造 0）
    ego_proc_count: int | None = None
    ego_mem_mb: int | None = None
    try:
        ps_ego = subprocess.run(
            ["/bin/ps", "-axo", "rss=,comm="],
            capture_output=True,
            text=True,
            env=C_LOCALE_ENV,
            timeout=3,
        )
        if ps_ego.returncode == 0:
            proc_cnt = 0
            rss_kb_sum = 0
            for raw_line in ps_ego.stdout.splitlines():
                parts = raw_line.strip().split(None, 1)
                if len(parts) != 2 or not parts[0].isdigit():
                    continue
                comm_lower = parts[1].lower()
                if "ego lite" in comm_lower or "ego-browser" in comm_lower:
                    proc_cnt += 1
                    rss_kb_sum += int(parts[0])
            ego_proc_count = proc_cnt
            ego_mem_mb = int(round(rss_kb_sum / 1024.0))
    except Exception:
        pass

    screen_locked = probe_screen_locked()

    return {
        "cpuPercent": cpu_pct,
        "loadAvg1m": la1,
        "loadAvg5m": la5,
        "loadAvg15m": la15,
        "cpuCores": cores,
        "memUsedGb": mem_used_gb,
        "memTotalGb": mem_total_gb,
        "memPercent": mem_pct,
        "diskFreeGb": disk_free_gb,
        "diskTotalGb": disk_total_gb,
        "diskUsedPercent": disk_used_pct,
        **nas_info,
        "uptimeSeconds": uptime_seconds,
        "egoProcessCount": ego_proc_count,
        "egoMemMb": ego_mem_mb,
        **({"screenLocked": screen_locked} if isinstance(screen_locked, bool) else {}),
        "collectedAt": now_iso,
    }


def _detect_local_ssh_tunnel_host() -> str:
    env_host = os.environ.get("VF_TUNNEL_HOST", "").strip()
    if env_host:
        return env_host
    cf_dir = Path.home() / ".cloudflared"
    try:
        if cf_dir.is_dir():
            for yml in sorted(cf_dir.glob("*.yml")):
                txt = yml.read_text(encoding="utf-8", errors="ignore")
                m = re.search(r"hostname:\s*([a-zA-Z0-9._-]+\.[a-zA-Z]{2,})", txt)
                if m and "ssh" in txt.lower():
                    return m.group(1).strip()
    except Exception:
        pass
    return "macmini-ssh.huangbai.top"


_TS_UTUN_HEADER_RE = re.compile(r"^(utun\d+):\s+flags=[0-9a-fA-F]+<([^>]*)>")
_TS_IPV4_CGNAT_RE = re.compile(
    r"\binet\s+(100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})\s+-->"
)
_TS_IPV6_ULA_RE = re.compile(r"\binet6\s+fd7a:115c:a1e0:[0-9a-f:]*", re.I)
_TS_STATE_LABELS = {
    "Stopped": "未连接",
    "NoState": "未连接",
    "NeedsLogin": "未登录",
    "NeedsMachineAuth": "待授权",
    "Starting": "启动中",
}


def _pick_tailscale_ipv4(ips) -> str:
    if not isinstance(ips, list):
        return ""
    for item in ips:
        s = str(item or "").strip()
        if s and "." in s:
            return s
    for item in ips:
        s = str(item or "").strip()
        if s:
            return s
    return ""


def _parse_tailscale_status_json(raw_text: str) -> tuple[str, str]:
    txt = (raw_text or "").strip()
    if not txt:
        return "", ""
    brace_idx = txt.find("{")
    if brace_idx > 0:
        txt = txt[brace_idx:]
    data = json.loads(txt)
    if not isinstance(data, dict):
        return "", ""
    b_state = str(data.get("BackendState") or "").strip()
    ips = data.get("TailscaleIPs")
    if not isinstance(ips, list):
        self_node = data.get("Self")
        if isinstance(self_node, dict):
            ips = self_node.get("TailscaleIPs")
    return b_state, _pick_tailscale_ipv4(ips)


def _extract_utun_tailscale_ipv4(ifconfig_text: str, allow_without_ula: bool = False) -> str:
    if not ifconfig_text:
        return ""
    blocks: list[tuple[set[str], list[str]]] = []
    cur_flags: set[str] | None = None
    cur_lines: list[str] = []
    for line in ifconfig_text.splitlines():
        if line and not line[0].isspace():
            if cur_flags is not None:
                blocks.append((cur_flags, cur_lines))
            m = _TS_UTUN_HEADER_RE.match(line)
            if m:
                cur_flags = {f.strip().upper() for f in m.group(2).split(",") if f.strip()}
                cur_lines = [line]
            else:
                cur_flags = None
                cur_lines = []
        elif cur_flags is not None:
            cur_lines.append(line)
    if cur_flags is not None:
        blocks.append((cur_flags, cur_lines))

    for flags, lines in blocks:
        if "UP" not in flags or "RUNNING" not in flags:
            continue
        body = "\n".join(lines)
        m_v4 = _TS_IPV4_CGNAT_RE.search(body)
        if not m_v4:
            continue
        if _TS_IPV6_ULA_RE.search(body) or allow_without_ula:
            return m_v4.group(1)
    return ""


def probe_tailscale_status(
    *,
    ps_text: str = "",
    socket_path: str = "/var/run/tailscaled.socket",
    ipnport_dir: str = "/Library/Tailscale",
    cli_bins: tuple[str, ...] | None = None,
    exec_cmd_fn=None,
    http_get_fn=None,
    ifconfig_fn=None,
) -> tuple[bool, str, str]:
    """
    多通道探测本机异地组网直连状态，避免命令行守护 tailscaled 与桌面版系统扩展并存（一活一停）
    或应用目录迁移导致的漏检与误报关闭。
    """
    if cli_bins is None:
        candidates = [
            "/opt/homebrew/bin/tailscale",
            "/usr/local/bin/tailscale",
            "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
            str(Path.home() / "Applications/Tailscale.app/Contents/MacOS/Tailscale"),
            str(Path.home() / "Applications_Backup/Tailscale.app/Contents/MacOS/Tailscale"),
        ]
        seen_b: set[str] = set()
        cli_bins = tuple(b for b in candidates if not (b in seen_b or seen_b.add(b)))

    if exec_cmd_fn is None:
        def _default_exec(cmd: list[str], timeout: float = 2.5) -> tuple[int, str]:
            try:
                p = subprocess.run(cmd, capture_output=True, text=True, env=C_LOCALE_ENV, timeout=timeout)
                return p.returncode, p.stdout or ""
            except Exception:
                return -1, ""

        exec_cmd_fn = _default_exec

    if http_get_fn is None:
        def _default_http_get(url: str, headers: dict[str, str], timeout: float = 2.0) -> tuple[int, str]:
            try:
                req = urllib.request.Request(url, headers=headers, method="GET")
                with NO_PROXY_OPENER.open(req, timeout=timeout) as resp:
                    return int(getattr(resp, "status", 200)), resp.read().decode("utf-8", errors="replace")
            except Exception:
                return -1, ""

        http_get_fn = _default_http_get

    if ifconfig_fn is None:
        def _default_ifconfig() -> str:
            rc, out = exec_cmd_fn(["/sbin/ifconfig"], 2.0)
            return out if rc == 0 else ""

        ifconfig_fn = _default_ifconfig

    existing_bins = [b for b in cli_bins if os.path.exists(b)]
    seen_states: list[str] = []
    running_ip = ""
    is_running = False

    # 1) 优先直查 /var/run/tailscaled.socket（防止 CLI 在 macOS 下默认连到已停止的 ipnport 系统扩展）
    if socket_path and os.path.exists(socket_path) and existing_bins:
        for ts_bin in existing_bins:
            rc, out = exec_cmd_fn([ts_bin, f"--socket={socket_path}", "status", "--json"], 2.5)
            if rc == 0 and out.strip():
                try:
                    b_state, ip = _parse_tailscale_status_json(out)
                    if b_state == "Running":
                        is_running = True
                        running_ip = ip
                        break
                    if b_state:
                        seen_states.append(b_state)
                    break
                except Exception:
                    continue

    # 2) 探测桌面版 / 系统扩展 LocalAPI（/Library/Tailscale/ipnport + sameuserproof-ro-<port>）
    if not is_running and ipnport_dir:
        ipnport_link = os.path.join(ipnport_dir, "ipnport")
        if os.path.islink(ipnport_link):
            try:
                port_str = os.readlink(ipnport_link).strip()
                if port_str.isdigit():
                    proof = ""
                    for prefix in ("sameuserproof-ro-", "sameuserproof-"):
                        pf = os.path.join(ipnport_dir, f"{prefix}{port_str}")
                        if os.path.isfile(pf) and os.access(pf, os.R_OK):
                            proof = Path(pf).read_text(encoding="utf-8", errors="ignore").strip()
                            if proof:
                                break
                    headers: dict[str, str] = {}
                    if proof:
                        token = base64.b64encode(f":{proof}".encode("utf-8")).decode("ascii")
                        headers["Authorization"] = f"Basic {token}"
                    st_code, body = http_get_fn(f"http://127.0.0.1:{port_str}/localapi/v0/status", headers, 2.0)
                    if st_code == 200 and body.strip():
                        b_state, ip = _parse_tailscale_status_json(body)
                        if b_state == "Running":
                            is_running = True
                            running_ip = ip
                        elif b_state:
                            seen_states.append(b_state)
            except Exception:
                pass

    # 3) 遍历所有 CLI 默认通道（遇到 Stopped 不提前终止）
    if not is_running:
        for ts_bin in existing_bins:
            rc, out = exec_cmd_fn([ts_bin, "status", "--json"], 2.5)
            if rc != 0 or not out.strip():
                continue
            try:
                b_state, ip = _parse_tailscale_status_json(out)
                if b_state == "Running":
                    is_running = True
                    running_ip = ip
                    break
                if b_state:
                    seen_states.append(b_state)
            except Exception:
                continue

    # 4) 内核 utun 网卡真值校验与 IP 补全
    if not is_running or not running_ip:
        ifconfig_text = ifconfig_fn()
        has_ts_proc = bool(re.search(r"tailscaled|io\.tailscale\.ipn|Tailscale", ps_text or ""))
        allow_no_ula = is_running or (has_ts_proc and not seen_states)
        utun_ip = _extract_utun_tailscale_ipv4(ifconfig_text, allow_without_ula=allow_no_ula)
        if utun_ip:
            is_running = True
            if not running_ip:
                running_ip = utun_ip

    if is_running:
        detail = f"在线 ({running_ip})" if running_ip else "在线"
        return True, running_ip, detail

    for preferred in ("NeedsLogin", "NeedsMachineAuth", "Starting", "Stopped", "NoState"):
        if preferred in seen_states:
            return False, "", _TS_STATE_LABELS[preferred]
    if seen_states:
        first_state = seen_states[0]
        return False, "", _TS_STATE_LABELS.get(first_state, "未连接")
    return False, "", "未连接"


def collect_worker_services() -> list[dict]:
    """采集当前主力/顶班抓取机已配置的后台守护与定时任务实时状态（自适应 Mac mini 与备用顶班机）。"""
    running_labels: set[str] = set()
    exit_by_label: dict[str, int] = {}
    try:
        lctl = subprocess.run(
            ["/bin/launchctl", "list"],
            capture_output=True,
            text=True,
            env=C_LOCALE_ENV,
            timeout=2,
        )
        if lctl.returncode == 0:
            for line in lctl.stdout.splitlines():
                parts = line.split()
                if len(parts) >= 3 and parts[2] != "Label":
                    label = parts[2]
                    if parts[0] != "-":
                        running_labels.add(label)
                    try:
                        exit_by_label[label] = int(parts[1])
                    except ValueError:
                        exit_by_label[label] = 0
    except Exception:
        pass

    ps_text = ""
    try:
        ps_proc = subprocess.run(
            ["/bin/ps", "-axo", "comm="],
            capture_output=True,
            text=True,
            env=C_LOCALE_ENV,
            timeout=2,
        )
        if ps_proc.returncode == 0:
            ps_text = ps_proc.stdout
    except Exception:
        pass

    tunnel_host = _detect_local_ssh_tunnel_host()
    cloudflared_on = ("com.huangbai.cloudflared-ssh" in running_labels) or ("cloudflared" in ps_text)
    keepawake_on = ("com.huangbai.keepawake" in running_labels) or ("caffeinate" in ps_text)
    autoclose_on = "com.huangbai.terminal-autoclose" in running_labels

    # 每日 03:30 外接硬盘总索引同步（Mac mini 配置项；若在笔记本备用机顶班且无此任务，自适应切换为展示电池锁电保护）
    nas_backup_loaded = ("com.huangbai.nas-backup" in exit_by_label) or (
        Path.home() / "Library/LaunchAgents/com.huangbai.nas-backup.plist"
    ).is_file()
    aldente_on = "AlDente" in ps_text
    if nas_backup_loaded:
        nas_backup_exit = exit_by_label.get("com.huangbai.nas-backup", 0)
        nas_backup_detail = "每日 03:30 同步总索引至外接盘"
        try:
            bkp_log = Path.home() / "nas-server/logs/backup_critical.log"
            if bkp_log.is_file():
                tail_bytes = bkp_log.read_bytes()[-4096:].decode("utf-8", errors="ignore")
                dates = re.findall(r"\[(\d{4}-\d{2}-\d{2})\s+\d{2}:\d{2}:\d{2}\]\s+OK:", tail_bytes)
                if dates:
                    nas_backup_detail = f"每日 03:30 · 最近同步 {dates[-1][5:]}"
        except Exception:
            pass
        if nas_backup_exit not in (0, -15):
            storage_or_power_svc = {
                "id": "nas-backup",
                "label": "外接盘索引备份",
                "status": "warning",
                "detail": f"上次执行返回码 {nas_backup_exit}",
            }
        else:
            storage_or_power_svc = {
                "id": "nas-backup",
                "label": "外接盘索引备份",
                "status": "running",
                "detail": nas_backup_detail,
            }
    elif aldente_on or os.path.exists("/Applications/AlDente.app"):
        lim_detail = "运行中"
        try:
            lim_proc = subprocess.run(
                ["/usr/bin/defaults", "read", "com.apphousekitchen.aldente-pro", "chargeVal"],
                capture_output=True,
                text=True,
                env=C_LOCALE_ENV,
                timeout=1.5,
            )
            if lim_proc.returncode == 0 and lim_proc.stdout.strip().isdigit():
                lim_detail = f"锁电 {lim_proc.stdout.strip()}%"
        except Exception:
            pass
        storage_or_power_svc = {
            "id": "aldente",
            "label": "电池锁电保护",
            "status": "running" if aldente_on else "stopped",
            "detail": lim_detail if aldente_on else "未运行",
        }
    else:
        storage_or_power_svc = {
            "id": "nas-backup",
            "label": "外接盘索引备份",
            "status": "stopped",
            "detail": "未配置定时同步",
        }

    # Tailscale 异地组网直连状态（兼容命令行守护与桌面系统扩展双装/迁移）
    ts_running, _ts_ip, ts_detail = probe_tailscale_status(ps_text=ps_text)

    vf_desktop_on = ("向量森林" in ps_text) or ("Orca" in ps_text) or ("orcad" in ps_text)
    vf_desktop_installed = os.path.exists("/Applications/向量森林.app")

    return [
        {
            "id": "vf-worker",
            "label": "向量森林抓片机器人",
            "status": "running",
            "detail": "主力运行中 · 自动抓取与远程扫码",
        },
        {
            "id": "cloudflared-ssh",
            "label": "独立外网通道",
            "status": "running" if cloudflared_on else "stopped",
            "detail": tunnel_host if cloudflared_on else "未运行",
        },
        {
            "id": "keepawake",
            "label": "防休眠守护",
            "status": "running" if keepawake_on else "stopped",
            "detail": "常驻防休眠" if keepawake_on else "未运行",
        },
        {
            "id": "terminal-autoclose",
            "label": "空闲终端清理",
            "status": "running" if autoclose_on else "stopped",
            "detail": "10 分钟无操作自动关窗" if autoclose_on else "未运行",
        },
        storage_or_power_svc,
        {
            "id": "tailscale",
            "label": "异地组网直连",
            "status": "running" if ts_running else "stopped",
            "detail": ts_detail,
        },
        {
            "id": "vf-desktop",
            "label": "向量森林桌面端",
            "status": "running" if vf_desktop_on else ("ready" if vf_desktop_installed else "stopped"),
            "detail": "桌面与后台守护运行中" if vf_desktop_on else ("已安装待命" if vf_desktop_installed else "未运行"),
        },
    ]


def safe_collect_metrics_and_health() -> dict:
    payload: dict = {}
    try:
        payload["systemMetrics"] = collect_system_metrics()
    except Exception as exc:
        log(f"负载采样异常（已跳过）: {exc}")
    try:
        payload["services"] = collect_worker_services()
    except Exception as exc:
        log(f"后台服务巡检异常（已跳过）: {exc}")
    try:
        payload.update(probe_all_accounts_health())
    except Exception as exc:
        log(f"账号状态探测异常（已跳过）: {exc}")
    return payload


def load_state(path: Path) -> dict:
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}


def save_state(path: Path, state: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".{path.name}.{os.getpid()}.{uuid.uuid4().hex[:6]}.tmp"
    try:
        tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(str(tmp), str(path))
    finally:
        tmp.unlink(missing_ok=True)


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, f"安全策略拒绝携密钥请求跟随重定向 ({code})", headers, fp)


def _build_worker_opener(scheme: str) -> urllib.request.OpenerDirector:
    handlers: list[urllib.request.BaseHandler] = [urllib.request.ProxyHandler({}), _NoRedirectHandler()]
    if scheme == "https":
        ca_file = os.environ.get("VF_CA_CERT_FILE", "").strip()
        if ca_file and Path(ca_file).is_file():
            ctx = ssl.create_default_context(cafile=ca_file)
        else:
            ctx = ssl.create_default_context()
        handlers.append(urllib.request.HTTPSHandler(context=ctx))
    return urllib.request.build_opener(*handlers)


def _http_post_json(endpoint: str, api_key: str, body_bytes: bytes, timeout_s: int = 25) -> tuple[int, str]:
    parsed = urllib.parse.urlparse(endpoint)
    if parsed.scheme not in ("http", "https"):
        raise RuntimeError(f"不支持的工作台协议: {parsed.scheme}")
    host_lower = (parsed.hostname or "").strip().lower()
    is_loopback = host_lower in ("127.0.0.1", "localhost", "::1")
    if parsed.scheme != "https" and not is_loopback:
        raise RuntimeError(f"安全策略拦截：非本机回环地址必须使用 HTTPS 加密传输 ({parsed.scheme}://{host_lower})")

    req = urllib.request.Request(
        endpoint,
        data=body_bytes,
        method="POST",
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "X-VF-Automation-Key": api_key,
            "User-Agent": "VF-MacMini-Worker/1.2",
        },
    )
    opener = _build_worker_opener(parsed.scheme)
    try:
        with opener.open(req, timeout=timeout_s) as resp:
            status = getattr(resp, "status", 200) or 200
            text = resp.read().decode("utf-8", errors="replace")
            return int(status), text
    except urllib.error.HTTPError as http_err:
        err_body = ""
        try:
            err_body = http_err.read().decode("utf-8", errors="replace")
        except Exception:
            pass
        return int(http_err.code), err_body


def post_workbench(base_url: str, api_key: str, action: str, payload: dict, timeout_s: int = 25) -> dict:
    """进程内直连请求（不经过系统代理，不在子进程命令行暴露 API Key，严禁将 HTTPS 正式域名自动降级回退到明文 HTTP）。"""
    endpoint = base_url.rstrip("/") + "/api/workbench"
    body_bytes = json.dumps({"action": action, "input": payload}, ensure_ascii=False).encode("utf-8")

    try:
        status_code, raw_body = _http_post_json(endpoint, api_key, body_bytes, timeout_s=timeout_s)
    except Exception as primary_err:
        raise RuntimeError(f"连接工作台失败 ({action}): {sanitize_log_text(primary_err, 180)}") from None

    if status_code >= 400:
        safe_excerpt = sanitize_log_text(raw_body, 180)
        raise RuntimeError(f"HTTP {status_code}: {safe_excerpt}")
    return json.loads(raw_body) if raw_body.strip() else {}


def resolve_ego_browser_bin() -> str:
    found = shutil.which("ego-browser")
    if found:
        return found
    for cand in [Path.home() / ".local" / "bin" / "ego-browser", Path("/usr/local/bin/ego-browser")]:
        if cand.is_file():
            return str(cand)
    return "ego-browser"


def _prepare_ego_slot_cmd(clean_slot: str) -> list[str]:
    ego_bin = resolve_ego_browser_bin()
    if clean_slot == "xhs-backup":
        local_launcher = Path(__file__).resolve().parent / "open_backup_egolite.sh"
        backup_launcher = (
            local_launcher
            if local_launcher.is_file()
            else (Path.home() / "orca/projects/Home/topic-reference-kb/scripts/open_backup_egolite.sh")
        )
        if backup_launcher.is_file():
            proc = subprocess.run(["/bin/bash", str(backup_launcher)], capture_output=True, text=True, timeout=15)
            if proc.returncode != 0:
                raise RuntimeError(f"备用槽浏览器启动脚本失败 (exit {proc.returncode})")
        return [ego_bin, "--ego-server-name=xhs-backup", "nodejs"]
    subprocess.run(["/usr/bin/open", "-a", "Ego Lite"], capture_output=True, timeout=10)
    return [ego_bin, "nodejs"]


_ORIG_SUBPROCESS_RUN = subprocess.run


def _proc_ego_output(proc: subprocess.CompletedProcess) -> str:
    out = getattr(proc, "stdout", "") or ""
    err = getattr(proc, "stderr", "") or ""
    if out and err:
        return out + "\n" + err
    return out or err


def _bring_ego_slot_window_to_front(clean_slot: str) -> None:
    """在真实 Mac mini 上将对应槽位（xhs-backup 或 default）的 Ego Lite 浏览器主窗口置顶显示。"""
    if subprocess.run is not _ORIG_SUBPROCESS_RUN:
        return
    try:
        ps_proc = _ORIG_SUBPROCESS_RUN(
            ["/bin/ps", "-axo", "pid=,command="],
            capture_output=True,
            text=True,
            timeout=3,
        )
        if ps_proc.returncode != 0:
            return
        target_pid: int | None = None
        for raw_line in (ps_proc.stdout or "").splitlines():
            parts = raw_line.strip().split(None, 1)
            if len(parts) != 2 or not parts[0].isdigit():
                continue
            cmd_str = parts[1]
            cmd_low = cmd_str.lower()
            if "--type=" in cmd_low or "crashpad_handler" in cmd_low:
                continue
            if "/contents/macos/ego lite" not in cmd_low:
                continue
            is_backup_proc = "--ego-server-name=xhs-backup" in cmd_str
            if clean_slot == "xhs-backup" and is_backup_proc:
                target_pid = int(parts[0])
                break
            if clean_slot != "xhs-backup" and not is_backup_proc and "--ego-server-name=" not in cmd_str:
                target_pid = int(parts[0])
                break
        if target_pid:
            _ORIG_SUBPROCESS_RUN(
                [
                    "/usr/bin/osascript",
                    "-l",
                    "JavaScript",
                    "-e",
                    f'ObjC.import("AppKit"); const a = $.NSRunningApplication.runningApplicationWithProcessIdentifier({target_pid}); if (!a.isNil()) a.activateWithOptions(3);',
                ],
                capture_output=True,
                text=True,
                timeout=3,
            )
    except Exception:
        pass


def _extract_marker_json(stdout: str, prefix: str) -> dict:
    for line in reversed((stdout or "").splitlines()):
        if line.startswith(prefix):
            raw = line[len(prefix):].strip()
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                return parsed
    raise RuntimeError("浏览器脚本未返回有效执行回执")


def _resolve_platform_login_url(platform: str, clean_slot: str) -> str:
    url = PLATFORM_LOGIN_URLS[platform]
    if platform == "xiaohongshu":
        slot_state = load_xhs_accounts_slots().get(clean_slot)
        if isinstance(slot_state, dict) and slot_state.get("status") in ("blocked", "pending_verify"):
            return "https://www.xiaohongshu.com/search_result?keyword=AI&type=51"
    return url


_ACTIVE_LOGIN_SESSION_BY_SLOT: dict[str, dict[str, str]] = {}
_SEEN_QR_SESSIONS_BY_SLOT: dict[str, OrderedDict[str, bool]] = {}
_SEEN_CAPTURE_CMDS_BY_SLOT: dict[str, OrderedDict[str, bool]] = {}


def _record_active_qr_session(slot_key: str, qr_session_id: str = "", capture_cmd_id: str = "") -> None:
    if not qr_session_id and not capture_cmd_id:
        return
    _ACTIVE_LOGIN_SESSION_BY_SLOT[slot_key] = {
        "qrSessionId": qr_session_id,
        "captureCommandId": capture_cmd_id,
    }
    if qr_session_id:
        s_map = _SEEN_QR_SESSIONS_BY_SLOT.setdefault(slot_key, OrderedDict())
        s_map[qr_session_id] = True
        while len(s_map) > 64:
            s_map.popitem(last=False)
    if capture_cmd_id:
        c_map = _SEEN_CAPTURE_CMDS_BY_SLOT.setdefault(slot_key, OrderedDict())
        c_map[capture_cmd_id] = True
        while len(c_map) > 64:
            c_map.popitem(last=False)


def _matches_active_qr_session(slot_key: str, qr_session_id: str = "", capture_cmd_id: str = "") -> bool:
    """P0-01：扫码核验必须严格匹配本机当前登记的活跃扫码会话与截图指令编号；本机无匹配绑定时一律拒绝执行。"""
    active_sess = _ACTIVE_LOGIN_SESSION_BY_SLOT.get(slot_key)
    if not isinstance(active_sess, dict):
        return False
    act_qrs = str(active_sess.get("qrSessionId") or "")
    act_cid = str(active_sess.get("captureCommandId") or "")
    if not qr_session_id or not capture_cmd_id or not act_qrs or not act_cid:
        return False
    return act_qrs == qr_session_id and act_cid == capture_cmd_id


def _is_allowed_https_url(final_url: str, platform: str) -> bool:
    expected_hosts = PLATFORM_EXPECTED_HOSTS.get(platform, ())
    if not expected_hosts:
        return False
    try:
        parsed = urllib.parse.urlparse((final_url or "").strip())
    except Exception:
        return False
    if parsed.scheme.lower() != "https":
        return False
    host = (parsed.hostname or "").strip().lower().lstrip(".")
    if not host:
        return False
    return any(host == dom or host.endswith("." + dom) for dom in expected_hosts)


def _assert_allowed_https_url(final_url: str, platform: str, scene: str = "页面") -> None:
    if not _is_allowed_https_url(final_url, platform):
        raise RuntimeError(f"{scene}落地站点校验未通过（要求受信任 HTTPS 域名）：{sanitize_log_text(final_url, 100)}")


_GATE_PATH_RE_PY = r"/website-login/|/captcha|/login\b|/accounts/login|/challenge(?:/|$|\?)|/suspended(?:/|$|\?)|/i/flow/login|/account/access|/i/challenges"

_JS_DETECT_PAGE_GATE_FN = r"""const detectPageGateInDom = () => {
  const bodyText = ((document.body && document.body.innerText) || "").slice(0, 2400);
  const dialogText = [...document.querySelectorAll("[role='dialog'], [data-testid='sheetDialog']")].map((d) => (d.innerText || d.getAttribute("aria-label") || "")).join(" ").slice(0, 1200);
  const combinedText = bodyText + " " + dialogText;
  const titleStr = String(document.title || "");
  const pathStr = String(location.pathname || "");
  if (/\/website-login\/|\/captcha|\/login\b|\/accounts\/login|\/challenge(?:\/|$)|\/suspended(?:\/|$)|\/i\/flow\/login|\/account\/access|\/i\/challenges/i.test(pathStr)) return true;
  if (/安全验证|人机验证|身份验证|滑块验证|短信验证|登录验证|Verify|Captcha|Challenge|Suspicious/i.test(titleStr)) return true;
  const isActiveGateNode = (el) => {
    if (!el || /^(?:SCRIPT|STYLE|LINK|META|NOSCRIPT|TEMPLATE)$/i.test(el.tagName || "")) return false;
    if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
    try {
      const st = window.getComputedStyle ? window.getComputedStyle(el) : null;
      if (st && (st.display === "none" || st.visibility === "hidden" || Number(st.opacity || "1") <= 0.02)) return false;
      if (el.getBoundingClientRect) {
        const r = el.getBoundingClientRect();
        if (r.width < 8 || r.height < 8) return false;
      }
    } catch {}
    return true;
  };
  const gateNodes = [...document.querySelectorAll(".login-container, .captcha-container, .captcha_verify_container, #captcha-div, #captcha-verify-image, .secsdk-captcha-wrapper, [class*='secsdk' i], [id*='secsdk' i], [class*='geetest' i], [class*='slider-verify' i], [class*='slide-verify' i], [class*='captcha-slider' i], [class*='captcha_verify' i], [class*='puzzle' i], [id*='captcha' i], [id*='arkose' i], #arkoseFrame, iframe[src*='arkose' i], iframe[src*='challenge' i], iframe[src*='turnstile' i], iframe[src*='hcaptcha' i], iframe[src*='recaptcha' i], [data-e2e='login-modal'], #loginContainer, [role='dialog'] input[type='password'], input[autocomplete='username'], a[href='/login'][data-testid='loginButton']")];
  if (gateNodes.some(isActiveGateNode)) return true;
  const userInputs = [...document.querySelectorAll("input[name='username']")];
  if (userInputs.some(isActiveGateNode) && /log\s*in|sign\s*in|登录/i.test(combinedText)) return true;
  if (/accounts\.google\.com/i.test(location.hostname || "") || /\/ServiceLogin|\/v3\/signin|\/sorry\/index/i.test(location.pathname || "")) return true;
  if (/扫码验证身份|为保护账号安全|请完成安全验证|访问过于频繁|请求太频繁|登录后查看|滑块验证|拖动滑块|拖动完成|向右拖动|完成拼图|拖动下方滑块|点击依次|接收短信验证码|输入短信验证码|手机验证码|获取验证码|短信验证|解锁你的账号|检测到异常活动|登录\s*x\b|登录\s*instagram|请登录以确认您不是机器人|verify you are human|confirm you['’]re not a robot|sign in to confirm you['’]re not a robot|arkose|authenticate your account|suspicious activity|suspicious login|confirm your identity|confirm it['’]s you|enter the code|help us confirm|verify to continue|drag the slider|select 2 objects|fit the puzzle|log in to x\b|sign in to x\b|log in to instagram/i.test(combinedText)) return true;
  return false;
};"""

_JS_DOM_VERIFIED_CONTENT_FN = r"""const checkDomVerifiedContent = (plat) => {
  if (document.readyState === "loading") return false;
  const bodyText = ((document.body && document.body.innerText) || "").trim();
  const hasVisibleLoginBtn = [...document.querySelectorAll("button, a, div[role='button'], span")].some((el) => {
    const t = (el.textContent || "").trim();
    if (!/^(登录|立即登录|扫码登录|Log in|Sign in)$/i.test(t)) return false;
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 0, height: 0 };
    return r.width > 16 && r.height > 12;
  });
  if (hasVisibleLoginBtn) return false;
  if (plat === "xiaohongshu") {
    const hasFeed = document.querySelectorAll(".note-item, section.note-item, .feeds-container a[href*='/explore/']").length > 0;
    const hasUserLink = !!document.querySelector("a[href*='/user/profile/']");
    return Boolean((hasFeed || hasUserLink) && bodyText.length >= 10);
  }
  if (plat === "douyin") {
    const hasFeature = !!document.querySelector("video, [data-e2e='feed-active-video'], [data-e2e='user-info'], [data-e2e='scroll-list'] li, a[href*='/user/self']");
    return Boolean(hasFeature && bodyText.length >= 16);
  }
  if (plat === "bilibili") {
    const hasFeature = !!document.querySelector(".header-avatar-wrap, .bili-avatar, a[href*='space.bilibili.com'], .feed-card, .bili-video-card");
    return Boolean(hasFeature && bodyText.length >= 16);
  }
  if (plat === "x") {
    const hasFeature = !!document.querySelector("[data-testid='AppTabBar_Profile_Link'], [data-testid='SideNav_AccountSwitcher_Button'], article[data-testid='tweet']");
    return Boolean(hasFeature && bodyText.length >= 16);
  }
  if (plat === "tiktok") {
    const hasFeature = !!document.querySelector("[data-e2e='profile-icon'], [data-e2e='nav-profile'], [data-e2e='recommend-list-item-container'], video");
    return Boolean(hasFeature && bodyText.length >= 16);
  }
  if (plat === "instagram") {
    const hasFeature = !!document.querySelector("a[href*='/direct/inbox'], svg[aria-label='New post'], svg[aria-label='新帖子'], article, main img");
    return Boolean(hasFeature && bodyText.length >= 16);
  }
  if (plat === "youtube") {
    if (!/(?:^|\.)youtube\.com$/i.test(location.hostname || "")) return false;
    const ytLoggedIn = Boolean((window.ytcfg && window.ytcfg.data_ && window.ytcfg.data_.LOGGED_IN === true) || document.querySelector("#avatar-btn, ytd-topbar-menu-button-renderer img#img"));
    const hasSignInLink = !!document.querySelector("ytd-masthead a[href*='accounts.google.com/ServiceLogin']");
    return Boolean(ytLoggedIn && !hasSignInLink);
  }
  return bodyText.length >= 40;
};"""

_JS_EXTRACT_ACCOUNT_NICK_FN = r"""const extractAccountNicknameInDom = (plat, expectedSelfUid = "") => {
  const clean = (v) => {
    if (typeof v !== "string") return "";
    const s = v.replace(/[\r\n\t]+/g, " ").trim();
    if (!s || s.length > 48 || /[<>\{\}\[\]]/.test(s) || /https?:\/\//i.test(s)) return "";
    if (/\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{3,}/i.test(s) || /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.test(s) || /\*\*\*REDACTED\*\*\*|\[REDACTED\]|\[已过滤页面HTML\]|\[已脱敏凭据\]|\[已脱敏参数\]/i.test(s)) return "";
    if (/^(?:登录|立即登录|未登录|扫码登录|请登录|个人主页|主页|首页|我的|我|消息|通知|设置|发布|创作中心|创作服务|小红书|抖音|哔哩哔哩|B站|TikTok|Instagram|X|Twitter|Log\s*in|Sign\s*in|Sign\s*up|Profile|Home|Explore|Settings|Notifications|Messages|More|Post)$/i.test(s)) return "";
    return s;
  };
  const isFeedOrContentNode = (el) => Boolean(
    el && el.closest(
      "main, article, [role='main'], [role='feed'], [role='article'], .feeds-container, .note-item, section.note-item, .note-detail-mask, .author-wrapper, .bili-video-card, .feed-card, [class*='feed-card' i], [class*='video-card' i], [class*='search-result' i], [data-testid='tweet'], [data-testid='cellInnerDiv']"
    )
  );
  try {
    if (plat === "xiaohongshu") {
      const rawU = window.__INITIAL_STATE__ && window.__INITIAL_STATE__.user && window.__INITIAL_STATE__.user.userInfo;
      const u = (rawU && (rawU.value || rawU._value || rawU._rawValue)) || rawU;
      // P1-4：先完整核对游客态与 stateUid / navUid / expectedSelfUid 三方身份一致性，存在任何身份冲突立即返回空串，严禁提前返回旧 state 昵称
      if (u && (u.guest === true || u.isLogin === false)) return "";
      const stateUid = String((u && !u.guest && (u.userId || u.user_id || u.redId || u.red_id)) || "").trim();
      const expUid = String(expectedSelfUid || "").trim();
      if (expUid && stateUid && stateUid !== expUid) return "";
      const sideLinks = [
        ...document.querySelectorAll(".side-bar a[href*='/user/profile/'], .sidebar a[href*='/user/profile/'], .left-side-bar a[href*='/user/profile/'], nav a[href*='/user/profile/']")
      ].filter((a) => !isFeedOrContentNode(a));
      const selfNavLink = sideLinks.find((a) => {
        const txt = (a.textContent || "").trim();
        const aria = (a.getAttribute("aria-label") || "").trim();
        return /^(?:我|个人主页|主页|Profile)$/i.test(txt) || /^(?:我|个人主页|主页|Profile)$/i.test(aria);
      });
      let navUid = "";
      if (selfNavLink) {
        let navPath = "";
        try { navPath = new URL(selfNavLink.href, location.origin).pathname; } catch { navPath = String(selfNavLink.getAttribute("href") || ""); }
        const m = navPath.match(/^\/user\/profile\/([A-Za-z0-9_-]{6,64})\/?$/);
        if (m) navUid = m[1];
        if ((stateUid && navUid && navUid !== stateUid) || (expUid && navUid && navUid !== expUid)) return "";
      }
      if (stateUid) {
        const fromState = clean(u.nickname || "");
        if (fromState) return fromState;
      }
      const verifiedSelfUid = String(expUid || stateUid || navUid || "").trim();
      const pathMatch = String(location.pathname || "").match(/^\/user\/profile\/([^/?#]+)\/?$/);
      const pageProfileUid = pathMatch ? pathMatch[1] : "";
      if (verifiedSelfUid && pageProfileUid && pageProfileUid === verifiedSelfUid) {
        const nameEl = [...document.querySelectorAll(".user-info .user-name, .user-nickname, .info .user-name")].find((el) => !el.closest(".feeds-container, .note-item, section.note-item, article"));
        if (nameEl) {
          const t = clean(nameEl.textContent || "");
          if (t) return t;
        }
      }
    } else if (plat === "douyin") {
      const selfImgs = [
        ...document.querySelectorAll("header a[href*='/user/self'] img[alt], nav a[href*='/user/self'] img[alt], #douyin-header a[href*='/user/self'] img[alt], a[href*='/user/self'] img[alt]")
      ].filter((img) => !isFeedOrContentNode(img));
      for (const hdrImg of selfImgs) {
        const rawAlt = (hdrImg.getAttribute("alt") || "").trim();
        if (/(?:的)?头像$/.test(rawAlt)) {
          const t = clean(rawAlt.replace(/(?:的)?头像$/g, ""));
          if (t) return t;
        }
      }
      const selfPanelLinks = [...document.querySelectorAll("a[href*='/user/self']")]
        .filter((a) => !isFeedOrContentNode(a) && !/[?&]showTab=/i.test(a.getAttribute("href") || ""));
      for (const a of selfPanelLinks) {
        const href = String(a.getAttribute("href") || "");
        if (!/personal_panel/i.test(href) && !a.closest("header, nav, #douyin-header")) continue;
        const rawTxt = (a.textContent || "").replace(/\s+/g, " ").trim();
        if (/^(?:我的(?:喜欢|收藏|作品|动态)?\d*|观看历史\d*|稍后再看\d*|个人主页|主页|退出登录|账号管理|保存登录信息)$/i.test(rawTxt)) continue;
        const t = clean(rawTxt);
        if (t) return t;
      }
      const pathStr = String(location.pathname || "");
      const hasSelfProfileAction = Boolean(document.querySelector("a[href*='/user/self'], button") && /编辑资料|保存登录信息/.test(((document.querySelector("[data-e2e='user-info'], [data-e2e='user-detail']") || {}).innerText) || ""));
      if (pathStr.startsWith("/user/self") || hasSelfProfileAction) {
        const h1El = document.querySelector("[data-e2e='user-info'] h1, [data-e2e='user-detail'] h1, h1[data-e2e*='user']");
        if (h1El && !h1El.closest("article, [data-e2e*='feed' i], [data-e2e*='search' i]")) {
          const t = clean(h1El.textContent || "");
          if (t) return t;
        }
        if (pathStr.startsWith("/user/self")) {
          const titleM = String(document.title || "").trim().match(/^(.{1,32})的抖音\s*-\s*抖音$/);
          if (titleM) {
            const t = clean(titleM[1]);
            if (t) return t;
          }
        }
      }
    } else if (plat === "bilibili") {
      const li = window.__INITIAL_STATE__ && window.__INITIAL_STATE__.loginInfo;
      if (li && li.isLogin !== false && clean(li.uname || "")) return clean(li.uname);
      const nickEl = [...document.querySelectorAll(".bili-header .header-entry-mini .nickname-item, .bili-header .nickname-item, #biliMainHeader .nickname-item, header a.header-entry-avatar[title], .bili-header a.header-entry-avatar[title]")].find((el) => !isFeedOrContentNode(el));
      if (nickEl) {
        const t = clean(nickEl.getAttribute("title") || nickEl.textContent || "");
        if (t) return t;
      }
    } else if (plat === "x") {
      const sw = document.querySelector("[data-testid='SideNav_AccountSwitcher_Button']");
      if (sw && !isFeedOrContentNode(sw)) {
        const handleMatch = (sw.innerText || "").match(/@([A-Za-z0-9_]{1,30})/);
        if (handleMatch) return "@" + handleMatch[1];
        const firstLine = clean(((sw.innerText || "").split("\n")[0]) || "");
        if (firstLine) return firstLine;
      }
      const prof = document.querySelector("header a[data-testid='AppTabBar_Profile_Link'][href^='/'], nav a[data-testid='AppTabBar_Profile_Link'][href^='/']");
      if (prof && !isFeedOrContentNode(prof)) {
        const seg = (prof.getAttribute("href") || "").replace(/^\/+|\/+$/g, "").split("/")[0];
        if (seg && !/^(?:home|explore|notifications|messages|settings|i|login|compose|search)$/i.test(seg)) return "@" + seg;
      }
    } else if (plat === "tiktok") {
      const scope = window.__UNIVERSAL_DATA_FOR_REHYDRATION__ && window.__UNIVERSAL_DATA_FOR_REHYDRATION__.__DEFAULT_SCOPE__;
      const u = scope && scope["webapp.app-context"] && scope["webapp.app-context"].user;
      if (u) {
        if (clean(u.nickname || "")) return clean(u.nickname);
        if (clean(u.uniqueId || "")) return "@" + clean(u.uniqueId);
      }
      const navProf = document.querySelector("a[data-e2e='nav-profile'][href*='/@']");
      if (navProf && !isFeedOrContentNode(navProf)) {
        const m = (navProf.getAttribute("href") || "").match(/\/@([A-Za-z0-9._-]{1,36})/);
        if (m) return "@" + m[1];
      }
    } else if (plat === "instagram") {
      const IG_RESERVED = /^(?:explore|reels|direct|accounts|stories|p|tv|challenge|login|legal|about|developer)$/i;
      const candidateAnchors = [...document.querySelectorAll("a[href^='/']")]
        .filter((a) => !isFeedOrContentNode(a) && !a.closest("[role='dialog'], footer"));
      const isInIgSidebarShell = (el) => {
        if (el.closest("nav, [role='navigation']")) return true;
        let p = el.parentElement;
        for (let depth = 0; depth < 6 && p && p !== document.body; depth++, p = p.parentElement) {
          if (p.querySelector("main, article, [role='main'], [role='feed'], [role='article']")) return false;
          if (p.querySelector("a[href='/explore/'], a[href='/reels/'], a[href*='/direct/inbox']")) return true;
        }
        return false;
      };
      const labeledMatches = [];
      const avatarMatches = [];
      for (const a of candidateAnchors) {
        const href = (a.getAttribute("href") || "").trim();
        const m = href.match(/^\/([A-Za-z0-9._]{1,32})\/?$/);
        if (!m || IG_RESERVED.test(m[1])) continue;
        const handle = m[1];
        const inExplicitNav = Boolean(a.closest("nav, [role='navigation']"));
        const inSidebar = inExplicitNav || isInIgSidebarShell(a);
        const rawTxt = (a.textContent || "").replace(/\s+/g, " ").trim();
        const ariaTxt = (a.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
        const hasExactSelfLabel = /^(?:个人主页(?:\s*个人主页)?|主页(?:\s*主页)?|Profile(?:\s*Profile)?)$/i.test(rawTxt) || /^(?:个人主页|主页|Profile)(?:\b|$)/i.test(ariaTxt);
        const hasSelfLabel = hasExactSelfLabel || (inSidebar && /(?:个人主页|主页|\bProfile\b)/i.test(rawTxt + " " + ariaTxt));
        const hasAvatarImg = Boolean(a.querySelector("img[alt*='头像'], img[alt*='profile picture' i], img[alt*='profile photo' i]"));
        if (hasSelfLabel) labeledMatches.push(handle);
        else if (inSidebar && hasAvatarImg) avatarMatches.push(handle);
      }
      const uniqLabeled = [...new Set(labeledMatches)];
      if (uniqLabeled.length === 1) return "@" + uniqLabeled[0];
      const uniqAvatar = [...new Set(avatarMatches)];
      if (uniqLabeled.length === 0 && uniqAvatar.length === 1) return "@" + uniqAvatar[0];
    } else if (plat === "youtube") {
      if (!/(?:^|\.)youtube\.com$/i.test(location.hostname || "")) return "";
      const handleLinks = [...document.querySelectorAll("ytd-account-settings a[href^='/@'], ytd-channel-options-renderer a[href^='/@'], ytd-active-account-header-renderer #channel-handle")];
      for (const el of handleLinks) {
        const href = String(el.getAttribute("href") || "");
        const hm = href.match(/^\/@([A-Za-z0-9._-]{2,40})/);
        if (hm) return "@" + hm[1];
        const txt = clean(el.textContent || "");
        if (txt.startsWith("@")) return txt;
      }
      const acctNameEl = document.querySelector("ytd-account-settings #name, ytd-channel-options-renderer #name, ytd-active-account-header-renderer #account-name");
      if (acctNameEl) {
        const t = clean(acctNameEl.textContent || "");
        if (t) return t;
      }
      try {
        const rawInit = JSON.stringify((window.ytInitialData && window.ytInitialData.topbar) || {});
        const hm = rawInit.match(/"canonicalBaseUrl":"\/@([A-Za-z0-9._-]{2,40})"/);
        if (hm) return "@" + hm[1];
      } catch {}
    }
  } catch {}
  return "";
};"""


def open_platform_on_macmini(platform: str, slot: str) -> dict:
    """使用本地固定白名单网址在对应隔离槽位打开目标平台并严格按解析后的 HTTPS 主机名校验落地站点；若实时确认已处于有效登录态则同步自动解除挂起。"""
    if platform not in PLATFORM_LOGIN_URLS:
        raise RuntimeError(f"不支持的目标平台: {platform}")
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    url = _resolve_platform_login_url(platform, clean_slot)

    with browser_operation_lock(blocking=False) as locked:
        if not locked:
            raise RuntimeError("当前 Mac mini 正在执行抓取或浏览器维护操作，请稍后再试")
        cmd = _prepare_ego_slot_cmd(clean_slot)
        space_name = f"vf-login-{platform}-{clean_slot}"
        allowed_hosts = list(PLATFORM_EXPECTED_HOSTS.get(platform, ()))

        js_script = f"""
const NAME = {json.dumps(space_name)};
const PLAT = {json.dumps(platform)};
const URL_TARGET = {json.dumps(url)};
const ALLOWED_HOSTS = {json.dumps(allowed_hosts)};
const isAllowedHttpsUrl = (rawUrl) => {{
  try {{
    const u = new URL(String(rawUrl || ""));
    if (u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase().replace(/^\\.+/, "");
    return ALLOWED_HOSTS.some((d) => h === d || h.endsWith("." + d));
  }} catch {{
    return false;
  }}
}};
const spaces = await listTaskSpaces();
const entry = spaces.find((s) => s.name === NAME);
const spaceRef = entry && typeof entry.id === "number" ? entry.id : NAME;
const task = !entry
  ? await createTaskSpace(NAME)
  : entry.ownership === "user"
    ? await claimTaskSpace(spaceRef)
    : entry.ownership === "agentDelegatedToUser"
      ? await takeOverTaskSpace(spaceRef)
      : await useTaskSpace(spaceRef);
const tabs = await task.tabs();
const ownedTab = tabs.find((t) => t.label && t.openedBy !== "unknown") || tabs.find((t) => t.label);
const page = ownedTab ? task.page(ownedTab.label) : (tabs.length === 0 ? task.page("p1") : await task.newPage());
const keepLabel = page.label || (ownedTab && ownedTab.label) || "p1";
const existingUrl = ownedTab ? (await page.url()) : "";
if (PLAT === "xiaohongshu" && isAllowedHttpsUrl(existingUrl) && /\\/website-login\\/captcha/i.test(existingUrl)) {{
  await page.evaluate(() => {{
    const bodyTxt = (document.body && document.body.innerText) || "";
    if (!/请求太频繁/.test(bodyTxt) && (/已失效|已过期|点击二维码区域刷新|点击刷新/.test(bodyTxt) || !!document.querySelector(".refresh-container"))) {{
      const btn = [...document.querySelectorAll(".refresh-container .btn, button, div, span")].find((b) => (b.textContent || "").trim() === "刷新");
      if (btn) {{
        btn.click();
      }} else {{
        const qc = document.querySelector(".qrcode-container, img.qrcode-img");
        if (qc) {{
          const r = qc.getBoundingClientRect();
          const topEl = document.elementFromPoint(Math.floor(r.left + r.width / 2), Math.floor(r.top + r.height / 2));
          (topEl || qc).click();
        }}
      }}
    }}
  }}).catch(() => {{}});
  await new Promise((r) => setTimeout(r, 1200));
}} else {{
  await page.goto(URL_TARGET);
  await new Promise((r) => setTimeout(r, 1400));
  if (PLAT === "xiaohongshu" && /\\/search_result/i.test(await page.url())) {{
    for (let wIdx = 0; wIdx < 6; wIdx++) {{
      const curU = await page.url();
      if (/\\/website-login\\/|\\/captcha|\\/login\\b/i.test(curU)) break;
      const settled = await page.evaluate(() => {{
        const bt = ((document.body && document.body.innerText) || "").slice(0, 900);
        if (/安全验证/.test(document.title || "") || !!document.querySelector(".login-container, .captcha-container, #captcha-div") || /扫码验证身份|为保护账号安全|请完成安全验证|登录后查看/i.test(bt)) {{
          return true;
        }}
        return document.querySelectorAll(".note-item, section.note-item, .feeds-container a[href*='/explore/']").length > 0;
      }}).catch(() => false);
      if (settled) break;
      await new Promise((r) => setTimeout(r, 400));
    }}
  }}
}}
try {{ await page.cdp("Page.bringToFront"); }} catch {{}}
const initialUrl = await page.url();
if (!isAllowedHttpsUrl(initialUrl)) {{
  await task.finish({{ keep: [] }});
  console.log("VF_OPEN_RESULT:" + JSON.stringify({{ label: keepLabel, finalUrl: initialUrl, untrustedUrl: true, midNavigationAborted: false, onGate: true, domVerifiedContent: false, cookieOk: false, cdpCookieDenied: false }}));
}} else {{
  const openToken = "vf_open_" + Math.random().toString(36).slice(2) + "_" + Date.now();
  let openCheck = {{ onGate: true, domVerifiedContent: false, href: initialUrl, accountName: "", evalError: true }};
  try {{
    openCheck = await page.evaluate(({{ tok, plat }}) => {{
      window.__vfOpenGuardToken = tok;
      {_JS_DETECT_PAGE_GATE_FN}
      {_JS_DOM_VERIFIED_CONTENT_FN}
      {_JS_EXTRACT_ACCOUNT_NICK_FN}
      const onGate = Boolean(detectPageGateInDom());
      const domVerifiedContent = !onGate && Boolean(checkDomVerifiedContent(plat));
      const accountName = !onGate ? extractAccountNicknameInDom(plat) : "";
      return {{ onGate, domVerifiedContent, href: String(location.href || ""), accountName, evalError: false }};
    }}, {{ tok: openToken, plat: PLAT }});
  }} catch {{
    openCheck = {{ onGate: true, domVerifiedContent: false, href: initialUrl, accountName: "", evalError: true }};
  }}
  if (!openCheck.evalError && !openCheck.onGate && openCheck.domVerifiedContent && !openCheck.accountName) {{
    await new Promise((r) => setTimeout(r, 1100));
    try {{
      const retryNick = await page.evaluate(({{ tok, plat }}) => {{
        {_JS_DETECT_PAGE_GATE_FN}
        {_JS_EXTRACT_ACCOUNT_NICK_FN}
        if (window.__vfOpenGuardToken !== tok || detectPageGateInDom()) return "";
        return extractAccountNicknameInDom(plat) || "";
      }}, {{ tok: openToken, plat: PLAT }});
      if (retryNick) openCheck.accountName = retryNick;
    }} catch {{}}
  }}
  const evalHref = String((openCheck && openCheck.href) || initialUrl);
  let ckRes = null;
  let cdpCookieDenied = false;
  let cookieOk = false;
  let midNavigationAborted = false;
  let finalUrl = evalHref;
  if (!openCheck.evalError && !openCheck.onGate && openCheck.domVerifiedContent && isAllowedHttpsUrl(evalHref) && evalHref === initialUrl) {{
    try {{
      ckRes = await page.cdp("Network.getCookies");
    }} catch {{
      cdpCookieDenied = true;
    }}
    const postUrl = await page.url();
    let postDoc = {{ href: postUrl, same: false, onGate: true, domVerifiedContent: false }};
    if (isAllowedHttpsUrl(postUrl)) {{
      try {{
        postDoc = await page.evaluate(({{ tok, plat }}) => {{
          {_JS_DETECT_PAGE_GATE_FN}
          {_JS_DOM_VERIFIED_CONTENT_FN}
          const onGate = Boolean(detectPageGateInDom());
          return {{
            href: String(location.href || ""),
            same: window.__vfOpenGuardToken === tok,
            onGate,
            domVerifiedContent: !onGate && Boolean(checkDomVerifiedContent(plat)),
          }};
        }}, {{ tok: openToken, plat: PLAT }});
      }} catch {{
        postDoc = {{ href: await page.url(), same: false, onGate: true, domVerifiedContent: false }};
      }}
    }}
    finalUrl = String((postDoc && postDoc.href) || postUrl);
    const sameDocOk = Boolean(
      isAllowedHttpsUrl(postUrl) &&
      isAllowedHttpsUrl(finalUrl) &&
      postUrl === initialUrl &&
      finalUrl === evalHref &&
      postDoc.same &&
      !postDoc.onGate &&
      postDoc.domVerifiedContent
    );
    if (!sameDocOk) {{
      midNavigationAborted = true;
      openCheck.onGate = Boolean(postDoc.onGate || !isAllowedHttpsUrl(finalUrl));
      openCheck.domVerifiedContent = false;
    }} else if (!cdpCookieDenied && ckRes && Array.isArray(ckRes.cookies)) {{
      const nowSec = Date.now() / 1000;
      const activeCookies = ckRes.cookies.filter((c) => !c.expires || c.expires <= 0 || c.expires > nowSec);
      const hostMatches = (rawDom, target) => {{
        const clean = String(rawDom || "").trim().toLowerCase().replace(/^\\.+/, "");
        return clean === target || clean.endsWith("." + target);
      }};
      const namesFor = (domainSub) => new Set(activeCookies.filter((c) => hostMatches(c.domain, domainSub)).map((c) => c.name));
      if (PLAT === "xiaohongshu") cookieOk = namesFor("xiaohongshu.com").has("web_session");
      else if (PLAT === "douyin") {{
        const s = namesFor("douyin.com");
        cookieOk = s.has("sessionid") || s.has("sessionid_ss") || s.has("sid_tt") || s.has("uid_tt");
      }} else if (PLAT === "bilibili") {{
        const s = namesFor("bilibili.com");
        cookieOk = s.has("SESSDATA") || s.has("DedeUserID");
      }} else if (PLAT === "x") {{
        const s = new Set([...namesFor("x.com"), ...namesFor("twitter.com")]);
        cookieOk = s.has("auth_token") && s.has("ct0");
      }} else if (PLAT === "tiktok") {{
        const s = namesFor("tiktok.com");
        cookieOk = s.has("sessionid") || s.has("sessionid_ss") || s.has("sid_tt");
      }} else if (PLAT === "instagram") {{
        const s = namesFor("instagram.com");
        cookieOk = s.has("sessionid") && (s.has("ds_user_id") || s.has("csrftoken"));
      }} else if (PLAT === "youtube") {{
        const s = namesFor("youtube.com");
        cookieOk = (s.has("SAPISID") && s.has("SID")) || (s.has("__Secure-3PAPISID") && s.has("__Secure-3PSID")) || (s.has("__Secure-1PAPISID") && s.has("__Secure-1PSID"));
      }}
    }}
  }} else {{
    finalUrl = await page.url();
    if (finalUrl !== initialUrl) midNavigationAborted = true;
  }}
  const keepList = ownedTab && ownedTab.openedBy === "unknown" ? [] : [keepLabel];
  if (!isAllowedHttpsUrl(finalUrl)) {{
    await task.finish({{ keep: [] }});
    console.log("VF_OPEN_RESULT:" + JSON.stringify({{ label: keepLabel, finalUrl, untrustedUrl: true, midNavigationAborted: true, onGate: true, domVerifiedContent: false, cookieOk: false, cdpCookieDenied: false, accountName: "" }}));
  }} else {{
    await task.finish({{ keep: keepList }});
    console.log("VF_OPEN_RESULT:" + JSON.stringify({{
      label: keepLabel,
      finalUrl,
      untrustedUrl: false,
      midNavigationAborted,
      onGate: Boolean(!openCheck || openCheck.onGate),
      domVerifiedContent: Boolean(openCheck && openCheck.domVerifiedContent && !midNavigationAborted),
      cookieOk: Boolean(cookieOk && !midNavigationAborted),
      cdpCookieDenied: Boolean(cdpCookieDenied && !midNavigationAborted && openCheck && !openCheck.onGate && openCheck.domVerifiedContent),
      accountName: !midNavigationAborted ? String((openCheck && openCheck.accountName) || "") : "",
    }}));
  }}
}}
"""
        proc = subprocess.run(cmd, input=js_script, capture_output=True, text=True, encoding="utf-8", timeout=45)
        if proc.returncode != 0:
            err_tail = ((_proc_ego_output(proc)).strip().splitlines()[-1:] or [f"exit {proc.returncode}"])[0]
            raise RuntimeError(f"拉起浏览器失败：{sanitize_log_text(err_tail, 160)}")

        receipt = _extract_marker_json(_proc_ego_output(proc), "VF_OPEN_RESULT:")
        final_url = str(receipt.get("finalUrl") or "")
        _assert_allowed_https_url(final_url, platform, "浏览器")
        _bring_ego_slot_window_to_front(clean_slot)

        already_logged_in = False
        discovered_nick = sanitize_account_nickname(receipt.get("accountName"))
        if (
            receipt.get("onGate") is False
            and receipt.get("domVerifiedContent") is True
            and not receipt.get("midNavigationAborted")
            and not receipt.get("untrustedUrl")
            and not re.search(_GATE_PATH_RE_PY, final_url, re.IGNORECASE)
        ):
            has_valid_session = bool(receipt.get("cookieOk") is True) or (
                receipt.get("cdpCookieDenied") is True
                and _check_slot_cookie_presence(clean_slot).get(platform) is True
            )
            if has_valid_session:
                already_logged_in = True
                clear_local_blocked_account_state(platform, clean_slot, account_name=discovered_nick)
            elif discovered_nick:
                save_local_account_nickname(platform, clean_slot, discovered_nick)

    slot_label = "备用槽 (xhs-backup)" if clean_slot == "xhs-backup" else "默认槽 (default)"
    screen_locked = probe_screen_locked() is True
    if already_logged_in:
        return {
            "alreadyLoggedIn": True,
            "screenLocked": screen_locked,
            "finalUrl": final_url,
            **({"accountName": discovered_nick, "accountNameSlot": clean_slot} if discovered_nick else {}),
            "summary": f"已在 Mac mini 后台打开 {slot_label} 的 {platform} 页面，实时确认当前已正常登录无需解锁扫码，已自动恢复绿灯",
        }
    if screen_locked:
        return {
            "alreadyLoggedIn": False,
            "screenLocked": True,
            "finalUrl": final_url,
            "summary": f"Mac mini 当前处于锁屏状态：已在后台备好 {slot_label} 的 {platform} 窗口，请用 ToDesk/远程桌面或现场解锁屏幕后查看（纯扫码可直接点「隔空扫码」）",
        }
    return {
        "alreadyLoggedIn": False,
        "screenLocked": False,
        "finalUrl": final_url,
        "summary": f"已在 Mac mini 前置打开 {slot_label} 的 {platform} 窗口，可直接在屏幕扫码或验证",
    }


def capture_platform_login_qr(platform: str, slot: str, qr_session_id: str = "", capture_cmd_id: str = "") -> dict:
    """全程纯内存 CDP 截图（0 临时文件落盘），在点击、读会话与截图前先在页面内核验受信任 HTTPS 主机，严格区分有效可见二维码与滑块/普通画布，禁止无裁剪整页回退。"""
    if platform not in PLATFORM_LOGIN_URLS:
        raise RuntimeError(f"不支持的目标平台: {platform}")
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    url = _resolve_platform_login_url(platform, clean_slot)
    slot_key = f"{platform}:{clean_slot}"
    allowed_hosts = list(PLATFORM_EXPECTED_HOSTS.get(platform, ()))

    with browser_operation_lock(blocking=False) as locked:
        if not locked:
            raise RuntimeError("当前 Mac mini 正在执行抓取或浏览器维护操作，请稍后再试")
        _record_active_qr_session(slot_key, qr_session_id, capture_cmd_id)
        cmd = _prepare_ego_slot_cmd(clean_slot)
        space_name = f"vf-login-{platform}-{clean_slot}"

        js_script = f"""
const NAME = {json.dumps(space_name)};
const PLAT = {json.dumps(platform)};
const URL_TARGET = {json.dumps(url)};
const SOFT_LIMIT = {SOFT_QR_DATA_URL_CHARS};
const ALLOWED_HOSTS = {json.dumps(allowed_hosts)};
const isAllowedHttpsUrl = (rawUrl) => {{
  try {{
    const u = new URL(String(rawUrl || ""));
    if (u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase().replace(/^\\.+/, "");
    return ALLOWED_HOSTS.some((d) => h === d || h.endsWith("." + d));
  }} catch {{
    return false;
  }}
}};

const spaces = await listTaskSpaces();
const entry = spaces.find((s) => s.name === NAME);
const spaceRef = entry && typeof entry.id === "number" ? entry.id : NAME;
const task = !entry
  ? await createTaskSpace(NAME)
  : entry.ownership === "user"
    ? await claimTaskSpace(spaceRef)
    : entry.ownership === "agentDelegatedToUser"
      ? await takeOverTaskSpace(spaceRef)
      : await useTaskSpace(spaceRef);
const tabs = await task.tabs();
const ownedTab = tabs.find((t) => t.label && t.openedBy !== "unknown") || tabs.find((t) => t.label);
const page = ownedTab ? task.page(ownedTab.label) : (tabs.length === 0 ? task.page("p1") : await task.newPage());
const keepLabel = page.label || (ownedTab && ownedTab.label) || "p1";
const keepListForUser = ownedTab && ownedTab.openedBy === "unknown" ? [] : [keepLabel];

const existingUrl = ownedTab ? (await page.url()) : "";
if (PLAT === "xiaohongshu" && isAllowedHttpsUrl(existingUrl) && /\\/website-login\\/captcha/i.test(existingUrl)) {{
  const clickedRefresh = await page.evaluate(() => {{
    const bodyTxt = (document.body && document.body.innerText) || "";
    const qrImg = document.querySelector("img.qrcode-img, .qrcode-container img, img[src*='qrcode' i]");
    const isExpired = /已过期|已失效|点击二维码区域刷新|点击刷新/.test(bodyTxt) || !!document.querySelector(".refresh-container");
    if (qrImg && qrImg.complete && Number(qrImg.naturalWidth || 0) >= 64 && !isExpired) {{
      const r = qrImg.getBoundingClientRect();
      const topEl = document.elementFromPoint(Math.floor(r.left + r.width / 2), Math.floor(r.top + r.height / 2));
      if (!topEl || topEl === qrImg || qrImg.contains(topEl)) {{
        return false;
      }}
    }}
    const btn = [...document.querySelectorAll(".refresh-container .btn, button, div, span")].find((b) => (b.textContent || "").trim() === "刷新");
    if (btn) {{
      btn.click();
      return true;
    }}
    const qc = document.querySelector(".qrcode-container, img.qrcode-img");
    if (qc) {{
      const r = qc.getBoundingClientRect();
      const topEl = document.elementFromPoint(Math.floor(r.left + r.width / 2), Math.floor(r.top + r.height / 2));
      (topEl || qc).click();
      return true;
    }}
    return false;
  }}).catch(() => false);
  if (clickedRefresh) {{
    await new Promise((r) => setTimeout(r, 1200));
  }}
}} else {{
  await page.goto(URL_TARGET);
  await new Promise((r) => setTimeout(r, 1200));
  if (PLAT === "xiaohongshu" && /\\/search_result/i.test(await page.url())) {{
    for (let wIdx = 0; wIdx < 7; wIdx++) {{
      const curU = await page.url();
      if (/\\/website-login\\/captcha|\\/login/i.test(curU)) break;
      const settled = await page.evaluate(() => {{
        const bt = ((document.body && document.body.innerText) || "").slice(0, 900);
        if (/安全验证/.test(document.title || "") || !!document.querySelector(".login-container, .captcha-container, #captcha-div") || /扫码验证身份|为保护账号安全|请完成安全验证|登录后查看/i.test(bt)) {{
          return true;
        }}
        return document.querySelectorAll(".note-item, section.note-item, .feeds-container a[href*='/explore/']").length > 0;
      }}).catch(() => false);
      if (settled) break;
      await new Promise((r) => setTimeout(r, 400));
    }}
  }}
}}

const initialUrl = await page.url();
if (!isAllowedHttpsUrl(initialUrl)) {{
  await task.finish({{ keep: [] }});
  console.log("VF_QR_RESULT:" + JSON.stringify({{ finalUrl: initialUrl, untrustedUrl: true, alreadyLoggedIn: false, hasQrCandidate: false }}));
}} else {{
  // P0-05：从首次页面探测起即写入一次性文档标识，并在首次读取会话前后复核同源受信任地址、同一文档标识与国内外六平台统一验证/滑块/挑战拦截规则（严格单参数 page.evaluate，禁止 eval）
  const initToken = "vf_init_" + Math.random().toString(36).slice(2) + "_" + Date.now();
  let gateCheck = {{ href: initialUrl, onGate: true, evalError: false, domVerifiedContent: false, accountName: "" }};
  try {{
    gateCheck = await page.evaluate(({{ tok, plat }}) => {{
      window.__vfInitGuardToken = tok;
      {_JS_DETECT_PAGE_GATE_FN}
      {_JS_DOM_VERIFIED_CONTENT_FN}
      {_JS_EXTRACT_ACCOUNT_NICK_FN}
      const onGate = Boolean(detectPageGateInDom());
      const domVerifiedContent = !onGate && Boolean(checkDomVerifiedContent(plat));
      const accountName = !onGate ? extractAccountNicknameInDom(plat) : "";
      return {{ href: String(location.href || ""), onGate, evalError: false, domVerifiedContent, accountName }};
    }}, {{ tok: initToken, plat: PLAT }});
  }} catch (e) {{
    gateCheck = {{ href: await page.url(), onGate: true, evalError: true, domVerifiedContent: false, accountName: "" }};
  }}

  const preInitHref = String((gateCheck && gateCheck.href) || initialUrl);
  let cookieLoggedIn = false;
  let cdpCookieDenied = false;
  let postGateVerified = false;
  let initUntrustedAbort = !isAllowedHttpsUrl(preInitHref);
  let initFinalUrl = preInitHref;

  if (!initUntrustedAbort && !gateCheck.evalError && !gateCheck.onGate && gateCheck.domVerifiedContent && preInitHref === initialUrl) {{
    const preCkUrl = await page.url();
    if (!isAllowedHttpsUrl(preCkUrl)) {{
      initUntrustedAbort = true;
      initFinalUrl = preCkUrl;
    }} else if (preCkUrl === initialUrl) {{
      let ckRes = null;
      try {{
        ckRes = await page.cdp("Network.getCookies");
      }} catch (ckErr) {{
        cdpCookieDenied = true;
      }}
      const postCkUrl = await page.url();
      let postGate = {{ href: postCkUrl, same: false, onGate: true, evalError: true, domVerifiedContent: false }};
      if (isAllowedHttpsUrl(postCkUrl)) {{
        try {{
          postGate = await page.evaluate(({{ tok, plat }}) => {{
            {_JS_DETECT_PAGE_GATE_FN}
            {_JS_DOM_VERIFIED_CONTENT_FN}
            const onGate = Boolean(detectPageGateInDom());
            return {{
              href: String(location.href || ""),
              same: window.__vfInitGuardToken === tok,
              onGate,
              evalError: false,
              domVerifiedContent: !onGate && Boolean(checkDomVerifiedContent(plat)),
            }};
          }}, {{ tok: initToken, plat: PLAT }});
        }} catch {{
          postGate = {{ href: await page.url(), same: false, onGate: true, evalError: true, domVerifiedContent: false }};
        }}
      }}
      const postHref = String((postGate && postGate.href) || postCkUrl);
      initFinalUrl = postHref;
      const postGateOk = !postGate.evalError && postCkUrl === initialUrl && postHref === preInitHref && postGate.same && !postGate.onGate && postGate.domVerifiedContent;
      if (!isAllowedHttpsUrl(postCkUrl) || !isAllowedHttpsUrl(postHref)) {{
        initUntrustedAbort = true;
      }} else if (postGateOk) {{
        postGateVerified = true;
        if (!cdpCookieDenied) {{
          const nowSec = Date.now() / 1000;
          const activeCookies = (ckRes && Array.isArray(ckRes.cookies) ? ckRes.cookies : [])
            .filter((c) => !c.expires || c.expires <= 0 || c.expires > nowSec);
          const hostMatches = (rawDom, target) => {{
            const clean = String(rawDom || "").trim().toLowerCase().replace(/^\\.+/, "");
            return clean === target || clean.endsWith("." + target);
          }};
          const namesFor = (domainSub) => new Set(activeCookies.filter((c) => hostMatches(c.domain, domainSub)).map((c) => c.name));
          if (PLAT === "xiaohongshu") cookieLoggedIn = namesFor("xiaohongshu.com").has("web_session");
          else if (PLAT === "douyin") {{
            const s = namesFor("douyin.com");
            cookieLoggedIn = s.has("sessionid") || s.has("sessionid_ss") || s.has("sid_tt") || s.has("uid_tt");
          }} else if (PLAT === "bilibili") {{
            const s = namesFor("bilibili.com");
            cookieLoggedIn = s.has("SESSDATA") || s.has("DedeUserID");
          }} else if (PLAT === "x") {{
            const s = new Set([...namesFor("x.com"), ...namesFor("twitter.com")]);
            cookieLoggedIn = s.has("auth_token") && s.has("ct0");
          }} else if (PLAT === "tiktok") {{
            const s = namesFor("tiktok.com");
            cookieLoggedIn = s.has("sessionid") || s.has("sessionid_ss") || s.has("sid_tt");
          }} else if (PLAT === "instagram") {{
            const s = namesFor("instagram.com");
            cookieLoggedIn = s.has("sessionid") && (s.has("ds_user_id") || s.has("csrftoken"));
          }} else if (PLAT === "youtube") {{
            const s = namesFor("youtube.com");
            cookieLoggedIn = (s.has("SAPISID") && s.has("SID")) || (s.has("__Secure-3PAPISID") && s.has("__Secure-3PSID")) || (s.has("__Secure-1PAPISID") && s.has("__Secure-1PSID"));
          }}
        }}
      }}
    }}
  }}

  const preBranchUrl = initUntrustedAbort ? initFinalUrl : await page.url();
  if (initUntrustedAbort || !isAllowedHttpsUrl(preBranchUrl)) {{
    await task.finish({{ keep: [] }});
    console.log("VF_QR_RESULT:" + JSON.stringify({{ finalUrl: preBranchUrl, untrustedUrl: true, alreadyLoggedIn: false, hasQrCandidate: false }}));
  }} else if (cookieLoggedIn && postGateVerified && preBranchUrl === initialUrl) {{
    await task.finish({{ keep: [] }});
    console.log("VF_QR_RESULT:" + JSON.stringify({{ finalUrl: initFinalUrl, alreadyLoggedIn: true, accountName: String((gateCheck && gateCheck.accountName) || "") }}));
  }} else if (cdpCookieDenied && postGateVerified && preBranchUrl === initialUrl) {{
    console.log("VF_QR_RESULT:" + JSON.stringify({{ finalUrl: initFinalUrl, alreadyLoggedIn: false, cdpCookieDenied: true, domVerifiedContent: true, hasQrCandidate: false, accountName: String((gateCheck && gateCheck.accountName) || "") }}));
    await task.finish({{ keep: keepListForUser }});
  }} else {{
    if (!gateCheck.onGate) {{
      await page.evaluate(() => {{
        const triggers = [...document.querySelectorAll("button, a, div[role='button'], span")];
        const loginBtn = triggers.find((el) => {{
          const t = (el.textContent || "").trim();
          const r = el.getBoundingClientRect();
          return r.width > 20 && r.height > 16 && /^(登录|立即登录|扫码登录|Log in|Sign in)$/i.test(t);
        }});
        if (loginBtn) loginBtn.click();
      }}).catch(() => {{}});
      await new Promise((r) => setTimeout(r, 1500));
    }}
    let preProbeUrl = await page.url();
    if (!isAllowedHttpsUrl(preProbeUrl)) {{
      await task.finish({{ keep: [] }});
      console.log("VF_QR_RESULT:" + JSON.stringify({{ finalUrl: preProbeUrl, untrustedUrl: true, alreadyLoggedIn: false, hasQrCandidate: false }}));
    }} else {{
      const navToken = "vf_qr_" + Math.random().toString(36).slice(2) + "_" + Date.now();
      let probe = null;
      for (let pollAttempt = 0; pollAttempt < 14; pollAttempt++) {{
        preProbeUrl = await page.url();
        if (!isAllowedHttpsUrl(preProbeUrl)) {{
          probe = {{ docHref: preProbeUrl, untrusted: true }};
          break;
        }}
        probe = await page.evaluate((tok) => {{
          window.__vfQrGuardToken = tok;
          const docHref = String(location.href || "");
          const vw = window.innerWidth || 1280;
          const vh = window.innerHeight || 800;
          const bodyText = (document.body && document.body.innerText) || "";
          const pathStr = location.pathname || "";
          const titleStr = document.title || "";
          if (/请求太频繁|访问过于频繁，请稍后/.test(bodyText)) {{
            return {{
              docHref,
              hasQrCandidate: false,
              hasManualChallenge: false,
              rateLimited: true,
              isLoading: false,
              hasQrHint: true,
              rect: null,
              vw,
              vh,
            }};
          }}
          const isVis = (el) => {{
            if (!el) return false;
            const r = el.getBoundingClientRect();
            if (r.width < 12 || r.height < 12 || r.bottom <= 0 || r.right <= 0 || r.top >= vh || r.left >= vw) return false;
            const st = window.getComputedStyle(el);
            return st.display !== "none" && st.visibility !== "hidden" && Number(st.opacity || "1") > 0.05;
          }};
          const challengeEls = [
            ...document.querySelectorAll(
              ".captcha_verify_container, #captcha-verify-image, .secsdk-captcha-wrapper, [class*='secsdk' i], [id*='secsdk' i], [class*='geetest' i], [class*='slider-verify' i], [class*='slide-verify' i], [class*='captcha-slider' i], [class*='captcha_verify' i], [class*='puzzle' i], [id*='arkose' i], #arkoseFrame, iframe[src*='arkose' i], iframe[src*='challenge' i], iframe[src*='turnstile' i], iframe[src*='hcaptcha' i], iframe[src*='recaptcha' i]"
            ),
          ];
          const dialogText = [...document.querySelectorAll("[role='dialog'], [data-testid='sheetDialog']")].map((d) => (d.innerText || d.getAttribute("aria-label") || "")).join(" ").slice(0, 1200);
          const challengeScanText = bodyText + " " + dialogText;
          const hasVisibleChallengeWidget = challengeEls.some(isVis);
          const hasManualChallengeText = /滑块验证|拖动滑块|拖动完成|向右拖动|完成拼图|拖动下方滑块|点击依次|接收短信验证码|输入短信验证码|手机验证码登录|Verify you are human|arkose|authenticate your account|suspicious activity|suspicious login|confirm your identity|confirm it['’]s you|enter the code|help us confirm|verify to continue|drag the slider|select 2 objects|fit the puzzle/i.test(challengeScanText);
          if (hasVisibleChallengeWidget || hasManualChallengeText) {{
            return {{
              docHref,
              hasQrCandidate: false,
              hasManualChallenge: true,
              rateLimited: false,
              isLoading: false,
              hasQrHint: false,
              rect: null,
              vw,
              vh,
            }};
          }}
          const isLoading = !!document.querySelector(".loading-spinner, .loading-container") || /正在加载|加载中/i.test(bodyText);
          const hasQrHint = /扫码|二维码|扫描|QR\\s*Code/i.test(bodyText) || /\\/website-login\\/captcha/i.test(pathStr) || /安全验证/.test(titleStr);
          const QR_ERR_TEXT_RE = /加载失败|获取失败|二维码已失效|二维码过期|已失效|请刷新|点击刷新|点击重试|正在加载|加载中|loading|expired|failed/i;
          const hasCanvasQrPattern = (cv) => {{
            const cw = Number(cv.width || 0);
            const ch = Number(cv.height || 0);
            if (cw < 40 || ch < 40) return false;
            try {{
              const ctx = cv.getContext("2d", {{ willReadFrequently: true }});
              if (!ctx) return false;
              const sx = Math.max(0, Math.floor(cw * 0.15));
              const sy = Math.max(0, Math.floor(ch * 0.15));
              const sw = Math.max(16, Math.floor(cw * 0.7));
              const sh = Math.max(16, Math.floor(ch * 0.7));
              const imgData = ctx.getImageData(sx, sy, sw, sh).data;
              let dark = 0;
              let light = 0;
              let minLum = 255;
              let maxLum = 0;
              const stepX = Math.max(1, Math.floor(sw / 14));
              const stepY = Math.max(1, Math.floor(sh / 14));
              for (let py = 0; py < sh; py += stepY) {{
                for (let px = 0; px < sw; px += stepX) {{
                  const off = (py * sw + px) * 4;
                  const alpha = imgData[off + 3];
                  const lum = alpha < 32 ? 255 : Math.round(0.299 * imgData[off] + 0.587 * imgData[off + 1] + 0.114 * imgData[off + 2]);
                  if (lum < minLum) minLum = lum;
                  if (lum > maxLum) maxLum = lum;
                  if (alpha >= 64 && lum < 110) dark++;
                  else if (lum > 175) light++;
                }}
              }}
              return dark >= 6 && light >= 6 && (maxLum - minLum) >= 50;
            }} catch (err) {{
              return Boolean(err && err.name === "SecurityError");
            }}
          }};

          const explicitSelectors = [
            "img.qrcode-img",
            ".qrcode-container img",
            "img[src*='qrcode' i]",
            "img[src*='qr_code' i]",
            "img[src*='qr-code' i]",
            "img[alt*='二维码' i]",
            "img[alt*='扫码' i]",
            "img[alt*='QR' i]",
            "[class*='qrcode' i]",
            "[class*='qr-code' i]",
            "[class*='qr_code' i]",
            "[id*='qrcode' i]",
            "[id*='qr-code' i]",
          ];
          const scopedCanvasSelectors = [
            "[class*='qrcode' i] canvas",
            "[class*='qr-code' i] canvas",
            "[class*='login-qr' i] canvas",
            "[class*='captcha' i] canvas",
            "[class*='login-modal' i] canvas",
            "[class*='login-container' i] canvas",
            "[role='dialog'] canvas",
          ];
          const rawNodes = [
            ...document.querySelectorAll(explicitSelectors.join(", ")),
            ...(hasQrHint ? document.querySelectorAll(scopedCanvasSelectors.join(", ")) : []),
          ];
          const leafCandidates = [];
          for (const node of rawNodes) {{
            const tag = (node.tagName || "").toUpperCase();
            if (tag === "CANVAS" || tag === "IMG" || tag === "SVG") {{
              leafCandidates.push({{ leaf: node, box: node.parentElement || node }});
            }} else {{
              const innerLeaves = [...node.querySelectorAll("canvas, img, svg")];
              if (innerLeaves.length > 0) {{
                for (const lf of innerLeaves) leafCandidates.push({{ leaf: lf, box: node }});
              }} else {{
                const bg = window.getComputedStyle(node).backgroundImage || "";
                if (bg && bg !== "none" && /url\\(/i.test(bg)) {{
                  leafCandidates.push({{ leaf: node, box: node }});
                }}
              }}
            }}
          }}

          let bestRect = null;
          let sawPendingImg = false;
          for (const {{ leaf: el, box }} of leafCandidates) {{
            if (!isVis(el)) continue;
            const boxText = ((box && box.innerText) || (el.innerText) || "").trim();
            if (boxText && QR_ERR_TEXT_RE.test(boxText)) continue;
            const tag = (el.tagName || "").toUpperCase();
            if (tag === "CANVAS" && !hasCanvasQrPattern(el)) continue;
            if (tag === "IMG") {{
              if (!el.complete || Number(el.naturalWidth || 0) < 64 || Number(el.naturalHeight || 0) < 64) {{
                sawPendingImg = true;
                continue;
              }}
            }}
            if (tag === "SVG" && el.querySelectorAll("path, rect, polygon, use").length < 4) continue;
            const r = el.getBoundingClientRect();
            if (r.width < 80 || r.height < 80 || r.width > 640 || r.height > 640) continue;
            const ratio = r.width / Math.max(1, r.height);
            if (ratio < 0.75 || ratio > 1.33) continue;
            const visLeft = Math.max(0, r.left);
            const visTop = Math.max(0, r.top);
            const visRight = Math.min(vw, r.right);
            const visBottom = Math.min(vh, r.bottom);
            const visW = visRight - visLeft;
            const visH = visBottom - visTop;
            if (visW < 80 || visH < 80 || visW < r.width * 0.75 || visH < r.height * 0.75) continue;
            if (typeof document.elementFromPoint === "function") {{
              const cx = Math.floor(visLeft + visW / 2);
              const cy = Math.floor(visTop + visH / 2);
              const topEl = document.elementFromPoint(cx, cy);
              if (topEl && topEl !== el && !el.contains(topEl)) {{
                continue;
              }}
            }}
            bestRect = {{ x: visLeft, y: visTop, width: visW, height: visH }};
            break;
          }}
          return {{
            docHref,
            hasQrCandidate: Boolean(bestRect),
            hasManualChallenge: false,
            rateLimited: false,
            isLoading: Boolean(!bestRect && (isLoading || sawPendingImg)),
            hasQrHint: Boolean(hasQrHint),
            rect: bestRect,
            vw,
            vh,
          }};
        }}, navToken);
        if (!probe || probe.hasQrCandidate || probe.hasManualChallenge || probe.rateLimited || !probe.isLoading) {{
          break;
        }}
        await new Promise((r) => setTimeout(r, 450));
      }}

      const probeHref = String((probe && probe.docHref) || preProbeUrl);
      if (!isAllowedHttpsUrl(probeHref)) {{
        await task.finish({{ keep: [] }});
        console.log("VF_QR_RESULT:" + JSON.stringify({{
          finalUrl: probeHref,
          untrustedUrl: true,
          alreadyLoggedIn: false,
          hasQrCandidate: false,
          dataUrl: "",
        }}));
      }} else if (!probe || !probe.hasQrCandidate || !probe.rect) {{
        const curUrl = await page.url();
        await task.finish({{ keep: keepListForUser }});
        console.log("VF_QR_RESULT:" + JSON.stringify({{
          finalUrl: curUrl,
          alreadyLoggedIn: false,
          hasQrCandidate: false,
          hasManualChallenge: Boolean(probe && probe.hasManualChallenge),
          rateLimited: Boolean(probe && probe.rateLimited),
          dataUrl: "",
        }}));
      }} else {{
        const pad = 120;
        const x = Math.max(0, Math.floor(probe.rect.x - pad));
        const y = Math.max(0, Math.floor(probe.rect.y - pad));
        const w = Math.min(probe.vw - x, Math.ceil(probe.rect.width + pad * 2));
        const h = Math.min(probe.vh - y, Math.ceil(probe.rect.height + pad * 2));
        const clip = (x < probe.vw && y < probe.vh && w >= 80 && h >= 80)
          ? {{ x, y, width: w, height: h, scale: 1 }}
          : null;
        if (!clip) {{
          const curUrl = await page.url();
          await task.finish({{ keep: keepListForUser }});
          console.log("VF_QR_RESULT:" + JSON.stringify({{
            finalUrl: curUrl,
            alreadyLoggedIn: false,
            hasQrCandidate: false,
            hasManualChallenge: false,
            clipInvalid: true,
            dataUrl: "",
          }}));
        }} else {{
          // P0-05：截图调用前再次比对实时地址与文档标识，截图完成后复核同一文档未发生中途跳转
          const verifySameTrustedDoc = async () => {{
            const livePageUrl = await page.url();
            if (!isAllowedHttpsUrl(livePageUrl) || livePageUrl !== preProbeUrl) {{
              return {{ ok: false, url: livePageUrl }};
            }}
            try {{
              const docCheck = await page.evaluate((tok) => ({{
                href: String(location.href || ""),
                sameToken: window.__vfQrGuardToken === tok,
              }}), navToken);
              const effUrl = String((docCheck && docCheck.href) || livePageUrl);
              if (!docCheck || !docCheck.sameToken || !isAllowedHttpsUrl(effUrl) || effUrl !== probeHref) {{
                return {{ ok: false, url: effUrl }};
              }}
              return {{ ok: true, url: effUrl }};
            }} catch {{
              return {{ ok: false, url: await page.url() }};
            }}
          }};

          const preShotGuard = await verifySameTrustedDoc();
          if (!preShotGuard.ok) {{
            await task.finish({{ keep: [] }});
            console.log("VF_QR_RESULT:" + JSON.stringify({{
              finalUrl: preShotGuard.url,
              midNavigationAborted: true,
              alreadyLoggedIn: false,
              hasQrCandidate: false,
              dataUrl: "",
            }}));
          }} else {{
            let shot = await page.cdp("Page.captureScreenshot", {{
              format: "jpeg",
              quality: 68,
              clip,
            }});
            let b64 = (shot && shot.data) || "";
            if (b64.length > SOFT_LIMIT) {{
              const midGuard = await verifySameTrustedDoc();
              if (!midGuard.ok) {{
                b64 = "";
              }} else {{
                shot = await page.cdp("Page.captureScreenshot", {{
                  format: "jpeg",
                  quality: 40,
                  clip,
                }});
                b64 = (shot && shot.data) || "";
              }}
            }}
            const postShotGuard = await verifySameTrustedDoc();
            if (!postShotGuard.ok) {{
              b64 = "";
              await task.finish({{ keep: [] }});
              console.log("VF_QR_RESULT:" + JSON.stringify({{
                finalUrl: postShotGuard.url,
                midNavigationAborted: true,
                alreadyLoggedIn: false,
                hasQrCandidate: false,
                dataUrl: "",
              }}));
            }} else {{
              await task.finish({{ keep: keepListForUser }});
              console.log("VF_QR_RESULT:" + JSON.stringify({{
                finalUrl: postShotGuard.url,
                alreadyLoggedIn: false,
                hasQrCandidate: true,
                hasManualChallenge: false,
                dataUrl: b64 ? ("data:image/jpeg;base64," + b64) : "",
              }}));
            }}
          }}
        }}
      }}
    }}
  }}
}}
"""
        proc = subprocess.run(cmd, input=js_script, capture_output=True, text=True, encoding="utf-8", timeout=50)
        if proc.returncode != 0:
            err_tail = ((_proc_ego_output(proc)).strip().splitlines()[-1:] or [f"exit {proc.returncode}"])[0]
            raise RuntimeError(f"截取登录页失败：{sanitize_log_text(err_tail, 160)}")

        receipt = _extract_marker_json(_proc_ego_output(proc), "VF_QR_RESULT:")
        final_url = str(receipt.get("finalUrl") or "")
        if receipt.get("midNavigationAborted"):
            raise RuntimeError(f"截取二维码期间页面发生跳转（{sanitize_log_text(final_url, 80)}），已丢弃截图，请点击刷新重试")
        _assert_allowed_https_url(final_url, platform, "登录截图页")

        if (
            receipt.get("cdpCookieDenied") is True
            and receipt.get("domVerifiedContent") is True
            and not re.search(_GATE_PATH_RE_PY, final_url, re.IGNORECASE)
        ):
            if _check_slot_cookie_presence(clean_slot).get(platform) is True:
                receipt["alreadyLoggedIn"] = True
                close_clean_js = f"""
const NAME = {json.dumps(space_name)};
const entry = (await listTaskSpaces()).find((s) => s && s.name === NAME);
if (entry) {{
  const spaceRef = typeof entry.id === "number" ? entry.id : NAME;
  const task = entry.ownership === "user"
    ? await claimTaskSpace(spaceRef)
    : entry.ownership === "agentDelegatedToUser"
      ? await takeOverTaskSpace(spaceRef)
      : await useTaskSpace(spaceRef);
  await task.finish({{ keep: [] }});
}}
"""
                try:
                    subprocess.run(cmd, input=close_clean_js, capture_output=True, text=True, timeout=12)
                except Exception:
                    pass

    slot_label = "备用槽 (xhs-backup)" if clean_slot == "xhs-backup" else "默认槽 (default)"
    if receipt.get("alreadyLoggedIn") is True:
        if re.search(_GATE_PATH_RE_PY, final_url, re.IGNORECASE):
            raise RuntimeError(f"检测到 {platform} 页面跳转到安全验证或登录页（{sanitize_log_text(final_url, 80)}），拒绝自动解除挂起，请刷新二维码重试")
        _ACTIVE_LOGIN_SESSION_BY_SLOT.pop(slot_key, None)
        qr_nick = sanitize_account_nickname(receipt.get("accountName"))
        clear_local_blocked_account_state(platform, clean_slot, account_name=qr_nick)
        return {
            "alreadyLoggedIn": True,
            "finalUrl": final_url,
            **({"accountName": qr_nick, "accountNameSlot": clean_slot} if qr_nick else {}),
            "summary": f"检测到 {slot_label} {platform} 当前已处于有效登录状态，已自动解除告警并关闭临时标签页",
            "qrImageDataUrl": "",
        }

    if not receipt.get("hasQrCandidate"):
        if receipt.get("rateLimited"):
            raise RuntimeError(f"{platform} 提示「请求太频繁，请一分钟后再试」，请等待约 1 分钟后再点击「刷新二维码截图」")
        if receipt.get("hasManualChallenge"):
            raise RuntimeError(f"检测到 {platform} 当前需要人工滑块或短信验证（无二维码），请点击「在 Mac mini 打开登录」在桌面完成验证")
        raise RuntimeError(f"当前 {platform} 页面未出现可扫描的二维码，请点击「在 Mac mini 打开登录」查看或点刷新重试")

    data_url = str(receipt.get("dataUrl") or "")
    if not data_url:
        raise RuntimeError("浏览器未能生成有效的二维码截图数据")
    if len(data_url) > MAX_QR_DATA_URL_CHARS:
        raise RuntimeError(f"截图压缩后仍超过安全传输上限 ({len(data_url) // 1024} KB)")

    return {
        "alreadyLoggedIn": False,
        "summary": f"已纯内存截取 {slot_label} {platform} 实时二维码画面",
        "qrImageDataUrl": data_url,
    }


def _is_superseded_by_newer_qr_session(slot_key: str, qr_session_id: str = "", capture_cmd_id: str = "") -> bool:
    """P1-13：仅当传入的会话/指令编号曾在本机打开过且早于本机当前活跃会话（即本机已被更新的扫码会话接管）时才跳过关页；若传入的是尚未被本机认领就已取消的新刷新会话 B，而本机仍持有旧 A，则必须执行关闭旧 A。"""
    active_sess = _ACTIVE_LOGIN_SESSION_BY_SLOT.get(slot_key)
    if not isinstance(active_sess, dict):
        return False
    act_qrs = str(active_sess.get("qrSessionId") or "")
    act_cid = str(active_sess.get("captureCommandId") or "")
    seen_qrs = _SEEN_QR_SESSIONS_BY_SLOT.get(slot_key) or {}
    seen_cids = _SEEN_CAPTURE_CMDS_BY_SLOT.get(slot_key) or {}
    if qr_session_id and act_qrs and qr_session_id != act_qrs and qr_session_id in seen_qrs:
        return True
    if capture_cmd_id and act_cid and capture_cmd_id != act_cid and capture_cmd_id in seen_cids:
        return True
    return False


def close_platform_login_tab(platform: str, slot: str, qr_session_id: str = "", capture_cmd_id: str = "") -> str:
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    slot_key = f"{platform}:{clean_slot}"
    if _is_superseded_by_newer_qr_session(slot_key, qr_session_id, capture_cmd_id):
        return f"跳过关闭旧扫码会话标签页：{platform}（{clean_slot}）已有新扫码会话接管"

    space_name = f"vf-login-{platform}-{clean_slot}"
    ego_bin = resolve_ego_browser_bin()
    cmd = [ego_bin, "--ego-server-name=xhs-backup", "nodejs"] if clean_slot == "xhs-backup" else [ego_bin, "nodejs"]
    close_js = f"""
const NAME = {json.dumps(space_name)};
const isValidSpaceObj = (s) => {{
  if (!s || typeof s !== "object" || Array.isArray(s)) return false;
  const hasStrName = typeof s.name === "string";
  const hasStrId = typeof s.id === "string" && s.id.trim().length > 0;
  const hasNumId = typeof s.id === "number" && Number.isInteger(s.id) && s.id >= 0;
  if (!hasStrName && !hasStrId && !hasNumId) return false;
  if (hasStrName && !s.name.trim() && !hasStrId && !hasNumId) return false;
  return true;
}};
const matchesTargetSpace = (s) => Boolean(s && (s.name === NAME || s.id === NAME || s.taskId === NAME));
const beforeList = await listTaskSpaces();
if (!Array.isArray(beforeList) || beforeList.some((s) => !isValidSpaceObj(s))) {{
  console.log("VF_CLOSE_RESULT:" + JSON.stringify({{ closed: false, existed: true, invalidSpaces: true }}));
}} else {{
  const entry = beforeList.find(matchesTargetSpace);
  if (!entry) {{
    console.log("VF_CLOSE_RESULT:" + JSON.stringify({{ closed: true, existed: false }}));
  }} else {{
    const spaceRef = typeof entry.id === "number" ? entry.id : (entry.name || entry.id || NAME);
    const task = entry.ownership === "user"
      ? await claimTaskSpace(spaceRef)
      : entry.ownership === "agentDelegatedToUser"
        ? await takeOverTaskSpace(spaceRef)
        : await useTaskSpace(spaceRef);
    const fin = await task.finish({{ keep: [] }});
    const afterList = await listTaskSpaces();
    const strictlyClosed = Boolean(
      fin &&
      fin.closedSpace === true &&
      Array.isArray(afterList) &&
      !afterList.some((s) => !isValidSpaceObj(s)) &&
      !afterList.some(matchesTargetSpace)
    );
    console.log("VF_CLOSE_RESULT:" + JSON.stringify({{ closed: strictlyClosed, existed: true }}));
  }}
}}
"""
    with browser_operation_lock(blocking=False) as locked:
        if not locked:
            raise RuntimeError(f"当前浏览器锁被占用，暂未关闭 {platform}（{clean_slot}）临时扫码页")
        if _is_superseded_by_newer_qr_session(slot_key, qr_session_id, capture_cmd_id):
            return f"跳过关闭旧扫码会话标签页：{platform}（{clean_slot}）已有新扫码会话接管"
        proc = subprocess.run(cmd, input=close_js, capture_output=True, text=True, timeout=20)
        if proc.returncode != 0:
            err_tail = ((_proc_ego_output(proc)).strip().splitlines()[-1:] or [f"exit {proc.returncode}"])[0]
            raise RuntimeError(f"关闭 {platform}（{clean_slot}）临时扫码页进程异常：{sanitize_log_text(err_tail, 120)}")
        res = _extract_marker_json(_proc_ego_output(proc), "VF_CLOSE_RESULT:")
        if res.get("closed") is not True:
            raise RuntimeError(f"请求清理 {platform}（{clean_slot}）临时扫码页未确认完成")
        _ACTIVE_LOGIN_SESSION_BY_SLOT.pop(slot_key, None)
        return f"已清理 {platform}（{clean_slot}）临时扫码标签页"


def verify_platform_login(
    platform: str,
    slot: str,
    request_id: str = "",
    allow_probe_open: bool = False,
    qr_session_id: str = "",
    capture_cmd_id: str = "",
    _already_locked: bool = False,
    write_state: bool = True,
    timeout_s: float = 25.0,
) -> tuple[str, bool]:
    """
    严格实时核验目标槽位（P0-01 / P0-02 / P0-05）：
    - 扫码核验（allow_probe_open=False）必须存在本机当前匹配的 (qrSessionId, captureCommandId) 活跃绑定记录，缺记录或被替换一律拒绝触碰浏览器；
    - 读取会话前后均比对页面实时地址与文档标识，中途发生跳转立即作废回执；
    - 以目标槽实时浏览器 CDP 会话 + 页面非验证页 + HTTPS 受信主机名为唯一权威依据（Fail-Closed）。
    """
    if platform not in PLATFORM_LOGIN_URLS:
        return f"不支持核验该平台: {platform}", False
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    slot_key = f"{platform}:{clean_slot}"
    if not allow_probe_open and not _matches_active_qr_session(slot_key, qr_session_id, capture_cmd_id):
        return f"未找到与本次核验匹配的活跃扫码会话记录（可能已刷新、已关闭或已过期），请刷新二维码后重试", False

    space_name = f"vf-verify-{platform}-{clean_slot}" if allow_probe_open else f"vf-login-{platform}-{clean_slot}"
    probe_url = _resolve_platform_login_url(platform, clean_slot) if allow_probe_open else ""
    allowed_hosts = list(PLATFORM_EXPECTED_HOSTS.get(platform, ()))
    lock_ctx = contextlib.nullcontext(True) if _already_locked else browser_operation_lock(blocking=False)

    with lock_ctx as locked:
        if not locked:
            return f"当前 Mac mini 正在执行浏览器任务，请稍后再点击核验", False
        if not allow_probe_open and not _matches_active_qr_session(slot_key, qr_session_id, capture_cmd_id):
            return f"未找到与本次核验匹配的活跃扫码会话记录（可能已刷新、已关闭或已过期），请刷新二维码后重试", False
        cmd = _prepare_ego_slot_cmd(clean_slot) if allow_probe_open else (
            [resolve_ego_browser_bin(), "--ego-server-name=xhs-backup", "nodejs"]
            if clean_slot == "xhs-backup"
            else [resolve_ego_browser_bin(), "nodejs"]
        )
        verify_js = f"""
const NAME = {json.dumps(space_name)};
const PLAT = {json.dumps(platform)};
const ALLOW_OPEN = {json.dumps(bool(allow_probe_open))};
const PROBE_URL = {json.dumps(probe_url)};
const ALLOWED_HOSTS = {json.dumps(allowed_hosts)};
const isAllowedHttpsUrl = (rawUrl) => {{
  try {{
    const u = new URL(String(rawUrl || ""));
    if (u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase().replace(/^\\.+/, "");
    return ALLOWED_HOSTS.some((d) => h === d || h.endsWith("." + d));
  }} catch {{
    return false;
  }}
}};

const entry = (await listTaskSpaces()).find((s) => s.name === NAME);
if (!entry && !ALLOW_OPEN) {{
  console.log("VF_VERIFY_RESULT:" + JSON.stringify({{ spaceFound: false, cookieOk: false }}));
}} else {{
  const spaceRef = entry && typeof entry.id === "number" ? entry.id : NAME;
  const task = !entry
    ? await createTaskSpace(NAME)
    : entry.ownership === "user"
      ? await claimTaskSpace(spaceRef)
      : entry.ownership === "agentDelegatedToUser"
        ? await takeOverTaskSpace(spaceRef)
        : await useTaskSpace(spaceRef);
  const tabs = await task.tabs();
  let ownedTab = tabs.find((t) => t.label && t.openedBy !== "unknown") || tabs.find((t) => t.label);
  let page = null;
  if (ALLOW_OPEN) {{
    // 独立探测空间（createTaskSpace 默认自带 chrome://newtab/ 标签页）必须显式导航到 PROBE_URL 并等待页面稳定
    page = ownedTab ? task.page(ownedTab.label) : (tabs.length === 0 ? task.page("p1") : await task.newPage());
    await page.goto(PROBE_URL);
    await new Promise((r) => setTimeout(r, 1500));
    if (PLAT === "xiaohongshu" && /\\/search_result/i.test(await page.url())) {{
      for (let wIdx = 0; wIdx < 6; wIdx++) {{
        const curU = await page.url();
        if (/\\/website-login\\/|\\/captcha|\\/login\\b/i.test(curU)) break;
        const settled = await page.evaluate(() => {{
          const bt = ((document.body && document.body.innerText) || "").slice(0, 900);
          if (/安全验证/.test(document.title || "") || !!document.querySelector(".login-container, .captcha-container, #captcha-div") || /扫码验证身份|为保护账号安全|请完成安全验证|登录后查看/i.test(bt)) {{
            return true;
          }}
          return document.querySelectorAll(".note-item, section.note-item, .feeds-container a[href*='/explore/']").length > 0;
        }}).catch(() => false);
        if (settled) break;
        await new Promise((r) => setTimeout(r, 400));
      }}
    }}
  }} else if (ownedTab) {{
    page = task.page(ownedTab.label);
  }}
  if (!page) {{
    await task.finish({{ keep: [] }});
    console.log("VF_VERIFY_RESULT:" + JSON.stringify({{ spaceFound: true, cookieOk: false, noTab: true }}));
  }} else {{
    const keepLabel = page.label || (ownedTab && ownedTab.label) || "p1";
    const keepListForUser = ownedTab && ownedTab.openedBy === "unknown" ? [] : [keepLabel];
    // 若用户刚在手机端点击确认，给页面最多约 2 秒完成从验证/登录页的自动跳回
    for (let waitIdx = 0; waitIdx < 5; waitIdx++) {{
      const curU = await page.url();
      if (!/\\/website-login\\/|\\/captcha|\\/login\\b|\\/accounts\\/login|\\/challenge(?:\\/|$|\\?)|\\/suspended(?:\\/|$|\\?)|\\/i\\/flow\\/login|\\/account\\/access|\\/i\\/challenges/i.test(curU)) break;
      await new Promise((r) => setTimeout(r, 450));
    }}
    const initialUrl = await page.url();
    if (!isAllowedHttpsUrl(initialUrl)) {{
      if (ALLOW_OPEN) {{
        await task.finish({{ keep: [] }});
      }} else {{
        await task.finish({{ keep: keepListForUser }});
      }}
      console.log("VF_VERIFY_RESULT:" + JSON.stringify({{
        spaceFound: true,
        finalUrl: initialUrl,
        untrustedUrl: true,
        evalError: false,
        onGate: true,
        cookieOk: false,
        closedTab: Boolean(ALLOW_OPEN),
      }}));
    }} else {{
      const navToken = "vf_ver_" + Math.random().toString(36).slice(2) + "_" + Date.now();
      let evalError = false;
      let pageGate = true;
      let domVerifiedContent = false;
      let detectedAccountName = "";
      let evalHref = initialUrl;
      try {{
        const gateRes = await page.evaluate(({{ tok, plat }}) => {{
          window.__vfVerifyGuardToken = tok;
          {_JS_DETECT_PAGE_GATE_FN}
          {_JS_DOM_VERIFIED_CONTENT_FN}
          {_JS_EXTRACT_ACCOUNT_NICK_FN}
          const onGate = Boolean(detectPageGateInDom());
          const domOk = !onGate && Boolean(checkDomVerifiedContent(plat));
          const accountName = !onGate ? extractAccountNicknameInDom(plat) : "";
          return {{
            href: String(location.href || ""),
            onGate,
            domVerifiedContent: domOk,
            accountName,
          }};
        }}, {{ tok: navToken, plat: PLAT }});
        evalHref = String((gateRes && gateRes.href) || initialUrl);
        pageGate = Boolean(!gateRes || gateRes.onGate);
        domVerifiedContent = Boolean(gateRes && gateRes.domVerifiedContent);
        detectedAccountName = String((gateRes && gateRes.accountName) || "");
      }} catch (err) {{
        evalError = true;
        pageGate = true;
        domVerifiedContent = false;
      }}

      const preCkUrl = await page.url();
      let preCkDocOk = !evalError && !pageGate && domVerifiedContent && isAllowedHttpsUrl(preCkUrl) && isAllowedHttpsUrl(evalHref) && preCkUrl === initialUrl;
      if (preCkDocOk) {{
        try {{
          const preDoc = await page.evaluate(({{ tok, plat }}) => {{
            {_JS_DETECT_PAGE_GATE_FN}
            {_JS_DOM_VERIFIED_CONTENT_FN}
            const onGate = Boolean(detectPageGateInDom());
            return {{
              href: String(location.href || ""),
              same: window.__vfVerifyGuardToken === tok,
              onGate,
              domVerifiedContent: !onGate && Boolean(checkDomVerifiedContent(plat)),
            }};
          }}, {{ tok: navToken, plat: PLAT }});
          if (preDoc && preDoc.onGate) pageGate = true;
          if (!preDoc || !preDoc.domVerifiedContent) domVerifiedContent = false;
          preCkDocOk = Boolean(preDoc && preDoc.same && !preDoc.onGate && preDoc.domVerifiedContent && isAllowedHttpsUrl(preDoc.href) && preDoc.href === evalHref);
        }} catch {{
          preCkDocOk = false;
        }}
      }}

      if (evalError || pageGate || !domVerifiedContent || !preCkDocOk) {{
        const curUrl = await page.url();
        if (ALLOW_OPEN) {{
          await task.finish({{ keep: [] }});
        }} else {{
          await task.finish({{ keep: keepListForUser }});
        }}
        console.log("VF_VERIFY_RESULT:" + JSON.stringify({{
          spaceFound: true,
          finalUrl: curUrl,
          untrustedUrl: !isAllowedHttpsUrl(curUrl),
          midNavigationAborted: Boolean(!evalError && !pageGate && domVerifiedContent && !preCkDocOk),
          evalError,
          onGate: Boolean(pageGate),
          domVerifiedContent: Boolean(domVerifiedContent),
          cookieOk: false,
          closedTab: Boolean(ALLOW_OPEN),
        }}));
      }} else {{
        let ckRes = null;
        let cdpCookieDenied = false;
        try {{
          ckRes = await page.cdp("Network.getCookies");
        }} catch (ckErr) {{
          cdpCookieDenied = true;
        }}
        const postCkUrl = await page.url();
        let postCkDocOk = isAllowedHttpsUrl(postCkUrl) && postCkUrl === initialUrl;
        if (postCkDocOk && !evalError) {{
          try {{
            const postDoc = await page.evaluate(({{ tok, plat }}) => {{
              {_JS_DETECT_PAGE_GATE_FN}
              {_JS_DOM_VERIFIED_CONTENT_FN}
              const onGate = Boolean(detectPageGateInDom());
              return {{
                href: String(location.href || ""),
                same: window.__vfVerifyGuardToken === tok,
                onGate,
                domVerifiedContent: !onGate && Boolean(checkDomVerifiedContent(plat)),
              }};
            }}, {{ tok: navToken, plat: PLAT }});
            if (!postDoc || postDoc.onGate) {{
              pageGate = true;
            }}
            if (!postDoc || !postDoc.domVerifiedContent) {{
              domVerifiedContent = false;
            }}
            postCkDocOk = Boolean(postDoc && postDoc.same && !postDoc.onGate && postDoc.domVerifiedContent && isAllowedHttpsUrl(postDoc.href) && postDoc.href === evalHref);
          }} catch {{
            postCkDocOk = false;
          }}
        }}

        const nowSec = Date.now() / 1000;
        const activeCookies = (!cdpCookieDenied && postCkDocOk && ckRes && Array.isArray(ckRes.cookies) ? ckRes.cookies : [])
          .filter((c) => !c.expires || c.expires <= 0 || c.expires > nowSec);
        const hostMatches = (rawDom, target) => {{
          const clean = String(rawDom || "").trim().toLowerCase().replace(/^\\.+/, "");
          return clean === target || clean.endsWith("." + target);
        }};
        const namesFor = (domainSub) => new Set(activeCookies.filter((c) => hostMatches(c.domain, domainSub)).map((c) => c.name));
        let cookieOk = false;
        if (!cdpCookieDenied && postCkDocOk && !evalError && !pageGate && domVerifiedContent) {{
          if (PLAT === "xiaohongshu") cookieOk = namesFor("xiaohongshu.com").has("web_session");
          else if (PLAT === "douyin") {{
            const s = namesFor("douyin.com");
            cookieOk = s.has("sessionid") || s.has("sessionid_ss") || s.has("sid_tt") || s.has("uid_tt");
          }} else if (PLAT === "bilibili") {{
            const s = namesFor("bilibili.com");
            cookieOk = s.has("SESSDATA") || s.has("DedeUserID");
          }} else if (PLAT === "x") {{
            const s = new Set([...namesFor("x.com"), ...namesFor("twitter.com")]);
            cookieOk = s.has("auth_token") && s.has("ct0");
          }} else if (PLAT === "tiktok") {{
            const s = namesFor("tiktok.com");
            cookieOk = s.has("sessionid") || s.has("sessionid_ss") || s.has("sid_tt");
          }} else if (PLAT === "instagram") {{
            const s = namesFor("instagram.com");
            cookieOk = s.has("sessionid") && (s.has("ds_user_id") || s.has("csrftoken"));
          }} else if (PLAT === "youtube") {{
            const s = namesFor("youtube.com");
            cookieOk = (s.has("SAPISID") && s.has("SID")) || (s.has("__Secure-3PAPISID") && s.has("__Secure-3PSID")) || (s.has("__Secure-1PAPISID") && s.has("__Secure-1PSID"));
          }}
        }}
        if (cookieOk || ALLOW_OPEN) {{
          await task.finish({{ keep: [] }});
        }} else {{
          await task.finish({{ keep: keepListForUser }});
        }}
        console.log("VF_VERIFY_RESULT:" + JSON.stringify({{
          spaceFound: true,
          finalUrl: postCkUrl,
          untrustedUrl: !postCkDocOk,
          midNavigationAborted: !postCkDocOk,
          evalError,
          onGate: Boolean(pageGate),
          domVerifiedContent: Boolean(domVerifiedContent),
          accountName: postCkDocOk && !pageGate ? String(detectedAccountName || "") : "",
          cookieOk: Boolean(cookieOk && domVerifiedContent),
          cdpCookieDenied: Boolean(cdpCookieDenied && postCkDocOk && !evalError && !pageGate && domVerifiedContent),
          closedTab: Boolean(cookieOk || ALLOW_OPEN),
        }}));
      }}
    }}
  }}
}}
"""
        try:
            proc = subprocess.run(cmd, input=verify_js, capture_output=True, text=True, timeout=max(5.0, float(timeout_s)))
            if proc.returncode != 0:
                return f"浏览器实时核验进程响应异常，请确认节点浏览器在线后重试", False
            v_res = _extract_marker_json(_proc_ego_output(proc), "VF_VERIFY_RESULT:")
        except subprocess.TimeoutExpired:
            return f"浏览器实时核验超时，请稍后重新点击核验", False
        except Exception as exc:
            return f"浏览器实时核验异常（{sanitize_log_text(exc, 80)}），请刷新二维码后重试", False

        if (
            v_res.get("cdpCookieDenied") is True
            and v_res.get("domVerifiedContent") is True
            and not v_res.get("onGate")
            and not v_res.get("evalError")
            and not v_res.get("untrustedUrl")
            and not v_res.get("midNavigationAborted")
        ):
            sql_ok = bool(_check_slot_cookie_presence(clean_slot).get(platform))
            if not sql_ok:
                time.sleep(0.8)
                sql_ok = bool(_check_slot_cookie_presence(clean_slot).get(platform))
            if sql_ok:
                v_res["cookieOk"] = True
                if not allow_probe_open:
                    cleanup_js = f"""
const NAME = {json.dumps(space_name)};
const entry = (await listTaskSpaces()).find((s) => s && s.name === NAME);
if (entry) {{
  const spaceRef = typeof entry.id === "number" ? entry.id : NAME;
  const task = entry.ownership === "user"
    ? await claimTaskSpace(spaceRef)
    : entry.ownership === "agentDelegatedToUser"
      ? await takeOverTaskSpace(spaceRef)
      : await useTaskSpace(spaceRef);
  await task.finish({{ keep: [] }});
}}
"""
                    try:
                        subprocess.run(cmd, input=cleanup_js, capture_output=True, text=True, timeout=12)
                    except Exception:
                        pass

    if not v_res.get("spaceFound"):
        return f"未找到 {platform}（{clean_slot}）当前活跃扫码页面，请点击「刷新二维码截图」后重新扫码", False
    if v_res.get("evalError"):
        return f"读取 {platform}（{clean_slot}）页面状态异常，请刷新二维码或稍后重试核验", False
    final_url = str(v_res.get("finalUrl") or "")
    if v_res.get("midNavigationAborted") or v_res.get("untrustedUrl") or not _is_allowed_https_url(final_url, platform):
        return f"当前扫码页面发生跳转或未停留在受信任的 {platform} HTTPS 域名，已拒绝通过核验", False
    if v_res.get("onGate") or re.search(_GATE_PATH_RE_PY, final_url, re.IGNORECASE):
        return f"当前 {platform}（{clean_slot}）页面仍处于扫码或安全验证状态，请先在手机端完成验证确认后再点击核验", False
    if v_res.get("domVerifiedContent") is not True:
        return f"当前 {platform}（{clean_slot}）页面尚未加载出有效的已登录内容（可能为空白页或未登录页），已拒绝通过核验", False
    if not v_res.get("cookieOk"):
        return f"暂未检测到 {platform}（{clean_slot}）有效登录会话，请确认手机端已点确认登录，或点刷新二维码重试", False

    if not allow_probe_open and _matches_active_qr_session(slot_key, qr_session_id, capture_cmd_id):
        _ACTIVE_LOGIN_SESSION_BY_SLOT.pop(slot_key, None)
    ver_nick = sanitize_account_nickname(v_res.get("accountName"))
    if write_state:
        clear_local_blocked_account_state(platform, clean_slot, request_id, account_name=ver_nick)
    elif ver_nick:
        save_local_account_nickname(platform, clean_slot, ver_nick)
    return f"扫码核验通过：{platform}（{clean_slot}）目标槽位有效登录会话已实时确认，临时扫码页已清理", True


def _probe_ego_slot_process_state(clean_slot: str) -> str:
    """三态进程探测（P0-04）：仅 pgrep 退出码 0 判 'running'，退出码 1（且无错误输出）判 'not_running'；其他退出码或异常一律判 'unknown'。"""
    try:
        if clean_slot == "xhs-backup":
            chk = subprocess.run(
                ["/usr/bin/pgrep", "-f", "--", "--ego-server-name=xhs-backup"],
                capture_output=True,
                text=True,
                timeout=3,
            )
        else:
            chk = subprocess.run(
                ["/usr/bin/pgrep", "-ix", "--", "ego lite"],
                capture_output=True,
                text=True,
                timeout=3,
            )
        if chk.returncode == 0:
            return "running"
        if chk.returncode == 1 and not (chk.stderr or "").strip():
            return "not_running"
        return f"unknown_exit_{chk.returncode}"
    except Exception:
        return "unknown_exception"


def _inspect_slot_active_user_work(clean_slot: str) -> dict:
    """
    三态安全探测目标槽位状态（P0-04）：
    - 返回 {'state': 'idle' | 'busy' | 'unknown', 'reason': str}；
    - 进程探测非明确 0/1、命令超时、进程报错或回执必填字段类型不完整一律返回 'unknown'（绝不当作空闲关闭浏览器）。
    """
    proc_state = _probe_ego_slot_process_state(clean_slot)
    if proc_state == "not_running":
        return {"state": "idle", "reason": "process_not_running"}
    if proc_state != "running":
        return {"state": "unknown", "reason": f"进程状态探测异常 ({proc_state})"}

    ego_bin = resolve_ego_browser_bin()
    cmd = [ego_bin, "--ego-server-name=xhs-backup", "nodejs"] if clean_slot == "xhs-backup" else [ego_bin, "nodejs"]
    inspect_js = """
const spaces = await listTaskSpaces();
if (!Array.isArray(spaces)) {
  console.log("VF_INSPECT_SPACES:" + JSON.stringify({ schemaOk: false, invalidReason: "spaces_not_array" }));
} else {
  let busyReasons = [];
  let invalidEntries = [];
  const IDLE_STATES = new Set(["closed", "finished", "idle", "empty", "archived", "completed"]);
  const KNOWN_OWNERS = new Set(["agent", "user", "agentDelegatedToUser"]);
  const isNonNegInt = (v) => typeof v === "number" && Number.isInteger(v) && v >= 0;

  for (let idx = 0; idx < spaces.length; idx++) {
    const sp = spaces[idx];
    if (!sp || typeof sp !== "object" || Array.isArray(sp)) {
      invalidEntries.push("entry_not_object:" + idx);
      continue;
    }
    const name = typeof sp.name === "string" ? sp.name.trim() : "";
    const sid = typeof sp.id === "string" ? sp.id.trim() : (typeof sp.id === "number" && Number.isInteger(sp.id) && sp.id >= 0 ? String(sp.id) : "");
    const taskIdStr = typeof sp.taskId === "string" ? sp.taskId.trim() : "";
    const ownership = typeof sp.ownership === "string" ? sp.ownership.trim() : "";
    const state = typeof sp.state === "string" ? sp.state.trim() : "";
    const isLoginSpaceId = name.startsWith("vf-login-") || sid.startsWith("vf-login-") || taskIdStr.startsWith("vf-login-");

    // 真实 Ego Lite listTaskSpaces() 返回结构：{ id: number, name: string, ownership: "user"|"agent"|"agentDelegatedToUser", recentTabTitles: string[] }（已关闭空间不在列表中）
    const isRealEgoNativeEntry = (
      typeof sp.id === "number" &&
      Number.isInteger(sp.id) &&
      sp.id >= 0 &&
      Array.isArray(sp.recentTabTitles) &&
      sp.state === undefined &&
      sp.tabCount === undefined &&
      sp.tabs === undefined &&
      sp.unmanagedTabCount === undefined &&
      sp.preservedUnmanagedCount === undefined
    );
    if (isRealEgoNativeEntry) {
      if (!KNOWN_OWNERS.has(ownership)) {
        invalidEntries.push("incomplete_or_conflicting_space:" + (name || sid || idx));
        continue;
      }
      if (isLoginSpaceId) {
        busyReasons.push("login_space:" + (name || sid || taskIdStr));
      } else if (ownership === "user" || ownership === "agentDelegatedToUser") {
        busyReasons.push("user_space:" + (name || sid));
      } else {
        busyReasons.push("active_space:" + (name || sid));
      }
      continue;
    }

    const hasExplicitTabCount = sp.tabCount !== undefined;
    const hasTabsList = sp.tabs !== undefined;
    const tabCountValid = (!hasExplicitTabCount || isNonNegInt(sp.tabCount)) && (!hasTabsList || Array.isArray(sp.tabs)) && (hasExplicitTabCount || hasTabsList);
    const tabCountConflict = hasExplicitTabCount && Array.isArray(sp.tabs) && sp.tabCount !== sp.tabs.length;

    const hasUnmanagedA = sp.unmanagedTabCount !== undefined;
    const hasUnmanagedB = sp.preservedUnmanagedCount !== undefined;
    const unmanagedValid = (hasUnmanagedA || hasUnmanagedB) && (!hasUnmanagedA || isNonNegInt(sp.unmanagedTabCount)) && (!hasUnmanagedB || isNonNegInt(sp.preservedUnmanagedCount));
    const unmanagedConflict = hasUnmanagedA && hasUnmanagedB && sp.unmanagedTabCount !== sp.preservedUnmanagedCount;

    if ((!name && !sid) || !KNOWN_OWNERS.has(ownership) || !state || !tabCountValid || tabCountConflict || !unmanagedValid || unmanagedConflict) {
      invalidEntries.push("incomplete_or_conflicting_space:" + (name || sid || idx));
      continue;
    }
    const effTabCnt = Math.max(hasExplicitTabCount ? sp.tabCount : 0, Array.isArray(sp.tabs) ? sp.tabs.length : 0);
    const effUnmanaged = Math.max(hasUnmanagedA ? sp.unmanagedTabCount : 0, hasUnmanagedB ? sp.preservedUnmanagedCount : 0);

    if (isLoginSpaceId) {
      busyReasons.push("login_space:" + (name || sid || taskIdStr));
    } else if (ownership === "user" || ownership === "agentDelegatedToUser" || state === "user_control") {
      busyReasons.push("user_space:" + (name || sid));
    } else if (!IDLE_STATES.has(state) || effUnmanaged > 0 || effTabCnt > 0) {
      busyReasons.push("active_space:" + (name || sid));
    }
  }
  if (invalidEntries.length > 0) {
    console.log("VF_INSPECT_SPACES:" + JSON.stringify({
      schemaOk: false,
      invalidReason: invalidEntries.slice(0, 3).join(","),
      total: spaces.length,
      busy: true,
      reasons: invalidEntries.slice(0, 3),
    }));
  } else {
    console.log("VF_INSPECT_SPACES:" + JSON.stringify({
      schemaOk: true,
      total: spaces.length,
      busy: busyReasons.length > 0,
      reasons: busyReasons.slice(0, 5),
    }));
  }
}
"""
    try:
        proc = subprocess.run(cmd, input=inspect_js, capture_output=True, text=True, timeout=8)
        if proc.returncode != 0:
            return {"state": "unknown", "reason": f"探测命令退出码 {proc.returncode}"}
        info = _extract_marker_json(_proc_ego_output(proc), "VF_INSPECT_SPACES:")
        total_val = info.get("total")
        busy_val = info.get("busy")
        reasons_val = info.get("reasons")
        if (
            info.get("schemaOk") is not True
            or not isinstance(total_val, int)
            or isinstance(total_val, bool)
            or total_val < 0
            or not isinstance(busy_val, bool)
            or not isinstance(reasons_val, list)
            or any(not isinstance(item, str) or not item.strip() for item in reasons_val)
            or (busy_val is False and len(reasons_val) > 0)
            or (busy_val is True and len(reasons_val) == 0)
        ):
            return {"state": "unknown", "reason": str(info.get("invalidReason") or "浏览器空间探测回执字段缺失、原始空间状态不完整或标志冲突")}
        if busy_val:
            return {"state": "busy", "reason": ", ".join(reasons_val)}
        return {"state": "idle", "reason": "verified_idle"}
    except subprocess.TimeoutExpired:
        return {"state": "unknown", "reason": "浏览器空间探测超时"}
    except Exception as exc:
        return {"state": "unknown", "reason": sanitize_log_text(exc, 80)}


def recycle_idle_browsers() -> str:
    """带跨进程互斥锁与三态在用检测的温和浏览器释压：无法确认双槽均空闲时一律拒绝退出，指标采样失败绝不谎报为 0。"""
    with browser_operation_lock(blocking=False) as locked:
        if not locked:
            raise RuntimeError("检测到当前有抓取或浏览器任务正在运行，已安全跳过释放内存")

        before = collect_system_metrics()
        raw_before_procs = before.get("egoProcessCount")
        raw_before_mb = before.get("egoMemMb")
        if raw_before_procs is None:
            raise RuntimeError("无法采样当前 Ego Lite 进程状态，为保护在用窗口已安全跳过释放内存")
        before_procs = int(raw_before_procs)
        before_mb = int(raw_before_mb) if raw_before_mb is not None else None
        if before_procs == 0:
            return "当前没有驻留的 Ego Lite 浏览器进程，内存已处于干净状态"

        for sl in ("default", "xhs-backup"):
            probe = _inspect_slot_active_user_work(sl)
            st = probe.get("state")
            if st == "busy":
                raise RuntimeError(f"检测到 {sl} 槽位存在正在扫码或人工使用的窗口（{probe.get('reason')}），已保护跳过关闭浏览器")
            if st != "idle":
                raise RuntimeError(f"无法确认 {sl} 槽位是否空闲（{probe.get('reason')}），为保护在用窗口已跳过释放内存")

        try:
            subprocess.run(
                ["/usr/bin/osascript", "-e", 'tell application "Ego Lite" to quit'],
                capture_output=True,
                timeout=6,
            )
        except Exception:
            pass

        time.sleep(1.5)

        try:
            ps_proc = subprocess.run(
                ["/bin/ps", "-axo", "pid=,comm="],
                capture_output=True,
                text=True,
                env=C_LOCALE_ENV,
                timeout=3,
            )
            if ps_proc.returncode == 0:
                for raw_line in ps_proc.stdout.splitlines():
                    parts = raw_line.strip().split(None, 1)
                    if len(parts) != 2 or not parts[0].isdigit():
                        continue
                    comm = parts[1].strip()
                    if comm.endswith("/Ego Lite") or comm == "Ego Lite":
                        try:
                            os.kill(int(parts[0]), signal.SIGTERM)
                        except Exception:
                            pass
        except Exception:
            pass

        time.sleep(1.8)
        after = collect_system_metrics()
        raw_after_procs = after.get("egoProcessCount")
        raw_after_mb = after.get("egoMemMb")
        if raw_after_procs is None:
            return f"已发送温和退出请求（原 {before_procs} 个进程），但退出后进程复测采样暂不可用，请稍后刷新面板确认"

        after_procs = int(raw_after_procs)
        freed_note = ""
        if before_mb is not None and raw_after_mb is not None:
            freed_mb = max(0, before_mb - int(raw_after_mb))
            freed_note = f"，释放约 {freed_mb} MB 内存"

        if after_procs > 0:
            return (
                f"已发送温和退出请求：浏览器进程由 {before_procs} 个降至 {after_procs} 个{freed_note}"
                f"（剩余进程可能仍在保存状态或由桌面保持）"
            )
        return f"已温和退出全部空闲 Ego Lite 进程（共关闭 {before_procs} 个进程{freed_note}，各槽位登录态完整保留）"


# P0-01：短期指令幂等缓存仅保存脱图后的执行摘要（绝不驻留 base64 二进制大图），并设 180 秒硬过期及关窗联动清理
_EXECUTED_CMD_CACHE: OrderedDict[str, tuple[float, str, dict]] = OrderedDict()
MAX_EXECUTED_CMD_CACHE = 64
EXECUTED_CMD_CACHE_TTL_SEC = 180.0


def _prune_executed_cmd_cache(purge_slot_key: str = "") -> None:
    now_mono = time.monotonic()
    for cid in list(_EXECUTED_CMD_CACHE.keys()):
        exp_mono, slot_tag, _ = _EXECUTED_CMD_CACHE[cid]
        if now_mono >= exp_mono or (purge_slot_key and slot_tag == purge_slot_key):
            _EXECUTED_CMD_CACHE.pop(cid, None)


def _report_command_with_retry(base_url: str, api_key: str, report_payload: dict) -> bool:
    last_err: Exception | None = None
    for attempt in range(2):
        try:
            post_workbench(base_url, api_key, "ops.reportWorkerCommand", report_payload)
            return True
        except Exception as exc:
            last_err = exc
            if attempt == 0:
                time.sleep(1.2)
    if last_err:
        log(f"回执上报重试仍失败 ({report_payload.get('commandId')}): {last_err}")
    return False


def handle_control_command(base_url: str, api_key: str, host: str, cmd_obj: dict) -> None:
    cmd_id = str(cmd_obj.get("id") or "").strip()
    if not cmd_id:
        return
    claim_id = str(cmd_obj.get("claimId") or "").strip()
    cmd_type = str(cmd_obj.get("command") or "").strip()
    platform = str(cmd_obj.get("platform") or "").strip()
    slot = str(cmd_obj.get("slot") or "default").strip()
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    qr_session_id = str(cmd_obj.get("qrSessionId") or "").strip()
    capture_cmd_id = str(cmd_obj.get("captureCommandId") or "").strip()
    slot_tag = f"{platform}:{clean_slot}" if platform else ""

    _prune_executed_cmd_cache()
    if cmd_id in _EXECUTED_CMD_CACHE:
        log(f"检测到重投指令 {cmd_id}，直接重发脱图缓存回执（跳过重复执行）")
        cached_payload = dict(_EXECUTED_CMD_CACHE[cmd_id][2])
        if claim_id:
            cached_payload["claimId"] = claim_id
        _report_command_with_retry(base_url, api_key, cached_payload)
        return

    log(f"收到工作台远程控制指令 {cmd_id}: {cmd_type} | platform={platform} | slot={slot}")

    # P1-13：若指令携带 cancelRequestedAt 取消标记，节点在执行前直接中止，绝不重跑浏览器截图或核验
    if cmd_obj.get("cancelRequestedAt"):
        log(f"指令 {cmd_id} 已携带取消标记，跳过浏览器执行直接回报")
        cancel_report = {
            "commandId": cmd_id,
            **({"claimId": claim_id} if claim_id else {}),
            "status": "failed",
            "host": host,
            "error": "指令已在执行前被取消",
            **(
                {
                    "verified": False,
                    "verifiedPlatform": platform,
                    "verifiedSlot": clean_slot,
                    **({"captureCommandId": capture_cmd_id} if capture_cmd_id else {}),
                }
                if cmd_type == "verify_login"
                else {}
            ),
        }
        _report_command_with_retry(base_url, api_key, cancel_report)
        return

    report_payload: dict
    try:
        qr_data_url = ""
        extra_fields: dict = {}
        if cmd_type == "open_platform":
            open_res = open_platform_on_macmini(platform, slot)
            if isinstance(open_res, dict):
                summary = str(open_res.get("summary") or "")
                if isinstance(open_res.get("screenLocked"), bool):
                    extra_fields["screenLocked"] = open_res["screenLocked"]
                if open_res.get("alreadyLoggedIn"):
                    extra_fields["alreadyLoggedIn"] = True
                    extra_fields["verifiedAt"] = datetime.now(SH_TZ).isoformat()
                    open_nick = sanitize_account_nickname(open_res.get("accountName"))
                    if open_nick:
                        extra_fields["verifiedAccountName"] = open_nick
                        extra_fields["verifiedAccountSlot"] = clean_slot
                if open_res.get("finalUrl"):
                    extra_fields["finalUrl"] = open_res["finalUrl"]
            else:
                summary = str(open_res or "")
        elif cmd_type == "capture_login_qr":
            _prune_executed_cmd_cache(purge_slot_key=slot_tag)
            qr_res = capture_platform_login_qr(platform, slot, qr_session_id=qr_session_id, capture_cmd_id=cmd_id)
            summary = qr_res["summary"]
            qr_data_url = qr_res.get("qrImageDataUrl") or ""
            if qr_res.get("alreadyLoggedIn"):
                extra_fields["alreadyLoggedIn"] = True
                extra_fields["verifiedAt"] = datetime.now(SH_TZ).isoformat()
                qr_nick = sanitize_account_nickname(qr_res.get("accountName"))
                if qr_nick:
                    extra_fields["verifiedAccountName"] = qr_nick
                    extra_fields["verifiedAccountSlot"] = clean_slot
                if qr_res.get("finalUrl"):
                    extra_fields["finalUrl"] = qr_res["finalUrl"]
        elif cmd_type == "verify_login":
            summary, verified_ok = verify_platform_login(
                platform,
                slot,
                allow_probe_open=False,
                qr_session_id=qr_session_id,
                capture_cmd_id=capture_cmd_id,
            )
            now_ver_iso = datetime.now(SH_TZ).isoformat()
            extra_fields["verified"] = verified_ok
            extra_fields["verifiedPlatform"] = platform
            extra_fields["verifiedSlot"] = clean_slot
            extra_fields["verifiedAt"] = now_ver_iso
            if capture_cmd_id:
                extra_fields["captureCommandId"] = capture_cmd_id
            if verified_ok:
                _prune_executed_cmd_cache(purge_slot_key=slot_tag)
        elif cmd_type == "close_login_tab":
            _prune_executed_cmd_cache(purge_slot_key=slot_tag)
            summary = close_platform_login_tab(platform, slot, qr_session_id=qr_session_id, capture_cmd_id=capture_cmd_id)
        elif cmd_type == "recycle_browsers":
            summary = recycle_idle_browsers()
        elif cmd_type == "refresh_metrics":
            summary = "已实时采集 Mac mini 机器负载与六平台登录状态"
            schedule_background_nickname_discovery(base_url, api_key, host)
        else:
            summary = f"已忽略未知指令 {cmd_type}"

        health_snapshot = safe_collect_metrics_and_health()
        # P0-02 & P0-05 & P1-3：当实时核验（verify_login，或经过非验证页与内容双确认的 capture_login_qr / open_platform alreadyLoggedIn）已确认在线时，
        # 严格只取归属 clean_slot 的已隔离昵称映射（accountNamesBySlot[clean_slot]），严禁把被动探测在另一槽看到的 accountName 误贴到 clean_slot！
        if (cmd_type == "verify_login" and extra_fields.get("verified") is True) or (
            cmd_type in ("capture_login_qr", "open_platform") and extra_fields.get("alreadyLoggedIn") is True
        ):
            ver_ts = str(extra_fields.get("verifiedAt") or datetime.now(SH_TZ).isoformat())
            if platform == "xiaohongshu":
                xhs_map = dict(health_snapshot.get("xhsAccounts") or {})
                prev_xhs_slot = dict(xhs_map.get(clean_slot) or {})
                eff_xhs_nick = sanitize_account_nickname(extra_fields.get("verifiedAccountName") or prev_xhs_slot.get("accountName"))
                xhs_map[clean_slot] = {
                    **({"accountName": eff_xhs_nick} if eff_xhs_nick else {}),
                    "status": "ok",
                    "slot": clean_slot,
                    "platform": "xiaohongshu",
                    "lastSuccessAt": ver_ts,
                    "checkedAt": ver_ts,
                    "verifiedAt": ver_ts,
                }
                health_snapshot["xhsAccounts"] = xhs_map
            elif platform in PLATFORM_LOGIN_URLS:
                prev_plat_obj = dict(health_snapshot.get(f"{platform}Account") or {})
                saved_plat_rec = load_platform_accounts_state().get(platform)
                merged_by_slot = {
                    **_extract_plat_slot_nick_map(saved_plat_rec),
                    **_extract_plat_slot_nick_map(prev_plat_obj),
                }
                explicit_ver_nick = sanitize_account_nickname(extra_fields.get("verifiedAccountName"))
                if explicit_ver_nick:
                    merged_by_slot[clean_slot] = explicit_ver_nick
                slot_bound_nick = merged_by_slot.get(clean_slot, "")
                if slot_bound_nick:
                    extra_fields["verifiedAccountName"] = slot_bound_nick
                    extra_fields["verifiedAccountSlot"] = clean_slot
                health_snapshot[f"{platform}Account"] = {
                    **({"accountNamesBySlot": merged_by_slot} if merged_by_slot else {}),
                    **({"accountName": slot_bound_nick, "accountNameSlot": clean_slot} if slot_bound_nick else {}),
                    "status": "ok",
                    "slot": clean_slot,
                    "platform": platform,
                    "checkedAt": ver_ts,
                    "verifiedAt": ver_ts,
                }

        report_payload = {
            "commandId": cmd_id,
            **({"claimId": claim_id} if claim_id else {}),
            "status": "succeeded",
            "host": host,
            "resultSummary": sanitize_log_text(summary, 220),
            **extra_fields,
            **health_snapshot,
        }
        if qr_data_url:
            report_payload["qrImageDataUrl"] = qr_data_url
        log(f"远程指令 {cmd_id} 执行完成: {summary}")
    except Exception as exc:
        safe_err = sanitize_log_text(exc, 200)
        log(f"远程指令 {cmd_id} 执行失败: {safe_err}")
        report_payload = {
            "commandId": cmd_id,
            **({"claimId": claim_id} if claim_id else {}),
            "status": "failed",
            "host": host,
            "error": safe_err,
            **(
                {
                    "verified": False,
                    "verifiedPlatform": platform,
                    "verifiedSlot": clean_slot,
                    **({"captureCommandId": capture_cmd_id} if capture_cmd_id else {}),
                }
                if cmd_type == "verify_login"
                else {}
            ),
            **safe_collect_metrics_and_health(),
        }

    _report_command_with_retry(base_url, api_key, report_payload)

    # 发送完毕后立即剥离内存中的二维码图像数据，只缓存无图的轻量回执以防重投，杜绝节点驻留历史二维码图片 (P0-01)
    cache_copy = {k: v for k, v in report_payload.items() if k != "qrImageDataUrl"}
    if cmd_type != "capture_login_qr":
        _EXECUTED_CMD_CACHE[cmd_id] = (time.monotonic() + EXECUTED_CMD_CACHE_TTL_SEC, slot_tag, cache_copy)
        while len(_EXECUTED_CMD_CACHE) > MAX_EXECUTED_CMD_CACHE:
            _EXECUTED_CMD_CACHE.popitem(last=False)


_PROCESSED_RESET_KEYS: OrderedDict[str, bool] = OrderedDict()
_PROCESSED_SPACE_REQ_IDS: OrderedDict[str, bool] = OrderedDict()


def handle_remote_space_inspection_request(base_url: str, api_key: str, host: str, req_obj: dict) -> None:
    """响应云端工作台下发的每周定时/手动磁盘缓存与飞书空间体检或安全白名单缓存清理指令。"""
    req_id = str(req_obj.get("requestId") or "").strip()
    if not req_id or req_id in _PROCESSED_SPACE_REQ_IDS:
        return
    _PROCESSED_SPACE_REQ_IDS[req_id] = True
    while len(_PROCESSED_SPACE_REQ_IDS) > 64:
        _PROCESSED_SPACE_REQ_IDS.popitem(last=False)

    mode = "clean" if str(req_obj.get("mode") or "") == "clean" else "inspect"
    targets = [str(x).strip() for x in (req_obj.get("targets") or []) if str(x).strip() in ("jianying_cache", "app_cache")]
    large_mb = max(10, min(20480, int(req_obj.get("largeFileThresholdMb") or 500)))
    auto_clean = bool(req_obj.get("autoCleanSafeCache"))
    inspector_py = Path(__file__).resolve().parent / "vf-space-cleanup-inspector.py"
    if not inspector_py.is_file():
        log(f"未找到空间巡检脚本 {inspector_py}，略过远程请求 {req_id}")
        return
    cmd = [sys.executable, str(inspector_py), "--mode", mode, "--large-file-mb", str(large_mb)]
    if mode == "clean":
        if not targets:
            log(f"拒绝执行未指定白名单目标的远程清理指令 {req_id}")
            return
        cmd.extend(["--targets", ",".join(targets)])
    elif auto_clean:
        cmd.append("--auto-clean-safe")

    log(f"开始执行空间巡检指令 {req_id} (mode={mode})")
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
        parsed = json.loads((proc.stdout or "").strip() or "{}")
        if proc.returncode != 0 or not parsed.get("ok"):
            log(f"空间巡检指令 {req_id} 执行未通过: {(proc.stderr or proc.stdout or '')[:180]}")
            return
        post_workbench(
            base_url,
            api_key,
            "ops.reportSpaceInspection",
            {
                **parsed,
                "requestId": req_id,
                "trigger": str(req_obj.get("trigger") or ("clean" if mode == "clean" else "manual")),
                "slotKey": str(req_obj.get("slotKey") or ""),
                "triggeredBy": str(req_obj.get("requestedBy") or "Mac mini 节点"),
                "host": parsed.get("host") or host,
            },
            timeout_s=20,
        )
        log(f"空间巡检指令 {req_id} 已上报完成")
    except Exception as exc:
        log(f"空间巡检指令 {req_id} 上报失败: {sanitize_log_text(exc, 160)}")
_CACHED_RESET_RESULTS: OrderedDict[str, dict] = OrderedDict()
MAX_PROCESSED_RESET_KEYS = 96


def process_account_resets(base_url: str, api_key: str, host: str, resets: list) -> None:
    if not isinstance(resets, list) or not resets:
        return
    pending_sync_entries: list[tuple[str, dict]] = []
    handled_any = False
    for item in resets:
        if not isinstance(item, dict):
            continue
        plat = str(item.get("platform") or "").strip()
        sl = str(item.get("slot") or "default").strip()
        clean_sl = "xhs-backup" if sl == "xhs-backup" else "default"
        req_at = str(item.get("requestedAt") or "").strip()
        req_id = str(item.get("requestId") or "").strip()
        if not plat:
            continue
        dedup_key = f"{plat}:{clean_sl}:{req_id or req_at}" if (req_id or req_at) else ""
        if dedup_key and dedup_key in _PROCESSED_RESET_KEYS:
            continue
        if dedup_key and dedup_key in _CACHED_RESET_RESULTS:
            cached_entry = _CACHED_RESET_RESULTS[dedup_key]
        else:
            # P1-14 / P2-20：若浏览器锁正被抓取或其他控制操作占用，严禁在未核验情况下把账号写为挂起，保留到锁空闲后再执行核验
            with browser_operation_lock(blocking=False) as locked:
                if not locked:
                    log(f"浏览器锁正忙，延后执行账号恢复核验 ({plat}:{clean_sl})，不改写本地状态")
                    continue
                mark_local_pending_account_verify(plat, clean_sl, req_id)
                msg, ok_verified = verify_platform_login(
                    plat, clean_sl, request_id=req_id, allow_probe_open=True, _already_locked=True
                )
                ver_iso = datetime.now(SH_TZ).isoformat()
                if not ok_verified:
                    restore_local_blocked_account_state(plat, clean_sl, msg, req_id)
            cached_entry = {
                "platform": plat,
                "slot": clean_sl,
                "requestId": req_id,
                "verified": bool(ok_verified),
                "verifiedAt": ver_iso,
                "message": msg,
            }
            if dedup_key:
                _CACHED_RESET_RESULTS[dedup_key] = cached_entry
                while len(_CACHED_RESET_RESULTS) > MAX_PROCESSED_RESET_KEYS:
                    _CACHED_RESET_RESULTS.popitem(last=False)
            log(f"响应后台状态重置核验 ({plat}:{clean_sl}) -> verified={ok_verified} | {msg}")
        pending_sync_entries.append((dedup_key, cached_entry))
        handled_any = True

    if not handled_any:
        return
    try:
        hb_health = safe_collect_metrics_and_health()
        # P2-20：显式叠加上报本次或缓存待重发的权威实时核验结果（含 slot、verifiedAt 与 resetRequestId），避免浏览器 SQLite 尚未落盘时被被动探针覆盖为挂起
        for _dk, entry in pending_sync_entries:
            e_plat = entry["platform"]
            e_slot = entry["slot"]
            e_req = entry["requestId"]
            e_ver_ts = entry["verifiedAt"]
            if entry["verified"]:
                if e_plat == "xiaohongshu":
                    xhs_map = dict(hb_health.get("xhsAccounts") or {})
                    xhs_map[e_slot] = {
                        "status": "ok",
                        "slot": e_slot,
                        "lastSuccessAt": e_ver_ts,
                        "verifiedAt": e_ver_ts,
                        **({"resetRequestId": e_req} if e_req else {}),
                    }
                    hb_health["xhsAccounts"] = xhs_map
                elif e_plat in PLATFORM_LOGIN_URLS:
                    hb_health[f"{e_plat}Account"] = {
                        "status": "ok",
                        "slot": e_slot,
                        "checkedAt": e_ver_ts,
                        "verifiedAt": e_ver_ts,
                        **({"resetRequestId": e_req} if e_req else {}),
                    }
        hb_ack = post_workbench(base_url, api_key, "ops.workerHeartbeat", {
            "workerId": _ACTIVE_WORKER_ID,
            "host": host,
            "state": "idle",
            **hb_health,
            "claimNext": False,
        })
        if isinstance(hb_ack, dict) and hb_ack.get("ok") is True:
            remaining_resets = hb_ack.get("accountResets") if isinstance(hb_ack.get("accountResets"), list) else []
            still_pending_reqs = {
                f"{str(r.get('platform') or '').strip()}:{'xhs-backup' if str(r.get('slot') or '').strip() == 'xhs-backup' else 'default'}:{str(r.get('requestId') or r.get('requestedAt') or '').strip()}"
                for r in remaining_resets
                if isinstance(r, dict)
            }
            for dk, _entry in pending_sync_entries:
                if dk and dk not in still_pending_reqs:
                    _PROCESSED_RESET_KEYS[dk] = True
                    _CACHED_RESET_RESULTS.pop(dk, None)
                    while len(_PROCESSED_RESET_KEYS) > MAX_PROCESSED_RESET_KEYS:
                        _PROCESSED_RESET_KEYS.popitem(last=False)
    except Exception as exc:
        log(f"状态重置核验后同步心跳失败（下次轮询将自动重发缓存的权威核验结果）: {exc}")


def drain_control_commands_nonblocking(
    base_url: str,
    api_key: str,
    host: str,
    max_items: int = 4,
    only_read_only: bool = False,
) -> None:
    """在连续队列任务间隙（only_read_only=False）或长抓取持锁执行期间（only_read_only=True）处理控制指令，保证只读刷新实时响应、浏览器操作不因锁忙失败 (P1-14)。"""
    for _ in range(max_items):
        try:
            poll_input: dict = {"workerId": _ACTIVE_WORKER_ID, "waitMs": 0}
            if only_read_only:
                poll_input["onlyReadOnly"] = True
            resp = post_workbench(
                base_url,
                api_key,
                "ops.pollWorkerCommands",
                poll_input,
                timeout_s=10,
            )
            if not only_read_only:
                resets = resp.get("accountResets") if isinstance(resp, dict) else []
                if isinstance(resets, list) and resets:
                    process_account_resets(base_url, api_key, host, resets)
                space_req = resp.get("spaceInspectionRequest") if isinstance(resp, dict) else None
                if isinstance(space_req, dict) and space_req.get("requestId"):
                    handle_remote_space_inspection_request(base_url, api_key, host, space_req)
            commands = resp.get("commands") if isinstance(resp, dict) else []
            if not isinstance(commands, list) or not commands:
                break
            for cmd_obj in commands:
                if isinstance(cmd_obj, dict) and cmd_obj.get("id"):
                    handle_control_command(base_url, api_key, host, cmd_obj)
        except Exception:
            break


_LAST_IDLE_TOPIC_ENRICH_MONO = 0.0
_IDLE_TOPIC_ENRICH_LOCK = threading.Lock()


def _maybe_run_idle_topic_enrichment(base_url: str, api_key: str) -> None:
    """在空闲轮询间隙以独立后台线程持续重传待确认封面，并低频补齐新收录缺失的封面、中文标题与一段话 AI 总结。"""
    global _LAST_IDLE_TOPIC_ENRICH_MONO
    if os.environ.get("VF_DISABLE_IDLE_TOPIC_ENRICH") == "1":
        return
    if _IDLE_TOPIC_ENRICH_LOCK.locked():
        return

    scripts_dir = str(Path(__file__).resolve().parent)
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)
    try:
        from vf_topic_ai_analyzer import (  # type: ignore
            flush_pending_cover_uploads,
            has_pending_cover_uploads,
            resolve_gemini_api_key,
            run_backfill_once,
        )
    except Exception:
        return

    has_due_covers = has_pending_cover_uploads(due_only=True)
    now_m = time.monotonic()
    min_interval = 25.0 if has_due_covers else 65.0
    if now_m - _LAST_IDLE_TOPIC_ENRICH_MONO < min_interval:
        return

    enabled_explicit = os.environ.get("VF_ENABLE_IDLE_TOPIC_ENRICH") == "1"
    has_gkey = bool(resolve_gemini_api_key())
    if not has_due_covers and not enabled_explicit and not has_gkey:
        return

    if not _IDLE_TOPIC_ENRICH_LOCK.acquire(blocking=False):
        return
    _LAST_IDLE_TOPIC_ENRICH_MONO = now_m

    def _bg_enrich_worker() -> None:
        try:
            flush_res = flush_pending_cover_uploads(
                base_url=base_url,
                workbench_api_key=api_key,
                log_fn=log,
            )
            if int(flush_res.get("confirmed") or 0) > 0:
                log(f"空闲封面重传确认落盘 {flush_res['confirmed']} 张（剩余待重试 {flush_res.get('remaining', 0)} 张）")
            if enabled_explicit or has_gkey:
                allow_idle_ego = os.environ.get("VF_IDLE_EGO_COVER_RECOVERY", "1") == "1" and os.environ.get("VF_DISABLE_EGO_COVER_RECOVERY") != "1"
                res = run_backfill_once(
                    base_url=base_url,
                    workbench_api_key=api_key,
                    limit=2,
                    allow_ego_cover_recovery=allow_idle_ego,
                    max_ego_recoveries=1,
                    log_fn=log,
                )
                processed_cnt = int(res.get("processed") or 0)
                if processed_cnt > 0:
                    rem_cnt = max(0, int(res.get("totalPending") or 0) - processed_cnt)
                    log(f"空闲补齐完成 {processed_cnt} 条选题封面/AI总结（剩余待补齐约 {rem_cnt} 条）")
        except Exception as exc:
            log(f"空闲选题 AI 补齐略过: {sanitize_log_text(exc, 120)}")
        finally:
            try:
                _IDLE_TOPIC_ENRICH_LOCK.release()
            except Exception:
                pass

    try:
        threading.Thread(target=_bg_enrich_worker, name="vf-idle-topic-enrich", daemon=True).start()
    except Exception:
        try:
            _IDLE_TOPIC_ENRICH_LOCK.release()
        except Exception:
            pass


def run_monitor_once(base_url: str, api_key: str) -> bool:
    """仅主采集机空闲时处理一个任务。账号和浏览器锁由对应采集器负责。"""
    if _ACTIVE_WORKER_ID != "macmini":
        return False
    # 已有任务占用浏览器时不领单，不消耗关键词轮次。实际访问时采集器还会再次加锁。
    with browser_operation_lock(blocking=False) as available:
        if not available:
            return False
    worker = {"workerId": _ACTIVE_WORKER_ID}
    job = post_workbench(base_url, api_key, "hotMonitor.claim", worker).get("job")
    if not job:
        return False
    try:
        if job["platform"] in ("douyin", "bilibili", "xiaohongshu"):
            from vf_monitor_cn import collect
        else:
            from vf_monitor_global import collect
        result = collect(job)
    except Exception:
        result = {"rows": [], "error": "采集器执行失败"}
    payload = {**worker, "id": job["id"], "result": result}
    try:
        post_workbench(base_url, api_key, "hotMonitor.report", payload)
    except Exception:
        post_workbench(base_url, api_key, "hotMonitor.report", payload)
    return True


def sleep_with_command_polling(base_url: str, api_key: str, host: str, total_sleep_sec: int) -> bool:
    """
    在低频心跳休眠期间，通过轻量长轮询秒级响应远程控制指令与新入队抓取任务信号。
    返回值：若检测到后台有新入队待领抓取任务需立即提前触发心跳领单，返回 True；正常到点返回 False。
    """
    deadline = time.monotonic() + max(5, total_sleep_sec)
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return False
        wait_ms = int(min(20.0, max(1.0, remaining)) * 1000)
        try:
            resp = post_workbench(
                base_url,
                api_key,
                "ops.pollWorkerCommands",
                {"workerId": _ACTIVE_WORKER_ID, "waitMs": wait_ms},
                timeout_s=max(10, int(wait_ms / 1000) + 10),
            )
            poll_toggles = resp.get("desiredToggles") if isinstance(resp, dict) else None
            if isinstance(poll_toggles, dict):
                apply_duty_desired_toggles(poll_toggles, _ACTIVE_WORKER_ID)
                if poll_toggles.get("scraperWorker") is False or resp.get("demoted") is True:
                    log(f"收到主节点切换待命信号 ({_ACTIVE_WORKER_ID})，立即退出长轮询切入待命心跳")
                    return True
            resets = resp.get("accountResets") if isinstance(resp, dict) else []
            if isinstance(resets, list) and resets:
                process_account_resets(base_url, api_key, host, resets)
            space_req = resp.get("spaceInspectionRequest") if isinstance(resp, dict) else None
            if isinstance(space_req, dict) and space_req.get("requestId"):
                handle_remote_space_inspection_request(base_url, api_key, host, space_req)
            commands = resp.get("commands") if isinstance(resp, dict) else []
            if isinstance(commands, list) and commands:
                for cmd_obj in commands:
                    if isinstance(cmd_obj, dict) and cmd_obj.get("id"):
                        handle_control_command(base_url, api_key, host, cmd_obj)
                    if time.monotonic() >= deadline:
                        return False
            if isinstance(resp, dict) and resp.get("hasQueuedTask"):
                log("收到工作台新入队任务唤醒信号，立即提前执行心跳领单")
                return True
            if not commands and time.monotonic() + 15.0 < deadline:
                if time.monotonic() + 60 < deadline:
                    try:
                        if run_monitor_once(base_url, api_key):
                            continue
                    except Exception:
                        log("热点监测暂不可用，继续处理原有队列")
                _maybe_run_idle_topic_enrichment(base_url, api_key)
        except Exception as exc:
            err_str = str(exc)
            if "HTTP 404" in err_str or "找不到该操作" in err_str:
                time.sleep(min(30.0, max(1.0, deadline - time.monotonic())))
            else:
                time.sleep(min(15.0, max(1.0, deadline - time.monotonic())))


def slot_jitter_seconds(slot_key: str, jitter_minutes: int) -> int:
    if jitter_minutes <= 0:
        return 0
    max_sec = jitter_minutes * 60
    digest = hashlib.sha256(slot_key.encode("utf-8")).hexdigest()
    ratio = int(digest[:8], 16) / 0xFFFFFFFF
    return int(round((ratio * 2.0 - 1.0) * max_sec))


def compute_next_scheduled_run(config: dict, now_dt: datetime, last_slot_key: str = "") -> tuple[datetime | None, str]:
    if not config or not config.get("enabled", True):
        return None, ""

    freq = config.get("frequency") or "weekly"
    run_time = config.get("runTime") or "09:00"
    try:
        hh, mm = [int(x) for x in run_time.split(":")[:2]]
    except Exception:
        hh, mm = 9, 0

    jitter_min = int(config.get("scheduleJitterMinutes") or 0)
    weekdays = set(int(d) for d in (config.get("weekdays") or [3]) if 1 <= int(d) <= 7) or {3}

    # 从前 1 天开始检查，兼容午夜附近负向浮动跨日场景，放宽逾期补跑窗口至 90 分钟
    for day_offset in range(-1, 16):
        day = (now_dt + timedelta(days=day_offset)).date()
        iso_weekday = day.isoweekday()

        if freq in ("weekly", "twice_weekly") and iso_weekday not in weekdays:
            continue
        if freq == "every_3_days" and (day.toordinal() % 3 != 0):
            continue

        slot_key = f"{freq}:{day.isoformat()}:{hh:02d}:{mm:02d}"
        if slot_key == last_slot_key:
            continue

        base_dt = datetime(day.year, day.month, day.day, hh, mm, 0, tzinfo=SH_TZ)
        scheduled_dt = base_dt + timedelta(seconds=slot_jitter_seconds(slot_key, jitter_min))

        if scheduled_dt >= now_dt - timedelta(minutes=90):
            return scheduled_dt, slot_key

    return None, ""


def compute_next_scheduled_rule_plan(
    config: dict,
    now_dt: datetime,
    executed_rule_slots: dict | None = None,
    legacy_last_slot: str = "",
) -> tuple[datetime | None, str, dict | None]:
    if not config or not isinstance(config, dict):
        return None, "", None
    rules = config.get("rules")
    if not isinstance(rules, list) or len(rules) == 0:
        dt, sk = compute_next_scheduled_run(config, now_dt, legacy_last_slot)
        return dt, sk, None

    exec_map = executed_rule_slots if isinstance(executed_rule_slots, dict) else {}
    best_dt: datetime | None = None
    best_slot_key = ""
    best_rule: dict | None = None

    for idx, rule in enumerate(rules):
        if not isinstance(rule, dict) or not rule.get("enabled", True):
            continue
        rule_id = str(rule.get("id") or f"rule-{idx}").strip() or f"rule-{idx}"
        freq = rule.get("frequency") or "weekly"
        run_time = rule.get("runTime") or "09:00"
        try:
            hh, mm = [int(x) for x in str(run_time).split(":")[:2]]
        except Exception:
            hh, mm = 9, 0
        jitter_min = int(rule.get("scheduleJitterMinutes") or 0)
        weekdays = set(int(d) for d in (rule.get("weekdays") or [3]) if 1 <= int(d) <= 7) or {3}
        last_for_rule = str(exec_map.get(rule_id) or "")

        for day_offset in range(-1, 16):
            day = (now_dt + timedelta(days=day_offset)).date()
            iso_weekday = day.isoweekday()
            if freq in ("weekly", "twice_weekly") and iso_weekday not in weekdays:
                continue
            if freq == "every_3_days" and (day.toordinal() % 3 != 0):
                continue
            rule_slot_key = f"{rule_id}:{freq}:{day.isoformat()}:{hh:02d}:{mm:02d}"
            if rule_slot_key == last_for_rule:
                continue
            base_dt = datetime(day.year, day.month, day.day, hh, mm, 0, tzinfo=SH_TZ)
            scheduled_dt = base_dt + timedelta(seconds=slot_jitter_seconds(rule_slot_key, jitter_min))
            if scheduled_dt >= now_dt - timedelta(minutes=90):
                if best_dt is None or scheduled_dt < best_dt:
                    best_dt = scheduled_dt
                    best_slot_key = rule_slot_key
                    best_rule = rule
                break

    return best_dt, best_slot_key, best_rule


def compute_heartbeat_delay_seconds(config: dict) -> int:
    interval_min = max(5, min(360, int((config or {}).get("heartbeatIntervalMinutes") or 60)))
    jitter_min = max(0, min(interval_min // 2, int((config or {}).get("heartbeatJitterMinutes") if config and "heartbeatJitterMinutes" in config else 10)))
    low = max(60, (interval_min - jitter_min) * 60)
    high = max(low, (interval_min + jitter_min) * 60)
    return random.randint(low, high)


PUBLIC_COOKIE_FREE_PLATFORMS = {"github", "hellogithub", "website"}


def _youtube_task_requires_login(rule_mode: str = "", task_kind: str = "") -> bool:
    return rule_mode in ("feed", "favorites") or task_kind in ("overseas_feed", "youtube_favorites")


def is_platform_locally_blocked(
    platform: str,
    xhs_slots: dict,
    plat_state: dict,
    server_worker: dict | None = None,
    rule_mode: str = "",
    task_kind: str = "",
) -> bool:
    if platform in PUBLIC_COOKIE_FREE_PLATFORMS:
        return False
    if platform == "youtube" and not _youtube_task_requires_login(rule_mode, task_kind):
        return False
    if platform == "xiaohongshu":
        s1 = (xhs_slots.get("default") or {}).get("status") if isinstance(xhs_slots.get("default"), dict) else ""
        s2 = (xhs_slots.get("xhs-backup") or {}).get("status") if isinstance(xhs_slots.get("xhs-backup"), dict) else ""
        if s1 in ("blocked", "pending_verify") and s2 in ("blocked", "pending_verify"):
            return True
        if isinstance(server_worker, dict):
            srv_xhs = server_worker.get("xhsAccounts")
            if isinstance(srv_xhs, dict):
                if srv_xhs.get("level") == "error":
                    return True
                srv_slots = srv_xhs.get("slots")
                if isinstance(srv_slots, list) and srv_slots and all(
                    isinstance(ent, dict) and (ent.get("status") == "blocked" or ent.get("pendingVerification"))
                    for ent in srv_slots
                ):
                    return True
        return False
    info = plat_state.get(platform) if isinstance(plat_state.get(platform), dict) else {}
    if info.get("status") in ("blocked", "pending_verify", "offline"):
        return True
    if isinstance(server_worker, dict):
        srv_acc = server_worker.get(f"{platform}Account")
        if isinstance(srv_acc, dict):
            if srv_acc.get("level") == "error" or srv_acc.get("status") in ("blocked", "offline", "error") or srv_acc.get("pendingVerification"):
                return True
    return False


def execute_claimed_task(base_url: str, api_key: str, task: dict, scraper_cmd: str) -> dict | None:
    task_id = task.get("id", "")
    attempt_id = str(task.get("attemptId") or "").strip()
    attempt_payload = {"attemptId": attempt_id} if attempt_id else {}
    title = task.get("title", "抓取任务")
    platforms = task.get("platforms") or []
    keywords = task.get("keywords") or []
    is_summary_task = bool(task.get("ruleMode") == "summary" or task.get("kind") == "topic_summary")
    log(f"开始串行执行队列任务 {task_id} (attempt={attempt_id or '1'}): {title} | 模式={'选题总结' if is_summary_task else '抓取'} | 平台={platforms}")

    def _fail_unconfirmed_startup(reason: str) -> dict | None:
        log(f"⚠️ 队列任务 {task_id} 启动前向工作台确认失败 ({reason})，安全中止并按本次执行编号补报失败")
        try:
            fail_res = post_workbench(base_url, api_key, "ops.updateWorkerTask", {
                "taskId": task_id,
                **attempt_payload,
                "linkedRunId": task_id,
                "status": "failed",
                "error": f"任务启动前向工作台确认活跃运行态失败：{reason}",
                **safe_collect_metrics_and_health(),
                "claimNext": True,
            })
            if isinstance(fail_res, dict) and not fail_res.get("ignoredTerminalUpdate"):
                return fail_res.get("nextTask")
        except Exception:
            pass
        return None

    try:
        start_progress_msg = (
            "正在汇总本周参考库素材并生成候选选题简报…"
            if is_summary_task
            else f"已启动任务：{', '.join(platforms)}（共 {len(keywords)} 个关键词）"
        )
        start_res = post_workbench(base_url, api_key, "ops.updateWorkerTask", {
            "taskId": task_id,
            **attempt_payload,
            "status": "running",
            "progress": start_progress_msg,
            "progressPercent": 15,
        })
    except Exception as exc:
        err_s = str(exc)
        if any(tok in err_s for tok in ("HTTP 404", "HTTP 409", "TASK_ATTEMPT_INACTIVE", "找不到该队列任务", "已取消", "已结束")):
            log(f"队列任务 {task_id} 启动前已取消或结束 ({sanitize_log_text(exc, 120)})，跳过执行")
            return None
        return _fail_unconfirmed_startup(sanitize_log_text(exc, 140))

    if not isinstance(start_res, dict):
        return _fail_unconfirmed_startup("响应格式非对象")
    start_t = start_res.get("task")
    start_tid = str(start_t.get("id") or "") if isinstance(start_t, dict) else ""
    start_tstatus = str(start_t.get("status") or "") if isinstance(start_t, dict) else ""
    start_tatt = str(start_t.get("attemptId") or "") if isinstance(start_t, dict) else ""
    if (
        start_res.get("canceled") is True
        or start_res.get("staleAttempt") is True
        or start_res.get("notFound") is True
        or start_res.get("ignoredTerminalUpdate") is True
        or (isinstance(start_t, dict) and (not start_tid or start_tid == task_id) and start_tstatus in ("canceled", "succeeded", "failed"))
    ):
        log(f"队列任务 {task_id} 在启动前已被工作台取消或接替，安全跳过执行")
        return start_res.get("nextTask")
    if (
        start_res.get("ok") is not True
        or not isinstance(start_t, dict)
        or start_tid != task_id
        or start_tstatus != "running"
        or (attempt_id and (not start_tatt or start_tatt != attempt_id))
    ):
        return _fail_unconfirmed_startup("启动回执缺少明确 ok=true 或活跃 task/attemptId 确认")

    if is_summary_task:
        try:
            sys.path.insert(0, str(Path(__file__).resolve().parent))
            from vf_topic_ai_analyzer import run_weekly_topic_summary_task  # type: ignore

            sum_out = run_weekly_topic_summary_task(base_url, api_key, task, log_fn=log)
            wk_lbl = str(sum_out.get("weekLabel") or "本周")
            ref_cnt = int(sum_out.get("analyzedRefCount") or 0)
            prop_cnt = int(sum_out.get("proposalCount") or 0)
            summary_msg = f"已完成 {wk_lbl} 选题简报：分析 {ref_cnt} 条参考 · 生成 {prop_cnt} 个候选提案"
            res = post_workbench(base_url, api_key, "ops.updateWorkerTask", {
                "taskId": task_id,
                **attempt_payload,
                "linkedRunId": task_id,
                "status": "succeeded",
                "progress": summary_msg,
                "resultSummary": summary_msg,
                "progressPercent": 100,
                **safe_collect_metrics_and_health(),
                "claimNext": True,
            })
            log(f"队列选题总结任务 {task_id} 执行完成: {summary_msg}")
            if isinstance(res, dict) and not res.get("ignoredTerminalUpdate"):
                return res.get("nextTask")
            return None
        except Exception as exc:
            safe_exc = sanitize_log_text(exc, 220)
            res = post_workbench(base_url, api_key, "ops.updateWorkerTask", {
                "taskId": task_id,
                **attempt_payload,
                "linkedRunId": task_id,
                "status": "failed",
                "error": f"选题分析总结执行失败：{safe_exc}",
                **safe_collect_metrics_and_health(),
                "claimNext": True,
            })
            log(f"队列选题总结任务 {task_id} 失败: {safe_exc}")
            return res.get("nextTask") if isinstance(res, dict) else None

    if not scraper_cmd:
        time.sleep(1.0)
        res = post_workbench(base_url, api_key, "ops.updateWorkerTask", {
            "taskId": task_id,
            **attempt_payload,
            "status": "succeeded",
            "progress": "节点队列链路校验完成（当前为待机校验模式，未挂载浏览器抓取命令）",
            "resultSummary": "节点接单与回传正常（待挂载实际抓取脚本命令）",
            "progressPercent": 100,
            "claimNext": True,
        })
        log(f"队列任务 {task_id} 联调回执完成")
        return res.get("nextTask")

    env = os.environ.copy()
    env["VF_WORKBENCH_URL"] = base_url
    env["VF_AUTOMATION_API_KEY"] = api_key
    env["VF_TASK_ID"] = task_id
    env["VF_TASK_ATTEMPT_ID"] = attempt_id
    env["VF_TASK_JSON"] = json.dumps(task, ensure_ascii=False)

    with browser_operation_lock(blocking=True):
        try:
            proc = subprocess.Popen(
                shlex.split(scraper_cmd),
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            started_mono = time.monotonic()
            stdout_data = ""
            stderr_data = ""
            while True:
                remaining_sec = 7200.0 - (time.monotonic() - started_mono)
                if remaining_sec <= 0:
                    proc.kill()
                    proc.communicate()
                    raise subprocess.TimeoutExpired(scraper_cmd, 7200)
                try:
                    stdout_data, stderr_data = proc.communicate(timeout=min(10.0, max(0.5, remaining_sec)))
                    break
                except subprocess.TimeoutExpired:
                    # P1-14：长抓取持锁期间仅拉取只读刷新命令（only_read_only=True），将浏览器开窗/扫码与恢复核验保留在队列待抓取完成后安全执行
                    drain_control_commands_nonblocking(base_url, api_key, socket.gethostname(), max_items=2, only_read_only=True)

            if proc.returncode == 0:
                summary_line = (stdout_data or "").strip().splitlines()[-1:] or ["抓取脚本执行完毕"]
                safe_summary = sanitize_log_text(summary_line[0], 200)
                res = post_workbench(base_url, api_key, "ops.updateWorkerTask", {
                    "taskId": task_id,
                    **attempt_payload,
                    "linkedRunId": task_id,
                    "status": "succeeded",
                    "resultSummary": safe_summary,
                    "progressPercent": 100,
                    **safe_collect_metrics_and_health(),
                    "claimNext": True,
                })
                if res.get("canceled") or res.get("staleAttempt") or res.get("ignoredTerminalUpdate"):
                    log(f"队列任务 {task_id} 已由用户取消或接替，保留终态")
                    try:
                        fresh_hb = post_workbench(base_url, api_key, "ops.workerHeartbeat", {
                            "workerId": _ACTIVE_WORKER_ID,
                            "state": "idle",
                            **safe_collect_metrics_and_health(),
                            "claimNext": True,
                        })
                        return fresh_hb.get("claimedTask")
                    except Exception:
                        return None
                log(f"队列任务 {task_id} 执行成功: {safe_summary}")
                return res.get("nextTask")

            err_tail = ((stderr_data or stdout_data or "").strip().splitlines()[-1:] or [f"退出码 {proc.returncode}"])[0]
            safe_err = sanitize_log_text(err_tail, 220)
            res = post_workbench(base_url, api_key, "ops.updateWorkerTask", {
                "taskId": task_id,
                **attempt_payload,
                "linkedRunId": task_id,
                "status": "failed",
                "error": f"抓取脚本异常退出：{safe_err}",
                **safe_collect_metrics_and_health(),
                "claimNext": True,
            })
            log(f"队列任务 {task_id} 执行失败: {safe_err}")
            if res.get("ignoredTerminalUpdate"):
                try:
                    fresh_hb = post_workbench(base_url, api_key, "ops.workerHeartbeat", {
                        "workerId": _ACTIVE_WORKER_ID,
                        "state": "idle",
                        **safe_collect_metrics_and_health(),
                        "claimNext": True,
                    })
                    return fresh_hb.get("claimedTask")
                except Exception:
                    return None
            return res.get("nextTask")
        except Exception as exc:
            safe_exc = sanitize_log_text(exc, 220)
            res = post_workbench(base_url, api_key, "ops.updateWorkerTask", {
                "taskId": task_id,
                **attempt_payload,
                "linkedRunId": task_id,
                "status": "failed",
                "error": f"守护进程调用异常：{safe_exc}",
                **safe_collect_metrics_and_health(),
                "claimNext": True,
            })
            log(f"队列任务 {task_id} 异常: {safe_exc}")
            return res.get("nextTask")


def _is_platform_confirmed_on_server_worker(
    platform: str,
    server_worker: dict | None,
    rule_mode: str = "",
    task_kind: str = "",
) -> bool:
    if platform in PUBLIC_COOKIE_FREE_PLATFORMS:
        return True
    if platform == "youtube" and not _youtube_task_requires_login(rule_mode, task_kind):
        return True
    if not isinstance(server_worker, dict):
        return False
    if platform == "xiaohongshu":
        srv_xhs = server_worker.get("xhsAccounts")
        if not isinstance(srv_xhs, dict) or not srv_xhs:
            return False
        if srv_xhs.get("level") in ("ok", "warning", "idle"):
            return srv_xhs.get("level") != "error"
        slots = srv_xhs.get("slots")
        if isinstance(slots, list) and slots:
            return any(
                isinstance(ent, dict)
                and ent.get("status") in ("ok", "idle")
                and not ent.get("pendingVerification")
                for ent in slots
            )
        return any(
            isinstance(ent, dict)
            and ent.get("status") in ("ok", "idle")
            and not ent.get("pendingVerification")
            for ent in srv_xhs.values()
        )
    srv_acc = server_worker.get(f"{platform}Account")
    if not isinstance(srv_acc, dict) or not srv_acc:
        return platform == "youtube"
    st = srv_acc.get("status")
    if not isinstance(st, str) or st not in ("ok", "online", "healthy", "normal", "idle"):
        return False
    if srv_acc.get("pendingVerification") or srv_acc.get("level") == "error":
        return False
    return True


def run_scheduled_scrape_job(
    base_url: str,
    api_key: str,
    host: str,
    slot_key: str,
    cached_config: dict,
    scraper_cmd: str,
    server_worker: dict | None = None,
    target_rule: dict | None = None,
) -> bool:
    """执行到点的浮动定时抓取任务，返回是否成功（预检与忙碌两次回执均须明确 ok=True 且含目标平台完整非空确认状态，否则安全停止）。"""
    effective_cfg = target_rule if isinstance(target_rule, dict) else cached_config
    rule_id = str(target_rule.get("id") or "").strip() if isinstance(target_rule, dict) else ""
    rule_name = str(target_rule.get("name") or "").strip() if isinstance(target_rule, dict) else ""
    rule_mode = str(target_rule.get("mode") or "").strip() if isinstance(target_rule, dict) else ""
    rule_targets = target_rule.get("targets") if (isinstance(target_rule, dict) and isinstance(target_rule.get("targets"), list)) else []
    rule_meta = {
        **({"ruleId": rule_id} if rule_id else {}),
        **({"ruleName": rule_name} if rule_name else {}),
        **({"ruleMode": rule_mode} if rule_mode else {}),
    }
    run_id = f"sched-{int(time.time())}" + (f"-{rule_id[:16]}" if rule_id else "")
    if rule_mode == "summary":
        try:
            post_workbench(base_url, api_key, "ops.workerHeartbeat", {
                "workerId": _ACTIVE_WORKER_ID,
                "host": host,
                "state": "busy",
                "currentTaskId": run_id,
                "progress": f"正在执行定时选题分析总结 ({rule_name or slot_key})",
                **safe_collect_metrics_and_health(),
                "claimNext": False,
            })
            sys.path.insert(0, str(Path(__file__).resolve().parent))
            from vf_topic_ai_analyzer import run_weekly_topic_summary_task  # type: ignore

            sum_out = run_weekly_topic_summary_task(
                base_url,
                api_key,
                {
                    "id": run_id,
                    "runId": run_id,
                    "kind": "topic_summary",
                    **rule_meta,
                    "triggerSource": "schedule",
                    "summaryConfig": effective_cfg.get("summaryConfig") or {},
                    "aiCuration": (cached_config.get("aiCuration") if isinstance(cached_config, dict) else {}) or {},
                },
                log_fn=log,
            )
            log(
                f"定时选题总结 ({rule_name or slot_key}) 完成："
                f"{sum_out.get('weekLabel')} · 分析 {sum_out.get('analyzedRefCount')} 条 · 生成 {sum_out.get('proposalCount')} 个提案"
            )
            return True
        except Exception as exc:
            safe_exc = sanitize_log_text(exc, 220)
            log(f"定时选题总结异常 ({slot_key}): {safe_exc}")
            try:
                post_workbench(base_url, api_key, "ops.reportJobRun", {
                    "runId": run_id,
                    "jobName": "weekly_topic_summary",
                    "triggerSource": "schedule",
                    **rule_meta,
                    "platforms": [],
                    "status": "failed",
                    "error": f"定时选题总结执行失败：{safe_exc}",
                })
            except Exception:
                pass
            return False

    if not scraper_cmd:
        log(f"定时点 {slot_key} 已触发（当前未配置 --scraper-cmd，跳过实际执行）")
        return True

    cfg_platforms = effective_cfg.get("platforms") or []
    xhs_slots_now = load_xhs_accounts_slots()
    plat_state_now = load_platform_accounts_state()

    # 1) 本机已明确处于风控挂起状态时，无需启动子进程，直接熔断并上报拦截提醒
    locally_blocked = [p for p in cfg_platforms if is_platform_locally_blocked(p, xhs_slots_now, plat_state_now, None, rule_mode=rule_mode)]
    if cfg_platforms and len(locally_blocked) >= len(cfg_platforms):
        hold_msg = f"定时抓取 ({rule_name or slot_key}) 已暂停保护：目标平台 ({', '.join(locally_blocked)}) 本机当前处于风控需验证状态"
        log("⚠️ " + hold_msg)
        try:
            post_workbench(base_url, api_key, "ops.reportJobRun", {
                "runId": run_id,
                "triggerSource": "schedule",
                **rule_meta,
                "platforms": cfg_platforms,
                "status": "blocked",
                "error": hold_msg,
            })
        except Exception:
            pass
        return False

    # 2) 实时向工作台执行预检心跳（必须收到明确 ok=True 且含有效 worker 快照及目标平台状态）
    try:
        probe_resp = post_workbench(base_url, api_key, "ops.workerHeartbeat", {
            "workerId": _ACTIVE_WORKER_ID,
            "host": host,
            "state": "idle",
            **safe_collect_metrics_and_health(),
            "claimNext": False,
        })
    except Exception as exc:
        log(f"⚠️ 定时抓取 ({slot_key}) 预检连接工作台失败（{sanitize_log_text(exc, 120)}），状态不确定，已安全跳过本轮执行")
        return False

    if not isinstance(probe_resp, dict) or probe_resp.get("ok") is not True or not isinstance(probe_resp.get("worker"), dict):
        log(f"⚠️ 定时抓取 ({slot_key}) 预检回执未确认有效（缺少 ok=true 或 worker 快照），已安全跳过本轮执行")
        return False

    latest_srv_worker = probe_resp["worker"]
    runnable_platforms = [
        p for p in cfg_platforms
        if _is_platform_confirmed_on_server_worker(p, latest_srv_worker, rule_mode=rule_mode)
        and not is_platform_locally_blocked(p, xhs_slots_now, plat_state_now, latest_srv_worker, rule_mode=rule_mode)
    ]
    blocked_platforms = [
        p for p in cfg_platforms if is_platform_locally_blocked(p, xhs_slots_now, plat_state_now, latest_srv_worker, rule_mode=rule_mode)
    ]
    if cfg_platforms and not runnable_platforms:
        hold_msg = f"定时抓取 ({slot_key}) 已暂停保护：目标平台 ({', '.join(blocked_platforms or cfg_platforms)}) 当前处于风控需验证或未确认状态"
        log("⚠️ " + hold_msg)
        if blocked_platforms:
            try:
                post_workbench(base_url, api_key, "ops.reportJobRun", {
                    "runId": run_id,
                    "triggerSource": "schedule",
                    **rule_meta,
                    "platforms": cfg_platforms,
                    "status": "blocked",
                    "error": hold_msg,
                })
            except Exception:
                pass
        return False

    # 3) 启动前上报忙碌状态并二次复核回执（忙碌回执同样必须 ok=True 且含目标平台明确可执行状态）
    try:
        busy_resp = post_workbench(base_url, api_key, "ops.workerHeartbeat", {
            "workerId": _ACTIVE_WORKER_ID,
            "host": host,
            "state": "busy",
            "currentTaskId": run_id,
            "progress": f"正在执行定时高赞抓取 ({slot_key})",
            **safe_collect_metrics_and_health(),
            "claimNext": False,
        })
    except Exception as exc:
        log(f"⚠️ 定时抓取 ({slot_key}) 启动前上报忙碌状态失败（{sanitize_log_text(exc, 120)}），已安全取消启动")
        return False

    if not isinstance(busy_resp, dict) or busy_resp.get("ok") is not True or not isinstance(busy_resp.get("worker"), dict):
        log(f"⚠️ 定时抓取 ({slot_key}) 忙碌回执未确认有效（缺少 ok=true 或 worker 快照），已安全取消启动")
        return False

    busy_worker = busy_resp["worker"]
    runnable_platforms = [
        p for p in runnable_platforms
        if _is_platform_confirmed_on_server_worker(p, busy_worker, rule_mode=rule_mode)
        and not is_platform_locally_blocked(p, xhs_slots_now, plat_state_now, busy_worker, rule_mode=rule_mode)
    ]
    if cfg_platforms and not runnable_platforms:
        log(f"⚠️ 定时抓取 ({slot_key}) 启动前复核检测到目标平台已进入风控、待核验或状态缺失，已拦截启动")
        return False

    synthetic_kind = (
        "overseas_feed" if rule_mode == "feed"
        else "youtube_favorites" if rule_mode == "favorites"
        else "target_watch" if rule_mode == "target"
        else "weekly_hot"
    )
    busy_cfg = busy_resp.get("config") if isinstance(busy_resp.get("config"), dict) else {}
    cached_cfg_obj = cached_config if isinstance(cached_config, dict) else {}
    sched_ai_curation = (
        busy_cfg.get("aiCuration")
        if isinstance(busy_cfg.get("aiCuration"), dict)
        else (cached_cfg_obj.get("aiCuration") if isinstance(cached_cfg_obj.get("aiCuration"), dict) else {})
    )
    sched_active_deals = (
        busy_resp.get("activeDeals")
        if isinstance(busy_resp.get("activeDeals"), list)
        else (cached_cfg_obj.get("activeDeals") if isinstance(cached_cfg_obj.get("activeDeals"), list) else [])
    )
    sched_known_yt = (
        busy_resp.get("knownYoutubeIds")
        if isinstance(busy_resp.get("knownYoutubeIds"), list)
        else (probe_resp.get("knownYoutubeIds") if isinstance(probe_resp.get("knownYoutubeIds"), list) else [])
    )
    synthetic_task = {
        "id": run_id,
        "kind": synthetic_kind,
        **rule_meta,
        "triggerSource": "schedule",
        "title": f"定时抓取 · {rule_name}" if rule_name else f"定时高赞抓取 ({slot_key})",
        "platforms": runnable_platforms,
        "keywords": [] if rule_mode in ("feed", "favorites", "target", "trending") else (effective_cfg.get("keywords") or []),
        **({"targets": rule_targets} if rule_targets else {}),
        **({"knownIds": sched_known_yt} if (sched_known_yt and "youtube" in runnable_platforms and rule_mode in ("feed", "favorites")) else {}),
        "thresholds": effective_cfg.get("thresholds") or {},
        "overseas": effective_cfg.get("overseas") or {},
        **({"aiCuration": sched_ai_curation} if sched_ai_curation else {}),
        **({"activeDeals": sched_active_deals} if sched_active_deals else {}),
    }

    with browser_operation_lock(blocking=True):
        try:
            env = os.environ.copy()
            env["VF_WORKBENCH_URL"] = base_url
            env["VF_AUTOMATION_API_KEY"] = api_key
            env["VF_TASK_ID"] = run_id
            env["VF_TASK_JSON"] = json.dumps(synthetic_task, ensure_ascii=False)
            proc = subprocess.Popen(
                shlex.split(scraper_cmd),
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            started_mono = time.monotonic()
            stdout_data = ""
            stderr_data = ""
            while True:
                remaining_sec = 7200.0 - (time.monotonic() - started_mono)
                if remaining_sec <= 0:
                    proc.kill()
                    proc.communicate()
                    raise subprocess.TimeoutExpired(scraper_cmd, 7200)
                try:
                    stdout_data, stderr_data = proc.communicate(timeout=min(10.0, max(0.5, remaining_sec)))
                    break
                except subprocess.TimeoutExpired:
                    # P1-14：定时长抓取执行期间同样每 10 秒分段响应只读刷新，不饿死控制队列也不误跑浏览器指令
                    drain_control_commands_nonblocking(base_url, api_key, host, max_items=2, only_read_only=True)

            if proc.returncode == 0:
                log(f"定时抓取任务 ({slot_key}) 执行成功")
                return True
            combined_out = (stdout_data or "") + "\n" + (stderr_data or "")
            already_reported = "VF_RUN_REPORTED:1" in combined_out
            err_tail = ((stderr_data or stdout_data or "").strip().splitlines()[-1:] or [f"退出码 {proc.returncode}"])[0]
            safe_err = sanitize_log_text(err_tail, 220)
            log(f"定时抓取脚本返回非零 ({proc.returncode}): {safe_err}")
            if not already_reported:
                try:
                    post_workbench(base_url, api_key, "ops.reportJobRun", {
                        "runId": run_id,
                        "triggerSource": "schedule",
                        **rule_meta,
                        "platforms": runnable_platforms,
                        "status": "blocked" if proc.returncode == 42 else "failed",
                        "error": f"定时高赞抓取异常退出：{safe_err}",
                    })
                except Exception:
                    pass
            return False
        except Exception as exc:
            safe_exc = sanitize_log_text(exc, 220)
            log(f"定时抓取脚本异常: {safe_exc}")
            try:
                post_workbench(base_url, api_key, "ops.reportJobRun", {
                    "runId": run_id,
                    "triggerSource": "schedule",
                    **rule_meta,
                    "platforms": runnable_platforms,
                    "status": "failed",
                    "error": f"定时抓取守护异常：{safe_exc}",
                })
            except Exception:
                pass
            return False


_ACTIVE_WORKER_ID = "macmini"


def apply_duty_desired_toggles(toggles: object, worker_id: str) -> None:
    """在 Mac mini 主值班节点同步应用网页下发的后台程序开关（不卸载主心跳进程自身）。"""
    if not isinstance(toggles, dict) or sys.platform != "darwin" or worker_id != "macmini":
        return
    uid = str(os.getuid())
    try:
        p = subprocess.run(["/bin/launchctl", "list"], capture_output=True, text=True, env=C_LOCALE_ENV, timeout=4)
        lctl_out = p.stdout if p.returncode == 0 else ""
    except Exception:
        return
    running_labels = set()
    for line in lctl_out.splitlines():
        parts = line.split()
        if len(parts) >= 3 and parts[0] != "-":
            running_labels.add(parts[2])

    la_dir = Path.home() / "Library" / "LaunchAgents"

    def _sync(label: str, want_on: bool) -> None:
        plist_path = la_dir / f"{label}.plist"
        is_on = label in running_labels
        if want_on and not is_on and plist_path.is_file():
            subprocess.run(["/bin/launchctl", "bootstrap", f"gui/{uid}", str(plist_path)], capture_output=True, timeout=4)
            subprocess.run(["/bin/launchctl", "kickstart", "-k", f"gui/{uid}/{label}"], capture_output=True, timeout=4)
        elif (not want_on) and is_on:
            subprocess.run(["/bin/launchctl", "bootout", f"gui/{uid}/{label}"], capture_output=True, timeout=4)

    for toggle_key, label in (
        ("keepawake", "com.huangbai.keepawake"),
        ("terminalAutoclose", "com.huangbai.terminal-autoclose"),
        ("nasBackup", "com.huangbai.nas-backup"),
        ("dutyAutostart", "com.huangbai.cloudflared-ssh"),
    ):
        val = toggles.get(toggle_key)
        if isinstance(val, bool):
            try:
                _sync(label, val)
            except Exception:
                pass


def main() -> int:
    parser = argparse.ArgumentParser(description="向量森林 Mac mini 1小时浮动心跳与远控队列守护进程")
    parser.add_argument("--url", default=os.environ.get("VF_WORKBENCH_URL", "http://192.168.10.169:4173"), help="工作台地址")
    parser.add_argument("--api-key", default=os.environ.get("VF_AUTOMATION_API_KEY", ""), help="VF_AUTOMATION_API_KEY")
    parser.add_argument("--worker-id", default=os.environ.get("VF_WORKER_ID", ""), help="节点唯一标识（macmini / huangremote）")
    parser.add_argument("--worker-name", default=os.environ.get("VF_WORKER_NAME", "Mac mini 抓取机"), help="前台展示节点名称")
    parser.add_argument("--scraper-cmd", default=os.environ.get("VF_SCRAPER_CMD", ""), help="实际抓取脚本命令（可选）")
    parser.add_argument("--state-file", default=os.environ.get("VF_WORKER_STATE_FILE", str(Path.home() / ".vf-macmini-worker.json")))
    parser.add_argument("--once", action="store_true", help="仅发送一次心跳并处理当前可领任务后退出")
    args = parser.parse_args()

    if not args.api_key:
        print("错误：请通过 --api-key 或环境变量 VF_AUTOMATION_API_KEY 提供密钥", file=sys.stderr)
        return 2

    cleanup_stale_qr_temp_files()
    global _MAIN_DAEMON_ACTIVE, _ACTIVE_WORKER_ID
    if not args.once:
        _MAIN_DAEMON_ACTIVE = True
    host = socket.gethostname()
    host_low = host.lower()
    if args.worker_id.strip():
        _ACTIVE_WORKER_ID = args.worker_id.strip()
    elif "huangmourendemakebukepo" in host_low or "huangmokebukepo" in host_low or "MacBook Pro" in args.worker_name:
        _ACTIVE_WORKER_ID = "huangremote"
    else:
        _ACTIVE_WORKER_ID = "macmini"
    state_path = Path(args.state_file)
    state = load_state(state_path)
    cached_config = state.get("config") or {}
    scraper_enabled = True

    while True:
        now_dt = datetime.now(SH_TZ)
        exec_rule_slots = state.get("executedRuleSlots") if isinstance(state.get("executedRuleSlots"), dict) else {}
        next_sched_dt, slot_key, due_rule = compute_next_scheduled_rule_plan(
            cached_config, now_dt, exec_rule_slots, state.get("lastExecutedSlot", "")
        )
        planned_hb_delay = compute_heartbeat_delay_seconds(cached_config)
        actual_sleep_sec = planned_hb_delay if scraper_enabled else min(planned_hb_delay, 90)
        if scraper_enabled and next_sched_dt:
            sec_to_sched = (next_sched_dt - now_dt).total_seconds()
            if sec_to_sched > 0:
                actual_sleep_sec = max(15, min(planned_hb_delay, int(sec_to_sched) + 2))

        reported_sleep_sec = actual_sleep_sec
        reported_sched_iso = (next_sched_dt.isoformat() if next_sched_dt else "") if scraper_enabled else ""
        latest_server_worker: dict | None = None

        try:
            hb_resp = post_workbench(args.url, args.api_key, "ops.workerHeartbeat", {
                "workerId": _ACTIVE_WORKER_ID,
                "workerName": args.worker_name,
                "host": host,
                "state": "idle",
                "nextHeartbeatInSeconds": actual_sleep_sec,
                "nextScheduledRunAt": reported_sched_iso,
                **safe_collect_metrics_and_health(),
                "claimNext": scraper_enabled,
            })
            desired_toggles = hb_resp.get("desiredToggles") if isinstance(hb_resp, dict) else None
            if isinstance(desired_toggles, dict):
                scraper_enabled = desired_toggles.get("scraperWorker") is not False
                apply_duty_desired_toggles(desired_toggles, _ACTIVE_WORKER_ID)
            if isinstance(hb_resp.get("worker"), dict):
                latest_server_worker = hb_resp["worker"]
                try:
                    sync_server_blocked_for_reprobe(latest_server_worker)
                except Exception:
                    pass
            new_cfg = hb_resp.get("config")
            if isinstance(new_cfg, dict):
                cached_config = new_cfg
                state["config"] = cached_config
                save_state(state_path, state)
                planned_hb_delay = compute_heartbeat_delay_seconds(cached_config)
                now_cfg_dt = datetime.now(SH_TZ)
                exec_rule_slots = state.get("executedRuleSlots") if isinstance(state.get("executedRuleSlots"), dict) else {}
                next_sched_dt, slot_key, due_rule = compute_next_scheduled_rule_plan(
                    cached_config, now_cfg_dt, exec_rule_slots, state.get("lastExecutedSlot", "")
                )
                actual_sleep_sec = planned_hb_delay if scraper_enabled else min(planned_hb_delay, 90)
                if scraper_enabled and next_sched_dt:
                    sec_to_sched = (next_sched_dt - now_cfg_dt).total_seconds()
                    if sec_to_sched > 0:
                        actual_sleep_sec = max(5, min(planned_hb_delay, int(sec_to_sched) + 2))
            elif not scraper_enabled:
                actual_sleep_sec = min(actual_sleep_sec, 90)

            sched_str = ("待命暂停" if not scraper_enabled else (next_sched_dt.strftime("%Y-%m-%d %H:%M") if next_sched_dt else "已暂停"))
            log(f"心跳上报成功 ({_ACTIVE_WORKER_ID}) | 下次唤醒约 {round(actual_sleep_sec / 60, 1)} 分钟后 | 下次定时抓取: {sched_str}")

            hb_resets = hb_resp.get("accountResets") if (scraper_enabled and isinstance(hb_resp, dict)) else []
            if isinstance(hb_resets, list) and hb_resets:
                process_account_resets(args.url, args.api_key, host, hb_resets)

            task = hb_resp.get("claimedTask") if scraper_enabled else None
            while task:
                task = execute_claimed_task(args.url, args.api_key, task, args.scraper_cmd)
                # P1-14：连续任务切换间隙优先检查控制队列与到点定时任务
                drain_control_commands_nonblocking(args.url, args.api_key, host, max_items=4)

            # 心跳与队列任务完成后再按预算执行温和低频自动复检与缺失昵称补齐（不阻塞主心跳）；若有槽位自动恢复或补齐新昵称，立即补报一次心跳同步
            if scraper_enabled:
                try:
                    reprobe_res = auto_reprobe_blocked_accounts(only_if_cookie_present=True, time_budget_s=45.0)
                    discovered_nicks = discover_missing_account_nicknames(max_probes=7)
                    if any(r.get("recovered") for r in reprobe_res) or bool(discovered_nicks):
                        post_workbench(args.url, args.api_key, "ops.workerHeartbeat", {
                            "workerId": _ACTIVE_WORKER_ID,
                            "workerName": args.worker_name,
                            "host": host,
                            "state": "idle",
                            "nextHeartbeatInSeconds": actual_sleep_sec,
                            "nextScheduledRunAt": reported_sched_iso,
                            **safe_collect_metrics_and_health(),
                            "claimNext": False,
                        })
                except Exception as reprobe_exc:
                    log(f"自动复检异常（已忽略不影响心跳）: {sanitize_log_text(reprobe_exc, 120)}")

        except Exception as exc:
            log(f"心跳请求失败（稍后重试）: {exc}")

        if args.once:
            return 0

        now_after = datetime.now(SH_TZ)
        due_rule_id = str(due_rule.get("id") or "").strip() if isinstance(due_rule, dict) else ""
        exec_rule_slots = state.get("executedRuleSlots") if isinstance(state.get("executedRuleSlots"), dict) else {}
        already_ran_slot = (
            exec_rule_slots.get(due_rule_id) == slot_key
            if due_rule_id
            else state.get("lastExecutedSlot") == slot_key
        )
        if scraper_enabled and next_sched_dt and slot_key and not already_ran_slot:
            sec_until_sched = (next_sched_dt - now_after).total_seconds()
            if sec_until_sched <= 0:
                log(f"到达浮动定时抓取时间点 ({slot_key})，自动触发定时规则")
                if due_rule_id:
                    exec_rule_slots[due_rule_id] = slot_key
                    state["executedRuleSlots"] = exec_rule_slots
                else:
                    state["lastExecutedSlot"] = slot_key
                save_state(state_path, state)
                run_scheduled_scrape_job(
                    args.url,
                    args.api_key,
                    host,
                    slot_key,
                    cached_config,
                    args.scraper_cmd,
                    server_worker=latest_server_worker,
                    target_rule=due_rule,
                )
                drain_control_commands_nonblocking(args.url, args.api_key, host, max_items=4, only_read_only=False)
                continue
            actual_sleep_sec = max(5, min(planned_hb_delay, int(sec_until_sched) + 2))

        final_sleep_sec = max(5, actual_sleep_sec)
        final_sched_iso = (next_sched_dt.isoformat() if next_sched_dt else "") if scraper_enabled else ""
        if abs(final_sleep_sec - reported_sleep_sec) > 5 or final_sched_iso != reported_sched_iso:
            try:
                post_workbench(args.url, args.api_key, "ops.workerHeartbeat", {
                    "workerId": _ACTIVE_WORKER_ID,
                    "workerName": args.worker_name,
                    "host": host,
                    "state": "idle",
                    "nextHeartbeatInSeconds": final_sleep_sec,
                    "nextScheduledRunAt": final_sched_iso,
                    **safe_collect_metrics_and_health(),
                    "claimNext": False,
                })
            except Exception:
                pass

        if scraper_enabled:
            sleep_with_command_polling(args.url, args.api_key, host, final_sleep_sec)
        else:
            time.sleep(min(90, final_sleep_sec))


if __name__ == "__main__":
    raise SystemExit(main())
