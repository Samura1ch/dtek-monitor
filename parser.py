import asyncio
import json
import os
import urllib.request
from datetime import datetime
from zoneinfo import ZoneInfo
from playwright.async_api import async_playwright

CITY = "м. Кривий Ріг"
STREET = "мікр. Сонячний"
HOUSE = "43"
TARGET_GROUP = "GPV4.1"
URL = "https://www.dtek-dnem.com.ua/ua/shutdowns"
STATE_FILE = "schedule.json"
NTFY_TOPIC = os.environ.get("NTFY_TOPIC", "")
KYIV_TZ = ZoneInfo("Europe/Kyiv")


def send_ntfy(title: str, message: str, priority: str = "high", tags: str = "zap,warning"):
    if not NTFY_TOPIC:
        print("NTFY_TOPIC не задан, уведомление пропущено.")
        return

    req = urllib.request.Request(
        f"https://ntfy.sh/{NTFY_TOPIC}",
        data=message.encode("utf-8"),
        headers={
            "Title": title.encode("utf-8"),
            "Priority": priority,
            "Tags": tags,
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        print(f"Пуш '{title}' отправлен в ntfy.sh (статус: {resp.status})")


def half_hour_slots(day_hours: dict) -> list[bool]:
    slots = []
    for h in range(1, 25):
        code = day_hours.get(str(h), "yes")
        h1 = True
        h2 = True
        if code in ("no", "maybe"):
            h1 = False
            h2 = False
        elif code in ("first", "mfirst"):
            h1 = False
        elif code in ("second", "msecond"):
            h2 = False
        slots.extend([h1, h2])
    return slots


def fmt_mins(total_mins: int) -> str:
    if total_mins == 1440:
        return "24:00"
    hh = total_mins // 60
    mm = total_mins % 60
    return f"{hh:02d}:{mm:02d}"


def build_intervals(day_hours: dict) -> list[tuple[str, bool]]:
    slots = half_hour_slots(day_hours)
    if not slots:
        return []

    intervals = []
    start = 0
    state = slots[0]
    for i in range(1, len(slots) + 1):
        if i == len(slots) or slots[i] != state:
            label = "свет есть" if state else "нет света"
            intervals.append((f"{fmt_mins(start * 30)} - {fmt_mins(i * 30)} {label}", state))
            if i < len(slots):
                start = i
                state = slots[i]
    return intervals


def format_house_status(house_info: dict) -> list[str]:
    lines = []
    sub_type = (house_info.get("sub_type") or "").strip()
    start_date = (house_info.get("start_date") or "").strip()
    end_date = (house_info.get("end_date") or "").strip()

    if sub_type:
        lines.append(f"Статус: {sub_type}")
    if end_date:
        lines.append(f"Включение: {end_date}")
    if start_date and not end_date:
        lines.append(f"Начало: {start_date}")
    return lines


def format_day_intervals(day_hours: dict, day_label: str) -> str:
    if not day_hours:
        return f"{day_label}: почасовой график отсутствует."

    intervals = build_intervals(day_hours)
    if len(intervals) == 1 and intervals[0][1] is True:
        return f"{day_label}: 00:00 - 24:00 свет есть"

    lines = [f"{day_label}:"]
    for text, _ in intervals:
        lines.append(f"• {text}")
    return "\n".join(lines)


def format_general_summary(house_info: dict, fact: dict, group_code: str) -> str:
    lines = format_house_status(house_info)
    lines.append(f"Очередь: {group_code}")

    fact_data = fact.get("data", {})
    today_ts = str(fact.get("today", ""))
    today_hours = fact_data.get(today_ts, {}).get(group_code, {})
    lines.append(format_day_intervals(today_hours, "Сегодня"))

    return "\n".join(lines)


def format_tomorrow_message(ts_str: str, day_hours: dict, group_code: str, house_info: dict) -> tuple[str, str]:
    dt_str = datetime.fromtimestamp(int(ts_str), tz=KYIV_TZ).strftime("%d.%m.%Y")
    title = f"ДТЭК: График на завтра ({dt_str})"
    lines = [f"Адрес: {STREET}, {HOUSE} · {group_code}"]
    lines.extend(format_house_status(house_info))
    lines.append(format_day_intervals(day_hours, f"Интервалы на {dt_str}"))
    return title, "\n".join(lines)


async def fetch_dtek_schedule():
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

        print(f"[{datetime.now(KYIV_TZ).strftime('%H:%M:%S')}] Открываю сайт ДТЭК...")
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
        reasons = house_info.get("sub_type_reason") or []
        group_code = TARGET_GROUP if TARGET_GROUP in reasons else (reasons[0] if reasons else TARGET_GROUP)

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
        }

        old_payload = None
        old_fact_data = {}
        if os.path.exists(STATE_FILE):
            with open(STATE_FILE, "r", encoding="utf-8") as f:
                saved = json.load(f)
                old_fact_data = saved.get("fact", {}).get("data", {})
                old_payload = {
                    "address": saved.get("address"),
                    "house_data": saved.get("house_data"),
                    "fact_data": old_fact_data,
                }

        full_result = {
            "updated_at": datetime.now(KYIV_TZ).isoformat(),
            "address": f"{CITY}, {STREET}, {HOUSE}",
            "house_data": house_info,
            "fact": compact_fact,
            "preset": {
                "days": preset.get("days", {}),
                "days_mini": preset.get("days_mini", {}),
                "sch_names": preset.get("sch_names", {}),
                "time_zone": preset.get("time_zone", {}),
                "time_type": preset.get("time_type", {}),
            },
        }
        with open(STATE_FILE, "w", encoding="utf-8") as f:
            json.dump(full_result, f, ensure_ascii=False, indent=2)

        today_ts_num = int(compact_fact.get("today") or 0)
        new_tomorrow_sent = False
        for ts_key, day_groups in sorted(filtered_fact_data.items(), key=lambda x: int(x[0])):
            if int(ts_key) > today_ts_num:
                tomorrow_hours = day_groups.get(group_code, {})
                prev_tomorrow_hours = old_fact_data.get(ts_key, {}).get(group_code)
                if prev_tomorrow_hours != tomorrow_hours:
                    print(f"Обнаружен новый/обновлённый график на завтра ({ts_key})!")
                    t_title, t_body = format_tomorrow_message(ts_key, tomorrow_hours, group_code, house_info)
                    send_ntfy(title=t_title, message=t_body, tags="calendar,zap")
                    new_tomorrow_sent = True

        if old_payload != current_payload and not new_tomorrow_sent:
            print("Обнаружены изменения в графике/статусе! Отправляю уведомление...")
            summary_text = format_general_summary(house_info, compact_fact, group_code)
            send_ntfy(
                title="ДТЭК: Обновление по Сонячному 43",
                message=summary_text,
            )
        elif not new_tomorrow_sent:
            print("Изменений в графике нет.")


if __name__ == "__main__":
    asyncio.run(fetch_dtek_schedule())
