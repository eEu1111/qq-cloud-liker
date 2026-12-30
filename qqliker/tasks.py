"""两个任务的具体编排：名片赞 + 空间动态点赞。"""

from __future__ import annotations

import html as html_lib
import logging
import re
import time
from dataclasses import dataclass, field
from typing import Any

from .client import QzoneClient, QzoneError

log = logging.getLogger("qqliker.tasks")


def mask_uin(uin: str) -> str:
    """日志里给 QQ 号打码，避免公开仓库的 Actions 日志泄露好友列表。"""
    s = str(uin)
    return f"{s[:3]}****{s[-2:]}" if len(s) > 5 else "****"


_FEED_LIKE_TAG_RE = re.compile(r"<a\b[^>]*\bqz_like_btn_v3\b[^>]*>", re.I)
_HTML_ATTR_RE = re.compile(r'([\w-]+)="([^"]*)"')
_MOOD_TID_RE = re.compile(r"/mood/([^/?#\"']+)")
_MOOD_UIN_RE = re.compile(r"user\.qzone\.qq\.com/(\d+)")


def parse_friend_feed_likes(page: str) -> list[dict[str, Any]]:
    """从空间首页 HTML 的「好友动态」里解析出每条说说的点赞状态。

    首页已经把好友动态聚合渲染好了，不需要逐个好友去请求。
    """
    items: list[dict[str, Any]] = []
    seen: set[str] = set()
    for tag in _FEED_LIKE_TAG_RE.findall(page or ""):
        attrs = {k: html_lib.unescape(v) for k, v in _HTML_ATTR_RE.findall(tag)}
        unikey = attrs.get("data-unikey", "")
        curkey = attrs.get("data-curkey", "")
        if not unikey or not curkey or unikey in seen:
            continue
        seen.add(unikey)
        tid_match = _MOOD_TID_RE.search(unikey)
        uin_match = _MOOD_UIN_RE.search(unikey)
        items.append(
            {
                "unikey": unikey,
                "curkey": curkey,
                "tid": tid_match.group(1) if tid_match else unikey,
                "uin": uin_match.group(1) if uin_match else "",
                "liked": attrs.get("data-islike") == "1",
                "like_count": attrs.get("data-likecnt") or "0",
            }
        )
    return items


@dataclass
class TaskReport:
    name: str
    ok: int = 0
    failed: int = 0
    skipped: int = 0
    details: list[str] = field(default_factory=list)

    def add(self, msg: str) -> None:
        self.details.append(msg)

    def render(self) -> str:
        lines = [
            f"任务: {self.name}",
            f"成功 {self.ok} / 跳过 {self.skipped} / 失败 {self.failed}",
        ]
        lines.extend("  - " + d for d in self.details)
        return "\n".join(lines)


def run_card_like(
    client: QzoneClient,
    friends: list[str],
    times: int = 10,
    interval: float = 1.5,
    max_friends: int = 0,
) -> TaskReport:
    """给每位好友的空间主页点 ``times`` 个赞（备注：这是空间赞，不是手机QQ 的名片赞）。

    每位好友点赞前后各查一次空间主页的 ``g_likeable_today``：
    赞之前已经是 0 说明今天赞过了，直接跳过；赞之后再查一次确认真点上去了，
    避免接口"假成功"。
    """
    report = TaskReport(name="空间赞")
    targets = friends[:max_friends] if max_friends else friends
    if not targets:
        report.add("未配置好友列表（QQ_FRIENDS 或 config/friends.txt）")
        return report
    for i, fuin in enumerate(targets, 1):
        log.info("[%d/%d] 给好友 %s 点赞 …", i, len(targets), fuin)
        try:
            before = client.card_likeable_today(fuin)
        except Exception:
            before = None
        if before == 0:
            report.skipped += 1
            report.add(f"{fuin}: 今天已经赞过，跳过")
            continue
        try:
            n = client.like_card(fuin, times=times, interval=interval)
        except Exception as exc:  # 单点失败不中断整体
            report.failed += 1
            report.add(f"{fuin}: 异常 {exc}")
            continue
        if n <= 0:
            report.skipped += 1
            report.add(f"{fuin}: 0（已达上限/非好友/Cookie 问题）")
            continue
        report.ok += 1
        try:
            after = client.card_likeable_today(fuin)
        except Exception:
            after = None
        tag = "已验证" if after == 0 else ("未确认" if after is None else "可疑")
        report.add(f"{fuin}: +{n} {tag}")
        if i < len(targets):
            time.sleep(interval)
    return report


def run_feed_like(
    client: QzoneClient,
    friends: list[str] | None = None,
    num: int = 2,
    since_minutes: int = 15,
    max_like: int = 20,
    interval: float = 1.5,
    max_friends: int = 0,
    now: float | None = None,
) -> TaskReport:
    """刷新当前账号的「好友动态」，把这一页里还没赞过的说说都赞一遍。

    旧版逐个好友发请求，799 个好友就是 799 次请求，又慢又容易被隐私
    设置挡掉。这里改成只 GET 一次空间首页：好友动态已经聚合渲染在
    页面 HTML 里，从中解析出未赞的说说再逐条点赞即可。
    为兼容旧调用，``friends/num/since_minutes/max_friends/now`` 参数保留但不再使用。
    """
    report = TaskReport(name="空间动态点赞")
    page = client.friend_feed_html()
    if not page:
        raise QzoneError("好友动态页面为空，Cookie 可能已失效")

    items = parse_friend_feed_likes(page)
    if not items:
        if 'name="feed_data"' in page:
            title_match = re.search(r"<title>(.*?)</title>", page, re.I | re.S)
            title = html_lib.unescape(title_match.group(1)).strip()[:80] if title_match else ""
            markers = {
                "like_btn": page.count("qz_like_btn_v3"),
                "islike": page.count("data-islike"),
                "feed_data": page.count('name="feed_data"'),
                "login": page.count("登录"),
                "verify": page.count("验证"),
                "captcha": page.count("captcha"),
            }
            raise QzoneError(
                "好友动态里有说说但没解析到点赞按钮，页面结构可能已变化"
                f"（len={len(page)}, title={title!r}, markers={markers}）"
            )
        report.add("当前好友动态里没有可点赞的说说")
        return report

    pending = [item for item in items if not item["liked"]]
    already = len(items) - len(pending)
    log.info("好友动态共 %d 条，未赞 %d 条，已赞 %d 条", len(items), len(pending), already)
    if not pending:
        report.add(f"好友动态 {len(items)} 条都已赞过")
        return report

    for feed in pending[:max_like]:
        who = mask_uin(feed.get("uin") or "")
        try:
            if client.like_feed(feed):
                report.ok += 1
                report.add(f"{who}/{feed.get('tid')}: 已赞")
            else:
                report.failed += 1
                report.add(f"{who}/{feed.get('tid')}: 点赞失败")
        except Exception as exc:
            report.failed += 1
            report.add(f"{who}/{feed.get('tid')}: 异常 {exc}")
        time.sleep(interval)

    if len(pending) > max_like:
        report.skipped += len(pending) - max_like
        report.add(f"还有 {len(pending) - max_like} 条未赞，留给下一轮")
    return report
