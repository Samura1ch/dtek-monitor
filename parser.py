import asyncio
import json
import os
import urllib.request
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo
from playwright.async_api import async_playwright

CITY = "м. Кривий Ріг"
STREET = "мікр. Сонячний"
HOUSE = "43"
URL = "https://www.dtek-dnem.com.ua/ua/shutdowns"
APP_URL = "https://samura1ch.github.io/dtek-ui/"
STATE_FILE = "schedule.json"
NTFY_TOPIC = os.environ.get("NTFY_TOPIC", "")
KYIV_TZ = ZoneInfo("Europe/Kyiv")


def send_ntfy(title: str, message: str, priority: str = "high", tags: str = "zap"):
    if not NTFY_TOPIC:
        print("NTFY_TOPIC не задан, уведомление пропущено.")
        return

    body = f"{message}\n{APP_URL}".strip()
    req = urllib.request.Request(
        f"https://ntfy.sh/{NTFY_TOPIC}",
        data=body.encode("utf-8"),
        headers={
            "Title": title.encode("utf-8"),
            "Priority": priority,
            "Tags": tags,
            "Click": APP_URL,
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        print(f"Пуш '{title}' отправлен в ntfy.sh (статус: {resp.status})")


def build_half_hour_slots(day_hours: dict) -> list[bool]:
    slots = []
    for h in range(1, 25):
        code = day_hours.get(str(h), "yes")
        h1, h2 = True, True
        if code in ("no", "maybe"):
            h1, h2 = False, False
        elif code in ("first", "mfirst"):
            h1 = False
        elif code in ("second", "msecond"):
            h2 = False
        slots.extend([h1, h2])
    return slots


def format_intervals(day_hours: dict) -> str:
    if not day_hours:
        return "нет данных"

    slots = build_half_hour_slots(day_hours)
    intervals = []
    start_idx = 0
    cur_state = slots[0]

    for i in range(1, len(slots) + 1):
        if i == len(slots) or slots[i] != cur_state:
            start_mins = start_idx * 30
            end_mins = i * 30
            t_start = f"{start_mins // 60:02d}:{start_mins % 60:02d}"
            t_end = "24:00" if end_mins == 1440 else f"{end_mins // 60:02d}:{end_mins % 60:02d}"
            label = "свет есть" if cur_state else "нет света"
            intervals.append(f"{t_start} - {t_end} {label}")
            if i < len(slots):
                start_idx = i
                cur_state = slots[i]

    return "\n".join(intervals)


def format_general_summary(house_info: dict, fact: dict) -> str:
    parts = []
    sub_type = house_info.get("sub_type", "")
    if sub_type:
        period = f" ({house_info.get('start_date', '')}—{house_info.get('end_date', '')})".strip(" ()")
        parts.append(f"{sub_type}{f' [{period}]' if period else ''}")

    groups = house_info.get("sub_type_reason", [])
    if groups:
        group_code = groups[0]
        fact_data = fact.get("data", {})
        today_ts = str(fact.get("today", ""))
        today_hours = fact_data.get(today_ts, {}).get(group_code, {})
        parts.append(format_intervals(today_hours))

    return "\n".join(parts)


def format_tomorrow_message(ts_str: str, day_hours: dict, group_code: str) -> tuple[str, str]:
    dt_str = datetime.fromtimestamp(int(ts_str), tz=KYIV_TZ).strftime("%d.%m.%Y")
    title = f"Завтра ({dt_str}) · {group_code}"
    body = format_intervals(day_hours)
    return title, body


def find_next_outage(fact_data: dict, group_code: str, now_kyiv: datetime) -> datetime | None:
    keys = sorted(fact_data.keys(), key=lambda x: int(x))
    if not keys:
        return None

    timeline = []
    for k in keys:
        day_start = datetime.fromtimestamp(int(k), tz=KYIV_TZ).replace(
            hour=0, minute=0, second=0, microsecond=0
        )
        day_slots = build_half_hour_slots(fact_data.get(k, {}).get(group_code, {}))
        for idx, is_on in enumerate(day_slots):
            slot_time = day_start + timedelta(minutes=30 * idx)
            timeline.append((slot_time, is_on))

    for i in range(len(timeline) - 1):
        slot_time, is_on = timeline[i]
        next_time, next_on = timeline[i + 1]
        if slot_time <= now_kyiv < next_time and is_on and not next_on:
            return next_time
        if slot_time > now_kyiv and is_on and not next_on:
            return next_time

    return None


async def fetch_dtek_schedule():
    now_kyiv = datetime.now(KYIV_TZ)
    checked_iso = now_kyiv.isoformat()

    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True)
        context = await browser.new_context(
            user_agent=(
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/131.0.0.0 Safari/537.36"
            ),
            locale="uk-UA",
        )
        page = await context.new_page()

        print(f"[{now_kyiv.strftime('%H:%M:%S')}] Открываю сайт ДТЭК...")
        await page.goto(URL, wait_until="networkidle", timeout=60000)

        csrf_token = await page.get_attribute('meta[name="csrf-token"]', "content")
        if not csrf_token:
            raise RuntimeError("Не удалось получить CSRF-токен.")

        response_data = await page.evaluate(
            """async ({ city, street, csrf }) => {
                const formData = new URLSearchParams();
                formData.append('method', 'getHomeNum');
                formData.append('data[0][name]', 'city');
                formData.append('data[0][value]', city);
                formData.append('data[1][name]', 'street');
                formData.append('data[1][value]', street);
                formData.append('data[2][name]', 'updateFact');
                formData.append('data[2][value]', new Date().toLocaleDateString('uk-UA'));

                const res = await fetch('/ua/ajax', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                        'X-Requested-With': 'XMLHttpRequest',
                        'X-CSRF-Token': csrf
                    },
                    body: formData.toString()
                });
                return await res.json();
            }""",
            {"city": CITY, "street": STREET, "csrf": csrf_token},
        )
        await browser.close()

        house_info = response_data.get("data", {}).get(HOUSE)
        if not house_info:
            raise RuntimeError(f"Дом {HOUSE} не найден в ответе ДТЭК.")

        fact = response_data.get("fact", {})
        preset = response_data.get("preset", {})
        group_code = (house_info.get("sub_type_reason") or ["GPV4.1"])[0]

        filtered_fact_data = {
            ts: {group_code: groups[group_code]}
            for ts, groups in fact.get("data", {}).items()
            if group_code in groups
        }
        compact_fact = {
            "today": fact.get("today"),
            "update": fact.get("update"),
            "data": filtered_fact_data,
        }

        current_payload = {
            "address": f"{CITY}, {STREET}, {HOUSE}",
            "house_data": house_info,
            "fact_data": filtered_fact_data,
            "checked_at": checked_iso,
        }

        old_payload = None
        old_fact_data = {}
        last_warned_outage = ""
        if os.path.exists(STATE_FILE):
            with open(STATE_FILE, "r", encoding="utf-8") as f:
                saved = json.load(f)
                old_fact_data = saved.get("fact", {}).get("data", {})
                last_warned_outage = saved.get("last_warned_outage", "")
                old
