#!/usr/bin/env python3
"""
Fast Keyword Scanner & Rule Enforcement Engine (fast_scanner.py)
----------------------------------------------------------------
Provides high-speed, unicode-compliant keyword matching.
Standard library only to ensure compatibility.
"""

import sys
import json
import re
import time
import html
from typing import List, Dict, Any, Optional


class FastKeywordMatcher:
    def __init__(self, rules: List[Dict[str, Any]]):
        self.rules = []
        for r in rules:
            if not r.get("enabled", True):
                continue

            trigger_words = []
            if r.get("keyword"):
                trigger_words.append(str(r["keyword"]).strip())
            for w in r.get("keywords", []):
                w_str = str(w).strip()
                if w_str and w_str not in trigger_words:
                    trigger_words.append(w_str)

            if not trigger_words:
                continue

            match_mode = r.get("match_mode", "exact")
            compiled_patterns = []

            for word in trigger_words:
                escaped = re.escape(word.lower())
                if match_mode == "partial":
                    pattern = re.compile(escaped, re.IGNORECASE)
                else:
                    pattern = re.compile(rf'(?:^|[^\w\d]){escaped}(?:$|[^\w\d])', re.IGNORECASE | re.UNICODE)

                compiled_patterns.append({
                    "word": word,
                    "regex": pattern
                })

            raw_negatives = r.get("negative_keywords") or []
            if isinstance(raw_negatives, str):
                raw_negatives = [s.strip() for s in raw_negatives.split(",") if s.strip()]
            negative_words = [str(w).strip() for w in raw_negatives if str(w).strip()]
            negative_patterns = []
            for neg in negative_words:
                escaped_neg = re.escape(neg.lower())
                neg_regex = re.compile(rf'(?:^|[^\w\d]){escaped_neg}(?:$|[^\w\d])', re.IGNORECASE | re.UNICODE)
                negative_patterns.append({
                    "word": neg,
                    "regex": neg_regex
                })

            self.rules.append({
                "rule_id": str(r.get("_id") or r.get("id") or ""),
                "rule": r,
                "trigger_words": trigger_words,
                "match_mode": match_mode,
                "compiled_patterns": compiled_patterns,
                "negative_keywords": negative_words,
                "negative_patterns": negative_patterns,
                "target_groups": [str(g).strip().replace("-100", "") for g in (r.get("target_groups") or []) if str(g).strip()],
                "max_replies": int(r["max_replies"]) if r.get("max_replies") is not None else 2,
                "cooldown_minutes": float(r["cooldown_minutes"]) if r.get("cooldown_minutes") is not None else 0.0,
                "approval_mode": bool(r.get("approval_mode", False)),
                "reply": r.get("reply", ""),
                "photo": r.get("photo", ""),
                "message_links": r.get("message_links", []) or ([r.get("message_link")] if r.get("message_link") else [])
            })

    def has_negative_match(self, lower_text: str, negative_patterns: List[Dict[str, Any]]) -> Optional[str]:
        if not negative_patterns or not lower_text:
            return None
        for np_info in negative_patterns:
            if np_info["regex"].search(lower_text):
                return np_info["word"]
        return None

    def match_message(
        self,
        text: str,
        chat_id: str,
        topic_id: Optional[int] = None,
        reply_counts: Optional[Dict[str, int]] = None,
        cooldown_timestamps: Optional[Dict[str, float]] = None
    ) -> List[Dict[str, Any]]:
        if not text:
            return []

        lower_text = text.lower().strip()
        normalized_chat_id = str(chat_id).replace("-100", "").strip()
        matches = []
        now = time.time()

        for rule_meta in self.rules:
            if rule_meta["target_groups"]:
                if normalized_chat_id not in rule_meta["target_groups"]:
                    continue

            # Feature #2: Negative Keyword Exclusion
            if self.has_negative_match(lower_text, rule_meta["negative_patterns"]) is not None:
                continue

            rule_id = rule_meta["rule_id"]
            if topic_id is not None and reply_counts:
                count_key = f"{topic_id}_{rule_id}"
                current_count = reply_counts.get(count_key)
                if current_count is None and int(topic_id) == 1:
                    current_count = reply_counts.get(f"0_{rule_id}", 0)
                if current_count is None:
                    current_count = 0
                if rule_meta["max_replies"] > 0 and current_count >= rule_meta["max_replies"]:
                    continue

            if topic_id is not None and cooldown_timestamps and rule_meta["cooldown_minutes"] > 0:
                cooldown_key = f"{topic_id}_{rule_id}"
                last_reply_at = cooldown_timestamps.get(cooldown_key)
                if last_reply_at is None and int(topic_id) == 1:
                    last_reply_at = cooldown_timestamps.get(f"0_{rule_id}", 0)
                if last_reply_at is None:
                    last_reply_at = 0
                if last_reply_at > 0:
                    elapsed_minutes = (now - last_reply_at) / 60.0
                    if elapsed_minutes < rule_meta["cooldown_minutes"]:
                        continue

            matched_trigger = None
            match_index = -1
            for p_info in rule_meta["compiled_patterns"]:
                m = p_info["regex"].search(lower_text)
                if m:
                    matched_trigger = p_info["word"]
                    match_index = m.start()
                    break
                elif rule_meta["match_mode"] == "exact":
                    clean_text = re.sub(r'[.,/#!$%^&*;:{}=\-_`~()!?]+', ' ', lower_text).strip()
                    w_lower = p_info["word"].lower()
                    if clean_text == w_lower or w_lower in clean_text.split():
                        matched_trigger = p_info["word"]
                        idx = lower_text.find(w_lower)
                        match_index = idx if idx >= 0 else 0
                        break

            if matched_trigger is not None:
                matches.append({
                    "rule_id": rule_id,
                    "matched_keyword": matched_trigger,
                    "match_mode": rule_meta["match_mode"],
                    "match_index": match_index,
                    "approval_mode": rule_meta["approval_mode"],
                    "reply": rule_meta["reply"],
                    "photo": bool(rule_meta["photo"]),
                    "message_links": rule_meta["message_links"],
                    "max_replies": rule_meta["max_replies"],
                    "cooldown_minutes": rule_meta["cooldown_minutes"]
                })

        matches.sort(key=lambda x: x["match_index"])
        return matches


