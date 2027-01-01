#!/usr/bin/env python3
"""
向量森林运维模块 · 每周电脑磁盘/缓存与飞书云空间只读巡检及安全白名单清理器

安全红线：
1. 默认只读体检（--mode inspect），绝不删除原片、活跃剪映工程（Projects/Resources/Presets/Cloud files）、下载目录（~/Downloads）或未确认的大文件。
2. 清理模式（--mode clean）仅接受固定白名单代号（jianying_cache, app_cache），绝不接收任意文件路径；
   检测到剪映专业版正在运行时自动跳过剪映缓存清理；遇到符号链接绝不跨目录越界删除。
3. 飞书云空间严格只读盘点，对齐 feishu-space-cleanup 口径：分别记录组织配额状态、个人用量、云文档、聊天文件、视频会议，
   绝不将个人用量混同为组织总用量，排除快捷方式重复计数，只输出待归档瘦身清单，不做任何云端删改。
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import socket
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone, timedelta
from pathlib import Path
from typing import Any

SH_TZ = timezone(timedelta(hours=8))

ALLOWED_CLEAN_TARGETS = {"jianying_cache", "app_cache"}

JIANYING_SAFE_CACHE_REL_DIRS = [
    ("Cache", "剪映渲染与缩略图缓存"),
    ("Log", "剪映运行日志"),
    ("VELog", "剪映视频引擎日志"),
    ("Crash", "剪映崩溃转储缓存"),
    ("LVOPTmp", "剪映临时转码缓存"),
    ("CEF/Cache", "剪映内置浏览器缓存"),
]

JIANYING_PROTECTED_REL_DIRS = [
    ("Projects", "活跃剪映工程草稿"),
    ("Resources", "剪映本地素材与字体"),
    ("Presets", "剪映预设"),
    ("Cloud files", "剪映云同步素材"),
    ("VideoRecord", "剪映录屏原片"),
    ("Config", "剪映配置"),
]

APP_CACHE_SAFE_WHITELIST = [
    ("com.lemon.lvpro", "剪映系统级缓存", True),
    ("Homebrew", "Homebrew 安装包缓存", False),
    ("pip", "Python pip 轮子缓存", False),
    ("uv", "Python uv 包缓存", False),
    ("npm", "npm 包缓存", False),
    ("Yarn", "Yarn 包缓存", False),
    ("node-gyp", "Node 原生编译头文件缓存", False),
    ("Google/Chrome/Default/Cache", "Chrome 页面缓存（不含登录态）", False),
    ("Google/Chrome/Default/Code Cache", "Chrome 脚本编译缓存", False),
]

RAW_MEDIA_EXTENSIONS = {
    ".mp4", ".mov", ".mxf", ".braw", ".r3d", ".mkv", ".avi",
    ".wav", ".aiff", ".flac", ".psd", ".prproj", ".aep", ".blend",
}

FEISHU_BIZ_LABELS = {
    "ccm": ("云文档", "可按离线归档或原生副本核验瘦身"),
    "im": ("聊天文件", "按规范仅统计占用，不自动清理聊天文件"),
    "vc": ("视频会议", "按规范仅统计占用，不自动清理会议文件"),
    "mail": ("邮箱", "仅统计占用"),
}


def now_iso() -> str:
    return datetime.now(SH_TZ).isoformat(timespec="seconds")


def is_jianying_running(is_sandbox: bool) -> bool:
    fake = os.environ.get("VF_FAKE_JIANYING_RUNNING", "").strip()
    if fake == "1":
        return True
    if fake == "0":
        return False
    if is_sandbox:
        return False
    try:
        proc = subprocess.run(
            ["pgrep", "-f", "JianyingPro.app/Contents/MacOS/JianyingPro"],
            capture_output=True,
            text=True,
            timeout=3,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            return True
        proc2 = subprocess.run(
            ["pgrep", "-x", "JianyingPro"],
            capture_output=True,
            text=True,
            timeout=3,
        )
        return proc2.returncode == 0 and bool(proc2.stdout.strip())
    except Exception:
        return False


def measure_dir_bytes(root: Path, max_entries: int = 35000) -> tuple[int, int, bool]:
    """统计目录物理字节大小（不跟随符号链接），带条目上限防止超大目录卡死。"""
    if not root.exists() or root.is_symlink():
        return 0, 0, False
    total_bytes = 0
    file_count = 0
    visited = 0
    truncated = False
    stack = [str(root)]
    while stack:
        cur = stack.pop()
        try:
            with os.scandir(cur) as it:
                for entry in it:
                    visited += 1
                    if visited > max_entries:
                        truncated = True
                        return total_bytes, file_count, truncated
                    try:
                        if entry.is_symlink():
                            continue
                        if entry.is_dir(follow_symlinks=False):
                            stack.append(entry.path)
                        elif entry.is_file(follow_symlinks=False):
                            st = entry.stat(follow_symlinks=False)
                            # 优先采用真实占用块大小（处理稀疏文件更准确），回退到 st_size
                            blocks = getattr(st, "st_blocks", 0)
                            size_b = blocks * 512 if blocks and blocks * 512 <= st.st_size * 2 else st.st_size
                            total_bytes += max(0, int(size_b))
                            file_count += 1
                    except OSError:
                        continue
        except OSError:
            continue
    return total_bytes, file_count, truncated


def format_display_path(target: Path, home_dir: Path) -> str:
    try:
        rel = target.relative_to(home_dir)
        return f"~/{rel.as_posix()}"
    except ValueError:
        return str(target)


def discover_jianying_roots(home_dir: Path) -> tuple[list[Path], list[dict[str, str]]]:
    """对 macOS 上 ~/Movies/JianyingPro 与 Containers 软链按 realpath 去重，防止双倍虚报。"""
    candidates = [
        home_dir / "Movies" / "JianyingPro",
        home_dir / "Library" / "Containers" / "com.lemon.lvpro" / "Data" / "Movies" / "JianyingPro",
        home_dir / "Movies" / "CapCut",
    ]
    unique_roots: list[Path] = []
    seen_real: dict[str, str] = {}
    deduped_Aliases: list[dict[str, str]] = []
    for cand in candidates:
        try:
            if not cand.exists():
                continue
            real_str = os.path.realpath(str(cand))
            disp = format_display_path(cand, home_dir)
            if real_str in seen_real:
                deduped_Aliases.append({
                    "aliasPath": disp,
                    "canonicalPath": seen_real[real_str],
                })
                continue
            real_path = Path(real_str)
            if not real_path.is_dir():
                continue
            seen_real[real_str] = format_display_path(real_path, home_dir)
            unique_roots.append(real_path)
        except OSError:
            continue
    return unique_roots, deduped_Aliases


def collect_disk_and_categories(home_dir: Path, large_file_mb: int, is_sandbox: bool) -> dict[str, Any]:
    anchor = home_dir if home_dir.exists() else Path("/")
    st_vfs = os.statvfs(str(anchor))
    total_bytes = int(st_vfs.f_frsize * st_vfs.f_blocks)
    free_bytes = int(st_vfs.f_frsize * st_vfs.f_bavail)
    used_bytes = max(0, total_bytes - free_bytes)
    used_pct = round((used_bytes / total_bytes) * 100.0, 1) if total_bytes > 0 else 0.0

    jy_running = is_jianying_running(is_sandbox)
    jy_roots, jy_deduped = discover_jianying_roots(home_dir)

    # 1. 剪映缓存（安全白名单）与 2. 剪映活跃工程及素材（受保护只读）
    jy_cache_items: list[dict[str, Any]] = []
    jy_cache_bytes = 0
    jy_protected_items: list[dict[str, Any]] = []
    jy_protected_bytes = 0
    excluded_real_prefixes: set[str] = set()

    for jy_root in jy_roots:
        user_data = jy_root / "User Data"
        base_root = user_data if user_data.is_dir() else jy_root
        for rel_sub, label in JIANYING_SAFE_CACHE_REL_DIRS:
            sub_path = base_root / rel_sub
            if not sub_path.exists() or sub_path.is_symlink() or not sub_path.is_dir():
                continue
            real_sub = os.path.realpath(str(sub_path))
            excluded_real_prefixes.add(real_sub)
            sz, cnt, trunc = measure_dir_bytes(sub_path, max_entries=20000)
            jy_cache_bytes += sz
            if sz > 0:
                jy_cache_items.append({
                    "name": label,
                    "path": format_display_path(sub_path, home_dir),
                    "sizeBytes": sz,
                    "fileCount": cnt,
                    "truncated": trunc,
                    "cleanPolicy": "safe_whitelist",
                    "note": "剪映运行中暂缓清理" if jy_running else "可安全重建的剪映缓存",
                })
        for rel_sub, label in JIANYING_PROTECTED_REL_DIRS:
            sub_path = base_root / rel_sub
            if not sub_path.exists() or sub_path.is_symlink() or not sub_path.is_dir():
                continue
            real_sub = os.path.realpath(str(sub_path))
            excluded_real_prefixes.add(real_sub)
            sz, cnt, trunc = measure_dir_bytes(sub_path, max_entries=25000)
            jy_protected_bytes += sz
            if sz > 0:
                jy_protected_items.append({
                    "name": label,
                    "path": format_display_path(sub_path, home_dir),
                    "sizeBytes": sz,
                    "fileCount": cnt,
                    "truncated": trunc,
                    "cleanPolicy": "protected",
                    "note": "活跃工程与本地素材受保护，绝不自动清理",
                })

    jy_cache_items.sort(key=lambda x: x["sizeBytes"], reverse=True)
    jy_protected_items.sort(key=lambda x: x["sizeBytes"], reverse=True)

    # 3. 应用缓存（区分安全白名单缓存 vs 其他只读复核缓存）
    caches_root = home_dir / "Library" / "Caches"
    app_safe_items: list[dict[str, Any]] = []
    app_safe_bytes = 0
    app_review_items: list[dict[str, Any]] = []
    app_review_bytes = 0
    safe_claimed_real: set[str] = set()

    if caches_root.exists() and not caches_root.is_symlink() and caches_root.is_dir():
        excluded_real_prefixes.add(os.path.realpath(str(caches_root)))
        for rel_sub, label, tied_to_jy in APP_CACHE_SAFE_WHITELIST:
            sub_path = caches_root / rel_sub
            if not sub_path.exists() or sub_path.is_symlink() or not sub_path.is_dir():
                continue
            real_sub = os.path.realpath(str(sub_path))
            safe_claimed_real.add(real_sub)
            sz, cnt, trunc = measure_dir_bytes(sub_path, max_entries=15000)
            if sz <= 0:
                continue
            app_safe_bytes += sz
            app_safe_items.append({
                "name": label,
                "path": format_display_path(sub_path, home_dir),
                "sizeBytes": sz,
                "fileCount": cnt,
                "truncated": trunc,
                "cleanPolicy": "safe_whitelist",
                "skippedWhileJianyingRunning": bool(tied_to_jy and jy_running),
                "note": "剪映运行中暂缓清理" if (tied_to_jy and jy_running) else "安全白名单应用缓存",
            })
        try:
            top_entries = list(os.scandir(str(caches_root)))
        except OSError:
            top_entries = []
        for entry in top_entries[:60]:
            try:
                if entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                    continue
                real_e = os.path.realpath(entry.path)
                if real_e in safe_claimed_real:
                    continue
                # 若父目录包含某个已单独计入白名单的深层子目录（如 Google），扣除白名单字节避免重复统计
                sz, cnt, trunc = measure_dir_bytes(Path(entry.path), max_entries=6000)
                overlap = sum(
                    item["sizeBytes"]
                    for item in app_safe_items
                    if os.path.realpath(str(home_dir / item["path"].removeprefix("~/"))).startswith(real_e + os.sep)
                )
                rem_sz = max(0, sz - overlap)
                if rem_sz <= 0:
                    continue
                app_review_bytes += rem_sz
                app_review_items.append({
                    "name": entry.name,
                    "path": format_display_path(Path(entry.path), home_dir),
                    "sizeBytes": rem_sz,
                    "fileCount": cnt,
                    "truncated": trunc,
                    "cleanPolicy": "manual_review",
                    "note": "不在自动清理白名单，仅供人工核对",
                })
            except OSError:
                continue

    app_safe_items.sort(key=lambda x: x["sizeBytes"], reverse=True)
    app_review_items.sort(key=lambda x: x["sizeBytes"], reverse=True)

    # 4. 下载目录（只读展示，可能含未归档原片或安装包）
    downloads_root = home_dir / "Downloads"
    downloads_bytes = 0
    downloads_items: list[dict[str, Any]] = []
    if downloads_root.exists() and not downloads_root.is_symlink() and downloads_root.is_dir():
        try:
            dl_entries = list(os.scandir(str(downloads_root)))
        except OSError:
            dl_entries = []
        for entry in dl_entries[:120]:
            try:
                if entry.is_symlink():
                    continue
                p = Path(entry.path)
                if entry.is_file(follow_symlinks=False):
                    st = entry.stat(follow_symlinks=False)
                    sz = max(0, int(st.st_size))
                    mtime_iso = datetime.fromtimestamp(st.st_mtime, SH_TZ).isoformat(timespec="seconds")
                elif entry.is_dir(follow_symlinks=False):
                    st = entry.stat(follow_symlinks=False)
                    sz, _, _ = measure_dir_bytes(p, max_entries=5000)
                    mtime_iso = datetime.fromtimestamp(st.st_mtime, SH_TZ).isoformat(timespec="seconds")
                else:
                    continue
                downloads_bytes += sz
                if sz > 0:
                    ext = p.suffix.lower()
                    is_raw = ext in RAW_MEDIA_EXTENSIONS
                    downloads_items.append({
                        "name": entry.name,
                        "path": format_display_path(p, home_dir),
                        "sizeBytes": sz,
                        "updatedAt": mtime_iso,
                        "cleanPolicy": "protected" if is_raw else "manual_review",
                        "note": "疑似原片/工程素材，严禁自动删除" if is_raw else "下载目录文件，需人工确认后自行整理",
                    })
            except OSError:
                continue
    downloads_items.sort(key=lambda x: x["sizeBytes"], reverse=True)

    # 5. 超大文件扫描（Movies / Desktop / Documents / Downloads 中 >= large_file_mb 的单文件，排除已计入的剪映内部与缓存目录）
    threshold_bytes = max(1, int(large_file_mb)) * 1024 * 1024
    large_files: list[dict[str, Any]] = []
    scan_dirs = [
        home_dir / "Movies",
        home_dir / "Downloads",
        home_dir / "Desktop",
        home_dir / "Documents",
    ]
    skip_dir_names = {".git", "node_modules", ".Trash", "Library", "__pycache__", ".venv", "venv"}
    visited_large = 0
    seen_large_real: set[str] = set()
    for sdir in scan_dirs:
        if not sdir.exists() or sdir.is_symlink() or not sdir.is_dir():
            continue
        stack = [str(sdir)]
        while stack and visited_large < 25000:
            cur = stack.pop()
            cur_real = os.path.realpath(cur)
            if any(cur_real == ex or cur_real.startswith(ex + os.sep) for ex in excluded_real_prefixes):
                continue
            try:
                with os.scandir(cur) as it:
                    for entry in it:
                        visited_large += 1
                        if visited_large > 25000:
                            break
                        try:
                            if entry.is_symlink():
                                continue
                            if entry.is_dir(follow_symlinks=False):
                                if entry.name in skip_dir_names:
                                    continue
                                stack.append(entry.path)
                            elif entry.is_file(follow_symlinks=False):
                                st = entry.stat(follow_symlinks=False)
                                if st.st_size < threshold_bytes:
                                    continue
                                f_real = os.path.realpath(entry.path)
                                if f_real in seen_large_real:
                                    continue
                                seen_large_real.add(f_real)
                                p = Path(entry.path)
                                ext = p.suffix.lower()
                                is_raw = ext in RAW_MEDIA_EXTENSIONS
                                large_files.append({
                                    "name": entry.name,
                                    "path": format_display_path(p, home_dir),
                                    "sizeBytes": int(st.st_size),
                                    "updatedAt": datetime.fromtimestamp(st.st_mtime, SH_TZ).isoformat(timespec="seconds"),
                                    "cleanPolicy": "protected" if is_raw else "manual_review",
                                    "isRawMedia": is_raw,
                                    "note": "原片/工程素材保护（只读）" if is_raw else "超大文件（只读，不自动清理）",
                                })
                        except OSError:
                            continue
            except OSError:
                continue

    large_files.sort(key=lambda x: x["sizeBytes"], reverse=True)
    large_files_total_bytes = sum(item["sizeBytes"] for item in large_files)
    non_downloads_large_bytes = sum(
        item["sizeBytes"]
        for item in large_files
        if not str(item.get("path") or "").startswith("~/Downloads/")
    )

    # 计算当前可立即安全清理的字节数（剪映运行中时，剪映相关缓存暂不计入可立即清理）
    reclaimable_jy_bytes = 0 if jy_running else jy_cache_bytes
    reclaimable_app_bytes = sum(
        item["sizeBytes"] for item in app_safe_items if not item.get("skippedWhileJianyingRunning")
    )
    reclaimable_safe_bytes = reclaimable_jy_bytes + reclaimable_app_bytes

    def pct_of_disk(b: int) -> float:
        return round((b / total_bytes) * 100.0, 2) if total_bytes > 0 else 0.0

    categories = [
        {
            "key": "jianying_cache",
            "label": "剪映缓存（白名单）",
            "cleanPolicy": "safe_whitelist",
            "canCleanNow": bool(reclaimable_jy_bytes > 0 and not jy_running),
            "sizeBytes": jy_cache_bytes,
            "reclaimableBytes": reclaimable_jy_bytes,
            "percentOfDisk": pct_of_disk(jy_cache_bytes),
            "summary": (
                "剪映正在运行，已自动保护跳过清理"
                if (jy_running and jy_cache_bytes > 0)
                else "渲染缩略图、运行日志与临时转码缓存，清理后不影响草稿"
            ),
            "items": jy_cache_items[:10],
        },
        {
            "key": "app_cache",
            "label": "应用缓存",
            "cleanPolicy": "safe_whitelist",
            "canCleanNow": bool(reclaimable_app_bytes > 0),
            "sizeBytes": app_safe_bytes + app_review_bytes,
            "reclaimableBytes": reclaimable_app_bytes,
            "readonlyReviewBytes": app_review_bytes,
            "percentOfDisk": pct_of_disk(app_safe_bytes + app_review_bytes),
            "summary": "仅包管理器与浏览器静态缓存进入自动清理白名单，其余缓存只读展示",
            "items": (app_safe_items[:8] + app_review_items[:6]),
        },
        {
            "key": "jianying_projects",
            "label": "剪映活跃工程与素材（保护）",
            "cleanPolicy": "protected",
            "canCleanNow": False,
            "sizeBytes": jy_protected_bytes,
            "reclaimableBytes": 0,
            "percentOfDisk": pct_of_disk(jy_protected_bytes),
            "summary": "Projects / Resources / Presets / Cloud files 严格只读保护，绝不自动清理",
            "items": jy_protected_items[:8],
        },
        {
            "key": "downloads",
            "label": "下载目录（只读核对）",
            "cleanPolicy": "manual_review",
            "canCleanNow": False,
            "sizeBytes": downloads_bytes,
            "reclaimableBytes": 0,
            "percentOfDisk": pct_of_disk(downloads_bytes),
            "summary": "可能含待导入原片或安装包，仅展示占用明细，绝不自动删除",
            "items": downloads_items[:10],
        },
        {
            "key": "large_files",
            "label": f"超大文件（≥ {large_file_mb} MB · 只读）",
            "cleanPolicy": "protected",
            "canCleanNow": False,
            "sizeBytes": large_files_total_bytes,
            "reclaimableBytes": 0,
            "percentOfDisk": pct_of_disk(large_files_total_bytes),
            "summary": "原片、成片与大体积归档包全部只读列出，需人工核实后自行处理",
            "items": large_files[:12],
        },
    ]

    return {
        "host": socket.gethostname(),
        "jianyingRunning": jy_running,
        "jianyingDedupedAliases": jy_deduped,
        "largeFileThresholdMb": large_file_mb,
        "disk": {
            "totalBytes": total_bytes,
            "freeBytes": free_bytes,
            "usedBytes": used_bytes,
            "usedPercent": used_pct,
            "reclaimableSafeBytes": reclaimable_safe_bytes,
            "protectedAndReviewBytes": jy_protected_bytes + downloads_bytes + app_review_bytes + non_downloads_large_bytes,
        },
        "categories": categories,
    }


def _safe_clear_directory_children(target_dir: Path) -> tuple[int, int]:
    """清空指定白名单目录内部的直接子项（保留目录本身，拒绝符号链接与越界路径）。"""
    if not target_dir.exists() or target_dir.is_symlink() or not target_dir.is_dir():
        return 0, 0
    real_root = os.path.realpath(str(target_dir))
    if real_root in ("/", "/Users", "/System", "/Library", "/Applications"):
        raise RuntimeError(f"拒绝清理系统根级路径: {real_root}")
    freed_bytes = 0
    removed_entries = 0
    try:
        entries = list(os.scandir(real_root))
    except OSError:
        return 0, 0
    for entry in entries:
        try:
            entry_path = Path(entry.path)
            if entry.is_symlink():
                # 白名单缓存内部如出现软链，仅移除软链本身，绝不跟随删除目标！
                entry_path.unlink(missing_ok=True)
                removed_entries += 1
                continue
            real_child = os.path.realpath(entry.path)
            if not real_child.startswith(real_root + os.sep):
                continue
            if entry.is_dir(follow_symlinks=False):
                sz, _, _ = measure_dir_bytes(entry_path, max_entries=20000)
                shutil.rmtree(real_child, ignore_errors=True)
                if not os.path.exists(real_child):
                    freed_bytes += sz
                    removed_entries += 1
            elif entry.is_file(follow_symlinks=False):
                st = entry.stat(follow_symlinks=False)
                sz = max(0, int(st.st_size))
                os.unlink(real_child)
                freed_bytes += sz
                removed_entries += 1
        except OSError:
            continue
    return freed_bytes, removed_entries


def execute_safe_whitelist_cleanup(home_dir: Path, targets: list[str], is_sandbox: bool) -> dict[str, Any]:
    normalized: list[str] = []
    for raw in targets:
        t = str(raw or "").strip()
        if not t:
            continue
        if t not in ALLOWED_CLEAN_TARGETS:
            raise ValueError(f"拒绝执行非安全白名单清理目标: {t}")
        if t not in normalized:
            normalized.append(t)
    if not normalized:
        raise ValueError("未指定有效的安全白名单清理目标")

    jy_running = is_jianying_running(is_sandbox)
    skipped_reasons: list[str] = []
    details: list[dict[str, Any]] = []
    total_freed = 0
    total_removed = 0

    if "jianying_cache" in normalized:
        if jy_running:
            skipped_reasons.append("剪映专业版正在运行，已自动跳过剪映缓存清理以保护活跃工程")
        else:
            jy_roots, _ = discover_jianying_roots(home_dir)
            for jy_root in jy_roots:
                user_data = jy_root / "User Data"
                base_root = user_data if user_data.is_dir() else jy_root
                for rel_sub, label in JIANYING_SAFE_CACHE_REL_DIRS:
                    sub_path = base_root / rel_sub
                    if not sub_path.exists() or sub_path.is_symlink() or not sub_path.is_dir():
                        continue
                    freed, cnt = _safe_clear_directory_children(sub_path)
                    if freed > 0 or cnt > 0:
                        total_freed += freed
                        total_removed += cnt
                        details.append({
                            "target": "jianying_cache",
                            "name": label,
                            "path": format_display_path(sub_path, home_dir),
                            "freedBytes": freed,
                            "removedEntries": cnt,
                        })

    if "app_cache" in normalized:
        caches_root = home_dir / "Library" / "Caches"
        if caches_root.exists() and not caches_root.is_symlink() and caches_root.is_dir():
            for rel_sub, label, tied_to_jy in APP_CACHE_SAFE_WHITELIST:
                if tied_to_jy and jy_running:
                    msg = "剪映专业版正在运行，已跳过 com.lemon.lvpro 系统缓存清理"
                    if msg not in skipped_reasons:
                        skipped_reasons.append(msg)
                    continue
                sub_path = caches_root / rel_sub
                if not sub_path.exists() or sub_path.is_symlink() or not sub_path.is_dir():
                    continue
                freed, cnt = _safe_clear_directory_children(sub_path)
                if freed > 0 or cnt > 0:
                    total_freed += freed
                    total_removed += cnt
                    details.append({
                        "target": "app_cache",
                        "name": label,
                        "path": format_display_path(sub_path, home_dir),
                        "freedBytes": freed,
                        "removedEntries": cnt,
                    })

    return {
        "cleanedAt": now_iso(),
        "targets": normalized,
        "jianyingRunning": jy_running,
        "freedBytes": total_freed,
        "removedEntries": total_removed,
        "skippedReasons": skipped_reasons,
        "details": details,
    }


def resolve_lark_cli_bin() -> str:
    env_bin = os.environ.get("VF_LARK_CLI_BIN", "").strip()
    if env_bin and os.path.isfile(env_bin) and os.access(env_bin, os.X_OK):
        return env_bin
    for cand in ("/opt/homebrew/bin/lark-cli", "/usr/local/bin/lark-cli"):
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    found = shutil.which("lark-cli")
    return found or ""


def _run_lark_json(lark_bin: str, args: list[str], timeout_s: int = 15) -> tuple[int, dict[str, Any] | None, str]:
    env = dict(os.environ)
    env["LARK_CLI_NO_PROXY_WARN"] = "1"
    try:
        proc = subprocess.run(
            [lark_bin, *args],
            capture_output=True,
            text=True,
            timeout=timeout_s,
            env=env,
        )
        raw_out = (proc.stdout or "").strip()
        raw_err = (proc.stderr or "").strip()
        parsed = None
        for candidate in (raw_out, raw_err):
            if not candidate:
                continue
            idx = candidate.find("{")
            if idx >= 0:
                try:
                    parsed = json.loads(candidate[idx:])
                    break
                except Exception:
                    continue
        return proc.returncode, parsed, (raw_err or raw_out)[:400]
    except subprocess.TimeoutExpired:
        return 124, None, "飞书 CLI 查询超时"
    except Exception as exc:
        return 1, None, str(exc)[:300]


def _resolve_feishu_user_id(lark_bin: str, open_id: str) -> str:
    """利用已授权的妙搭目录互转接口将 open_id 转为飞书短 user_id，无需额外索取通讯录敏感权限，并做本地缓存加速。"""
    if not open_id or not open_id.startswith("ou_"):
        return ""
    cache_file = Path.home() / ".cache" / "vf-feishu-uid-map.json"
    cached_map: dict[str, str] = {}
    try:
        if cache_file.is_file():
            loaded = json.loads(cache_file.read_text(encoding="utf-8"))
            if isinstance(loaded, dict) and loaded.get(open_id):
                return str(loaded[open_id]).strip()
            if isinstance(loaded, dict):
                cached_map = {str(k): str(v) for k, v in loaded.items() if k and v}
    except Exception:
        pass
    rc1, j1, _ = _run_lark_json(
        lark_bin,
        ["apps", "+user-id-convert", "--convert-type", "open-id-to-miaoda", "--ids", open_id, "--as", "user"],
        timeout_s=8,
    )
    if rc1 != 0 or not isinstance(j1, dict) or not j1.get("ok"):
        return ""
    items1 = ((j1.get("data") or {}).get("items")) or []
    miaoda_id = str(items1[0].get("target_id") or "").strip() if items1 and isinstance(items1[0], dict) else ""
    if not miaoda_id:
        return ""
    rc2, j2, _ = _run_lark_json(
        lark_bin,
        ["apps", "+user-id-convert", "--convert-type", "miaoda-to-feishu-user-id", "--ids", miaoda_id, "--as", "user"],
        timeout_s=8,
    )
    if rc2 != 0 or not isinstance(j2, dict) or not j2.get("ok"):
        return ""
    items2 = ((j2.get("data") or {}).get("items")) or []
    resolved_uid = str(items2[0].get("target_id") or "").strip() if items2 and isinstance(items2[0], dict) else ""
    if resolved_uid:
        try:
            cache_file.parent.mkdir(parents=True, exist_ok=True)
            cached_map[open_id] = resolved_uid
            cache_file.write_text(json.dumps(cached_map, ensure_ascii=False), encoding="utf-8")
            os.chmod(cache_file, 0o600)
        except Exception:
            pass
    return resolved_uid


def _probe_drive_file_size_bytes(lark_bin: str, file_token: str) -> tuple[int | None, int]:
    """只读读取云盘实体文件（type=file）各历史版本真实字节体积总和与版本数。"""
    rc, v_json, _ = _run_lark_json(
        lark_bin,
        ["drive", "+version-history", "--file-token", file_token, "--as", "user"],
        timeout_s=6,
    )
    if rc != 0 or not isinstance(v_json, dict) or not v_json.get("ok"):
        return None, 0
    versions = ((v_json.get("data") or {}).get("versions")) or []
    if not isinstance(versions, list) or not versions:
        return None, 0
    total_sz = 0
    valid_cnt = 0
    for ver in versions:
        if not isinstance(ver, dict) or ver.get("is_deleted"):
            continue
        sz = ver.get("size_bytes")
        if isinstance(sz, (int, float)) and int(sz) >= 0:
            total_sz += int(sz)
            valid_cnt += 1
    return (total_sz if valid_cnt > 0 else None), valid_cnt


def inspect_feishu_space(fixture_spec: str = "") -> dict[str, Any]:
    """
    严格对齐 feishu-space-cleanup 规范的只读云空间盘点：
    - 分别记录组织配额状态（tenantQuota）、个人用量（userQuota）、云文档（ccm）、聊天文件（im）、视频会议（vc）；
    - 绝不将个人用量当作组织总用量，绝不自动清理聊天与会议文件；
    - 排除 shortcut 快捷方式重复计数，按真实 token 去重，不以导出大小伪造在线文档历史占用；
    - 只输出 8 字段待归档瘦身清单（标题、位置、原链接、类型、当前占用、处理方式、备份位置、阻塞项）。
    """
    if fixture_spec == "disabled":
        return {
            "authStatus": "cli_missing",
            "statusMessage": "测试环境已禁用实时飞书 CLI 查询",
            "accountName": "",
            "openId": "",
            "tenantQuota": {
                "isExceeded": None,
                "statusLabel": "待连接飞书账号后读取",
                "note": "组织总量与个人用量分开统计，不把个人用量当作组织总用量",
            },
            "userQuota": None,
            "bizBreakdown": [],
            "candidates": [],
        }
    if fixture_spec and os.path.isfile(fixture_spec):
        with open(fixture_spec, "r", encoding="utf-8") as fp:
            loaded = json.load(fp)
        if isinstance(loaded, dict):
            return loaded

    lark_bin = resolve_lark_cli_bin()
    if not lark_bin:
        return {
            "authStatus": "cli_missing",
            "statusMessage": "当前机器未安装 lark-cli，仅完成本机磁盘与缓存体检",
            "accountName": "",
            "openId": "",
            "tenantQuota": {
                "isExceeded": None,
                "statusLabel": "未安装 lark-cli",
                "note": "组织总量与个人用量分开统计，不把个人用量当作组织总用量",
            },
            "userQuota": None,
            "bizBreakdown": [],
            "candidates": [],
        }

    rc, who_json, who_err = _run_lark_json(lark_bin, ["whoami"], timeout_s=8)
    low_err = (who_err or "").lower()
    if "keychain" in low_err or "errsecinteractionnotallowed" in low_err:
        return {
            "authStatus": "keychain_locked",
            "statusMessage": "当前后台会话钥匙串处于锁定状态，解锁桌面或在本机刷新飞书授权后可拉取云空间数据",
            "accountName": "",
            "openId": "",
            "tenantQuota": {
                "isExceeded": None,
                "statusLabel": "待解锁钥匙串后读取",
                "note": "组织总量与个人用量分开统计，不把个人用量当作组织总用量",
            },
            "userQuota": None,
            "bizBreakdown": [],
            "candidates": [],
        }

    # 兼容 lark-cli 1.0+ 顶层 available / onBehalfOf 结构与旧版 data.loggedIn 结构
    on_behalf = (who_json or {}).get("onBehalfOf") if isinstance(who_json, dict) else None
    who_data = (who_json or {}).get("data") if isinstance(who_json, dict) else None
    is_available = bool(
        isinstance(who_json, dict) and (
            (who_json.get("available") and who_json.get("identity") == "user")
            or isinstance(on_behalf, dict)
            or (isinstance(who_data, dict) and who_data.get("loggedIn"))
        )
    )
    if not is_available:
        return {
            "authStatus": "needs_auth",
            "statusMessage": "飞书用户登录态未连接，执行 lark-cli auth login 后即可定期读取云空间配额与大附件清单",
            "accountName": "",
            "openId": "",
            "tenantQuota": {
                "isExceeded": None,
                "statusLabel": "待登录授权后读取",
                "note": "组织总量与个人用量分开统计，不把个人用量当作组织总用量",
            },
            "userQuota": None,
            "bizBreakdown": [],
            "candidates": [],
        }

    src_user = on_behalf if isinstance(on_behalf, dict) else (who_data if isinstance(who_data, dict) else {})
    account_name = str(src_user.get("userName") or "")
    open_id = str(src_user.get("openId") or "")
    token_status = str((who_json or {}).get("tokenStatus") or src_user.get("tokenStatus") or "")

    # 1. 解析飞书短 user_id 并查询云空间配额明细（drive quota_details get --as user）
    feishu_uid = _resolve_feishu_user_id(lark_bin, open_id) or open_id or "me"
    q_rc, q_json, q_err = _run_lark_json(
        lark_bin,
        ["drive", "quota_details", "get", "--as", "user", "--quota-detail-id", feishu_uid],
        timeout_s=15,
    )
    q_ok = isinstance(q_json, dict) and (q_json.get("ok") is True or q_json.get("code") == 0)
    if q_rc != 0 or not q_ok:
        err_obj = (q_json or {}).get("error") if isinstance(q_json, dict) else {}
        err_msg = str((err_obj.get("message") if isinstance(err_obj, dict) else "") or q_err or "")
        low_q_err = err_msg.lower()
        if "keychain" in low_q_err or "errsecinteractionnotallowed" in low_q_err:
            return {
                "authStatus": "keychain_locked",
                "statusMessage": "当前会话钥匙串未解锁，解锁后自动读取飞书云空间配额",
                "accountName": account_name,
                "openId": open_id,
                "tenantQuota": {
                    "isExceeded": None,
                    "statusLabel": "待解锁钥匙串后读取",
                    "note": "组织总量与个人用量分开统计，不把个人用量当作组织总用量",
                },
                "userQuota": None,
                "bizBreakdown": [],
                "candidates": [],
            }
        needs_relogin = (
            token_status in ("expired", "invalid")
            or (isinstance(err_obj, dict) and err_obj.get("type") == "authorization")
            or "re-login" in low_q_err
            or "999916" in low_q_err
        )
        return {
            "authStatus": "needs_auth" if needs_relogin else "error",
            "statusMessage": (
                f"飞书账号（{account_name or '当前用户'}）需补充授权或刷新登录（运行 lark-cli auth login）"
                if needs_relogin
                else f"飞书云空间配额接口暂不可用：{err_msg[:120] or '请稍后重试'}"
            ),
            "accountName": account_name,
            "openId": open_id,
            "tenantQuota": {
                "isExceeded": None,
                "statusLabel": "待刷新飞书授权后读取",
                "note": "组织总量与个人用量分开统计，不把个人用量当作组织总用量",
            },
            "userQuota": None,
            "bizBreakdown": [],
            "candidates": [],
        }

    q_data = (q_json or {}).get("data") or {}
    is_tenant_exceeded = q_data.get("is_tenant_quota_exceeded")
    raw_user_q = q_data.get("user_quota") or {}
    raw_dept_q = q_data.get("department_quota") or {}
    raw_biz = q_data.get("biz_infos") if isinstance(q_data.get("biz_infos"), list) else []

    biz_breakdown: list[dict[str, Any]] = []
    biz_sum_bytes = 0
    biz_all_bytes = 0
    for item in raw_biz:
        if not isinstance(item, dict):
            continue
        b_type = str(item.get("name") or item.get("type") or "").strip()
        raw_used = item.get("used") if item.get("used") is not None else item.get("usage")
        usage_b = max(0, int(raw_used or 0))
        if b_type == "all":
            biz_all_bytes = usage_b
            continue
        biz_sum_bytes += usage_b
        label, note = FEISHU_BIZ_LABELS.get(b_type, (b_type or "其他模块", "仅统计占用"))
        biz_breakdown.append({
            "key": b_type or "other",
            "label": label,
            "usedBytes": usage_b,
            "unlimited": bool(item.get("unlimited")),
            "readOnly": b_type != "ccm",
            "note": note,
        })

    user_used = max(0, int(raw_user_q.get("usage") or biz_all_bytes or biz_sum_bytes))
    raw_limit_num = max(0, int(raw_user_q.get("limit") or 0))
    # 飞书对未单独设上限的个人配额会返回 INT64_MAX（9223372036854775807），识别为不设个人单人上限（共用组织池）
    is_unlimited_user = raw_limit_num <= 0 or raw_limit_num >= 10**16
    user_limit = None if is_unlimited_user else raw_limit_num
    user_q_type = int(raw_user_q.get("type") or 0)
    user_pct = round((user_used / user_limit) * 100.0, 1) if user_limit else None

    tenant_status_label = (
        "组织总配额已超限（告警）"
        if is_tenant_exceeded is True
        else "组织总配额正常（未超限）"
        if is_tenant_exceeded is False
        else "接口仅返回个人与业务分项，组织总额需在飞书管理后台查看"
    )

    # 2. 只读盘点云空间实体附件与首层目录文档（过滤 shortcut 快捷方式、按真实 token 去重，绝不删改任何云端资源）
    candidates: list[dict[str, Any]] = []
    seen_tokens: set[str] = set()
    version_size_budget = 6

    # 2a. 先检索本人名下实体文件（type=file），精确读取物理版本大小，方便优先找出大附件
    s_rc, s_json, _ = _run_lark_json(
        lark_bin,
        ["drive", "+search", "--mine", "--doc-types", "file", "--page-size", "8", "--as", "user"],
        timeout_s=10,
    )
    if s_rc == 0 and isinstance(s_json, dict) and s_json.get("ok"):
        s_items = ((s_json.get("data") or {}).get("items")) or ((s_json.get("data") or {}).get("entities")) or []
        if not s_items and isinstance(s_json.get("data"), dict):
            # drive +search 返回 result 列表兼容
            for val in s_json["data"].values():
                if isinstance(val, list):
                    s_items = val
                    break
        pending_file_cands: list[dict[str, Any]] = []
        for ent in (s_items if isinstance(s_items, list) else []):
            if not isinstance(ent, dict):
                continue
            rm = ent.get("result_meta") if isinstance(ent.get("result_meta"), dict) else ent
            tok = str(rm.get("token") or "").strip()
            if not tok or tok in seen_tokens:
                continue
            seen_tokens.add(tok)
            raw_title = str(ent.get("title_highlighted") or rm.get("title") or "未命名文件").replace("<em>", "").replace("</em>", "").strip()
            f_url = str(rm.get("url") or "").strip()
            f_ext = str(rm.get("file_type") or "file").strip().lower()
            pending_file_cands.append({
                "token": tok,
                "title": raw_title,
                "location": "我的云空间（本人文件）",
                "url": f_url,
                "docType": f"file ({f_ext})" if f_ext and f_ext != "file" else "file",
                "sizeBytes": None,
                "sizeNote": "待进入存储页查看大小",
                "suggestedMode": "离线归档后核验原件",
                "backupStatus": "待选定本地备份盘并校验 SHA-256",
                "blocker": "只读盘点候选，需下载原始文件校验 SHA-256 并核查引用后再人工处理",
            })
        to_probe = pending_file_cands[:version_size_budget]
        version_size_budget = max(0, version_size_budget - len(to_probe))
        if to_probe:
            with ThreadPoolExecutor(max_workers=3) as pool:
                probe_results = list(pool.map(lambda c: _probe_drive_file_size_bytes(lark_bin, c["token"]), to_probe))
            for cand_item, (sz_bytes, ver_cnt) in zip(to_probe, probe_results):
                cand_item["sizeBytes"] = sz_bytes
                cand_item["sizeNote"] = (
                    f"含 {ver_cnt} 个历史版本累计体积"
                    if (sz_bytes is not None and ver_cnt > 1)
                    else ("待进入存储页查看大小" if sz_bytes is None else "")
                )
        candidates.extend(pending_file_cands)

    # 2b. 盘点我的云空间根目录及前 3 个子文件夹下的文档（按实际目录位置记录，不以创建时间代替目录位置）
    folders_to_peek: list[tuple[str, str]] = [("", "我的云空间根目录")]
    visited_folders = 0

    while folders_to_peek and visited_folders < 4:
        folder_token, location_label = folders_to_peek.pop(0)
        visited_folders += 1
        params: dict[str, Any] = {
            "page_size": 40,
            "order_by": "EditedTime",
            "direction": "DESC",
        }
        if folder_token:
            params["folder_token"] = folder_token
        f_rc, f_json, _ = _run_lark_json(
            lark_bin,
            ["api", "GET", "/open-apis/drive/v1/files", "--as", "user", "--params", json.dumps(params)],
            timeout_s=12,
        )
        f_ok = isinstance(f_json, dict) and (f_json.get("ok") is True or f_json.get("code") == 0)
        if f_rc != 0 or not f_ok:
            continue
        files_list = ((f_json.get("data") or {}).get("files")) or []
        if not isinstance(files_list, list):
            continue
        for f_item in files_list:
            if not isinstance(f_item, dict):
                continue
            f_type = str(f_item.get("type") or "").strip().lower()
            # 排除快捷方式，防止重复计数
            if not f_type or f_type == "shortcut":
                continue
            real_tok = str(f_item.get("token") or "").strip()
            if not real_tok or real_tok in seen_tokens:
                continue
            seen_tokens.add(real_tok)
            f_name = str(f_item.get("name") or "未命名文件").strip()
            f_url = str(f_item.get("url") or "").strip()
            if f_type == "folder":
                if len(folders_to_peek) < 3:
                    folders_to_peek.append((real_tok, f"我的云空间 / {f_name}"))
                continue

            # 若文档已带有「硬盘归档索引」标记，跳过重复列入待瘦身清单
            if "硬盘归档索引" in f_name:
                continue

            raw_sz = f_item.get("size")
            size_bytes = int(raw_sz) if isinstance(raw_sz, (int, float)) and int(raw_sz) > 0 else None
            if size_bytes is None and f_type == "file" and version_size_budget > 0:
                version_size_budget -= 1
                size_bytes, _ = _probe_drive_file_size_bytes(lark_bin, real_tok)
            is_media_file = f_type in ("file", "media")
            suggested_mode = "离线归档后核验原件" if is_media_file else "保留在线（原生副本核验后替换）"
            size_note = (
                ""
                if size_bytes is not None
                else "在线文档含历史版本占用，需在飞书存储管理页核对（不以导出体积推算）"
            )
            candidates.append({
                "token": real_tok,
                "title": f_name,
                "location": location_label,
                "url": f_url,
                "docType": f_type,
                "sizeBytes": size_bytes,
                "sizeNote": size_note,
                "suggestedMode": suggested_mode,
                "backupStatus": "待选定本地备份盘并校验 SHA-256",
                "blocker": "只读盘点候选，需备份核验正文/附件/批注与反向引用后再人工确认",
            })

    # 已知真实字节大小的大附件排在最前，其余在线文档按盘点顺序保留前 20 条
    candidates.sort(
        key=lambda c: (1 if c["sizeBytes"] is not None else 0, c["sizeBytes"] or 0),
        reverse=True,
    )

    return {
        "authStatus": "ok",
        "statusMessage": f"已只读盘点飞书账号「{account_name or open_id}」实时空间配额与候选瘦身清单",
        "accountName": account_name,
        "openId": open_id,
        "tenantQuota": {
            "isExceeded": bool(is_tenant_exceeded) if isinstance(is_tenant_exceeded, bool) else None,
            "statusLabel": tenant_status_label,
            "note": "组织总量与个人用量分开统计，绝不把个人用量当作组织总用量",
        },
        "userQuota": {
            "usedBytes": user_used,
            "limitBytes": user_limit,
            "unlimited": is_unlimited_user,
            "usedPercent": user_pct,
            "quotaType": user_q_type,
        },
        **(
            {
                "departmentQuota": {
                    "usedBytes": max(0, int(raw_dept_q.get("usage") or 0)),
                    "limitBytes": (
                        None
                        if max(0, int(raw_dept_q.get("limit") or 0)) >= 10**16
                        else (max(0, int(raw_dept_q.get("limit") or 0)) or None)
                    ),
                }
            }
            if isinstance(raw_dept_q, dict) and (raw_dept_q.get("usage") or raw_dept_q.get("limit"))
            else {}
        ),
        "bizBreakdown": biz_breakdown,
        "candidates": candidates[:20],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="向量森林每周磁盘/缓存/飞书空间只读巡检与白名单清理脚本")
    parser.add_argument("--mode", choices=["inspect", "clean"], default="inspect")
    parser.add_argument("--targets", default="", help="仅在 --mode clean 时生效：逗号分隔的白名单代号（jianying_cache,app_cache）")
    parser.add_argument("--auto-clean-safe", action="store_true", help="在 --mode inspect 时若开启安全缓存自动清理则顺带清理白名单缓存")
    parser.add_argument("--large-file-mb", type=int, default=500, help="超大文件只读盘点阈值（MB）")
    parser.add_argument("--scan-root", default="", help="测试沙盒主目录覆盖（默认取环境变量 VF_SPACE_SCAN_ROOT 或当前用户主目录）")
    parser.add_argument("--feishu-fixture", default="", help="测试用飞书只读盘点样本 JSON 路径或 disabled")
    args = parser.parse_args()

    started_ms = int(time.time() * 1000)
    raw_scan_root = (args.scan_root or os.environ.get("VF_SPACE_SCAN_ROOT") or "").strip()
    is_sandbox = bool(raw_scan_root)
    home_dir = Path(raw_scan_root).expanduser().resolve() if is_sandbox else Path.home().resolve()
    large_mb = max(1, min(50000, int(args.large_file_mb or 500)))
    fixture_spec = (args.feishu_fixture or os.environ.get("VF_FEISHU_INSPECT_FIXTURE") or "").strip()

    try:
        if args.mode == "clean":
            raw_targets = [x.strip() for x in (args.targets or "").split(",") if x.strip()]
            clean_res = execute_safe_whitelist_cleanup(home_dir, raw_targets, is_sandbox)
            post_snap = collect_disk_and_categories(home_dir, large_mb, is_sandbox)
            out = {
                "ok": True,
                "mode": "clean",
                "inspectedAt": now_iso(),
                "durationMs": max(1, int(time.time() * 1000) - started_ms),
                "cleanupResult": clean_res,
                **post_snap,
            }
            print(json.dumps(out, ensure_ascii=False))
            return 0

        cleanup_res = None
        if args.auto_clean_safe:
            cleanup_res = execute_safe_whitelist_cleanup(
                home_dir, ["jianying_cache", "app_cache"], is_sandbox
            )
        local_snap = collect_disk_and_categories(home_dir, large_mb, is_sandbox)
        feishu_snap = inspect_feishu_space(fixture_spec)
        out = {
            "ok": True,
            "mode": "inspect",
            "inspectedAt": now_iso(),
            "durationMs": max(1, int(time.time() * 1000) - started_ms),
            **({"cleanupResult": cleanup_res} if cleanup_res is not None else {}),
            **local_snap,
            "feishu": feishu_snap,
        }
        print(json.dumps(out, ensure_ascii=False))
        return 0
    except ValueError as ve:
        print(json.dumps({"ok": False, "error": str(ve)}, ensure_ascii=False), file=sys.stderr)
        return 2
    except Exception as exc:
        print(json.dumps({"ok": False, "error": f"空间巡检执行异常: {exc}"}, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