def process_batch_messages(payload: Dict[str, Any]) -> Dict[str, Any]:
    rules_data = payload.get("rules", [])
    messages = payload.get("messages", [])
    reply_counts = payload.get("reply_counts", {})
    cooldown_timestamps = payload.get("cooldown_timestamps", {})

    matcher = FastKeywordMatcher(rules_data)
    results = []

    for msg in messages:
        text = msg.get("text", "")
        chat_id = str(msg.get("chat_id", ""))
        topic_id = msg.get("topic_id")
        topic_name = msg.get("topic_name", f"Topic #{topic_id}")
        msg_id = msg.get("id")
        date_val = msg.get("date")

        matched_rules = matcher.match_message(
            text=text,
            chat_id=chat_id,
            topic_id=topic_id,
            reply_counts=reply_counts,
            cooldown_timestamps=cooldown_timestamps
        )

        for match in matched_rules:
            results.append({
                "message_id": msg_id,
                "chat_id": chat_id,
                "topic_id": topic_id,
                "topic_name": topic_name,
                "text": text,
                "date": date_val,
                "matched_keyword": match["matched_keyword"],
                "rule_id": match["rule_id"],
                "approval_mode": match["approval_mode"],
                "reply": match["reply"],
                "has_photo": match["photo"],
                "message_links": match["message_links"]
            })

    return {
        "success": True,
        "count": len(results),
        "results": results
    }


def format_daily_summary(payload: Dict[str, Any]) -> Dict[str, Any]:
    """
    Formats a clean HTML + plain-text Daily Summary Report for Telegram Bot delivery.
    """
    acc_name = html.escape(str(payload.get("account_name") or "Account"))
    acc_id = html.escape(str(payload.get("account_id") or "default"))
    date_str = html.escape(str(payload.get("date_str") or ""))
    is_paused = bool(payload.get("is_paused", False))
    userbot_connected = bool(payload.get("userbot_connected", False))

    today_topics = int(payload.get("today_topics", 0) or 0)
    total_topics = int(payload.get("total_topics", 0) or 0)
    today_photos = int(payload.get("today_photos", 0) or 0)
    pending_reviews = int(payload.get("pending_reviews", 0) or 0)
    verified_reviews = int(payload.get("verified_reviews", 0) or 0)
    pending_approvals = int(payload.get("pending_approvals", 0) or 0)
    keyword_replies_today = int(payload.get("keyword_replies_today", 0) or 0)
    flood_blocks_today = int(payload.get("flood_blocks_today", 0) or 0)
    top_keywords = payload.get("top_keywords") or []

    status_badge = "⏸ Paused" if is_paused else "▶️ Active"
    conn_badge = "🟢 Connected" if userbot_connected else "🔴 Disconnected"

    lines = [
        f"📊 <b>Daily Summary Report</b>",
        f"👤 <b>Account:</b> {acc_name} (<code>{acc_id}</code>)",
    ]
    if date_str:
        lines.append(f"📅 <b>Date (IST):</b> <code>{date_str}</code>")

    lines.extend([
        "",
        f"⚙️ <b>System:</b> {conn_badge} • {status_badge}",
        f"🆕 <b>Today New Topics:</b> <code>{today_topics}</code> (Total: <code>{total_topics}</code>)",
        f"📸 <b>Photos Received Today:</b> <code>{today_photos}</code>",
        f"💬 <b>Keyword Replies Today:</b> <code>{keyword_replies_today}</code>",
        f"📌 <b>Marked for Review:</b> <code>{pending_reviews}</code> | ✅ <b>Verified:</b> <code>{verified_reviews}</code>",
        f"⏳ <b>Pending Approvals:</b> <code>{pending_approvals}</code>",
        f"🛡️ <b>Spam/Flood Blocked Today:</b> <code>{flood_blocks_today}</code>",
    ])

    if top_keywords:
        lines.append("")
        lines.append("🔥 <b>Top Keywords Today:</b>")
        for idx, item in enumerate(top_keywords[:5], start=1):
            kw_word = html.escape(str(item.get("keyword") or "keyword"))
            kw_count = int(item.get("count", 0) or 0)
            lines.append(f"   {idx}. <code>{kw_word}</code> — <b>{kw_count}x</b>")

    lines.append("")
    lines.append("<i>Use /list to check pending reviews or /status for live stats.</i>")

    html_message = "\n".join(lines)
    plain_message = (
        f"Daily Summary Report ({payload.get('account_name', 'Account')})\n"
        f"Date: {payload.get('date_str', '')}\n"
        f"New Topics Today: {today_topics} (Total: {total_topics})\n"
        f"Photos Today: {today_photos}\n"
        f"Keyword Replies Today: {keyword_replies_today}\n"
        f"Marked Review: {pending_reviews} | Verified: {verified_reviews}\n"
        f"Pending Approvals: {pending_approvals}\n"
        f"Flood Blocked Today: {flood_blocks_today}"
    )

    return {
        "success": True,
        "html": html_message,
        "plain": plain_message
    }


def evaluate_flood_guard(payload: Dict[str, Any]) -> Dict[str, Any]:
    """
    Sliding-window anti-spam flood guard evaluation.
    """
    now = float(payload.get("now") or time.time())
    timestamps = [float(t) for t in (payload.get("timestamps") or [])]
    muted_until = float(payload.get("muted_until") or 0)
    max_messages = max(2, int(payload.get("max_messages") or 3))
    window_seconds = max(5.0, float(payload.get("window_seconds") or 30))
    cooldown_seconds = max(10.0, float(payload.get("cooldown_seconds") or 120))

    if muted_until > now:
        return {
            "success": True,
            "is_flooding": True,
            "just_triggered": False,
            "remaining_cooldown": int(muted_until - now),
            "timestamps": [t for t in timestamps if (now - t) <= window_seconds],
            "muted_until": muted_until,
            "count": len(timestamps)
        }

    recent = [t for t in timestamps if (now - t) <= window_seconds]
    recent.append(now)

    if len(recent) > max_messages:
        new_muted_until = now + cooldown_seconds
        return {
            "success": True,
            "is_flooding": True,
            "just_triggered": True,
            "remaining_cooldown": int(cooldown_seconds),
            "timestamps": recent,
            "muted_until": new_muted_until,
            "count": len(recent)
        }

    return {
        "success": True,
        "is_flooding": False,
        "just_triggered": False,
        "remaining_cooldown": 0,
        "timestamps": recent,
        "muted_until": 0,
        "count": len(recent)
    }


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"error": "No action specified."}))
        sys.exit(1)

    action = sys.argv[1]
    input_data = sys.stdin.read() if not sys.stdin.isatty() else "{}"

    try:
        payload = json.loads(input_data or "{}")
    except Exception as e:
        print(json.dumps({"error": f"Invalid JSON input: {e}", "success": False}))
        sys.exit(1)

    if action == "match_batch":
        res = process_batch_messages(payload)
        print(json.dumps(res))
    elif action == "format_daily_summary":
        res = format_daily_summary(payload)
        print(json.dumps(res))
    elif action == "evaluate_flood_guard":
        res = evaluate_flood_guard(payload)
        print(json.dumps(res))
    else:
        print(json.dumps({"error": f"Unknown action: {action}", "success": False}))
        sys.exit(1)


if __name__ == "__main__":
    main()

