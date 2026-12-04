import asyncio
import json
import os
import urllib.request
from datetime import datetime
from zoneinfo import ZoneInfo
from playwright.async_api import async_playwright

CITY = os.environ.get("DTEK_CITY", "").strip()
STREET = os.environ.get("DTEK_STREET", "").strip()
HOUSE = os.environ.get("DTEK_HOUSE", "").strip()
TARGET_GROUP = os.environ.get("DTEK_GROUP", "").strip()
NTFY_TOPIC = os.environ.get("NTFY_TOPIC", "").strip()

URL = "https://www.dtek-dnem.com.ua/ua/shutdowns"
STATE_FILE = "schedule.json"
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
        print(f"Пуш отправлен в ntfy.sh (статус: {resp.status})")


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


def extract_house_status_key(house_info: dict) -> tuple[str, str, str]:
    return (
        (house_info.get("sub_type") or "").strip(),
        (house_info.get("start_date") or "").strip(),
        (house_info.get("end_date") or "").strip(),
    )


def format_house_status(house_info: dict) -> list[str]:
    sub_type, start_date, end_date = extract_house_status_key(house_info)
    lines = []
    if sub_type:
        lines.append(f"Статус/авария: {sub_type}")
    else:
        lines.append("Статус/авария: активных аварийных статусов нет")
    if start_date:
        lines.append(f"Начало: {start_date}")
    if end_date:
        lines.append(f"Включение: {end_date}")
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


def format_today_schedule_message(today_ts: str, day_hours: dict, group_code: str, addr_label: str) -> tuple[str, str]:
    dt_str = (
        datetime.fromtimestamp(int(today_ts), tz=KYIV_TZ).strftime("%d.%m.%Y")
        if str(today_ts).isdigit()
        else "сегодня"
    )
    title = f"ДТЭК: Изменение графика ({dt_str})"
    body = f"Адрес: {addr_label} · {group_code}\n" + format_day_intervals(day_hours, f"Сегодня ({dt_str})")
    return title, body


def format_tomorrow_message(ts_str: str, day_hours: dict, group_code: str, addr_label: str) -> tuple[str, str]:
    dt_str = datetime.fromtimestamp(int(ts_str), tz=KYIV_TZ).strftime("%d.%m.%Y")
    title = f"ДТЭК: График на завтра ({dt_str})"
    body = f"Адрес: {addr_label} · {group_code}\n" + format_day_intervals(day_hours, f"Интервалы на {dt_str}")
    return title, body


def format_house_alert_message(house_info: dict, group_code: str, addr_label: str) -> tuple[str, str]:
    sub_type, _, _ = extract_house_status_key(house_info)
    title = "ДТЭК: Авария / статус по адресу" if sub_type else "ДТЭК: Статус по адресу обновлён"
    lines = [f"Адрес: {addr_label} · {group_code}"]
    lines.extend(format_house_status(house_info))
    return title, "\n".join(lines)


async def fetch_dtek_schedule():
    if not (CITY and STREET and HOUSE):
        print("Адрес в переменных окружения не задан — пропуск фонового парсинга.")
        return

    addr_full = f"{CITY}, {STREET}, {HOUSE}"
    addr_short = f"{STREET}, {HOUSE}"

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

        now_dt = datetime.now(KYIV_TZ)
        print(f"[{now_dt.strftime('%H:%M:%S')}] Открываю сайт ДТЭК...")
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

        street_houses = response_data.get("data", {})
        house_info = street_houses.get(HOUSE)
        if not house_info:
            raise RuntimeError(f"Дом {HOUSE} не найден в ответе ДТЭК.")

        fact = response_data.get("fact", {})
        preset = response_data.get("preset", {})
        reasons = house_info.get("sub_type_reason") or []
        if TARGET_GROUP:
            group_code = TARGET_GROUP
        else:
            group_code = reasons[0] if reasons else "GPV1.1"

        all_fact_data = fact.get("data", {})
        compact_fact = {
            "today": fact.get("today"),
            "update": fact.get("update"),
            "data": all_fact_data,
        }

        old_house_info = {}
        old_fact_data = {}
        has_prev_state = False
        if os.path.exists(STATE_FILE):
            with open(STATE_FILE, "r", encoding="utf-8") as f:
                saved = json.load(f)
                old_house_info = saved.get("house_data") or {}
                old_fact_data = (saved.get("fact") or {}).get("data") or {}
                has_prev_state = True

        full_result = {
            "updated_at": now_dt.isoformat(),
            "address": addr_full,
            "address_parts": {
                "city": CITY,
                "street": STREET,
                "house": HOUSE,
            },
            "street_houses": sorted(list(street_houses.keys())),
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

        if not has_prev_state:
            print("Первый запуск: базовое состояние сохранено.")
            return

        today_ts_str = str(compact_fact.get("today") or "")
        today_ts_num = int(today_ts_str) if today_ts_str.isdigit() else 0

        # 1. Пуш об авариях / статусе дома
        if extract_house_status_key(old_house_info) != extract_house_status_key(house_info):
            a_title, a_body = format_house_alert_message(house_info, group_code, addr_short)
            send_ntfy(title=a_title, message=a_body, priority="urgent", tags="rotating_light,zap")

        # 2. Пуш об изменениях в графике на сегодня
        new_today_hours = all_fact_data.get(today_ts_str, {}).get(group_code, {})
        old_today_hours = old_fact_data.get(today_ts_str, {}).get(group_code, {})
        if new_today_hours != old_today_hours:
            s_title, s_body = format_today_schedule_message(today_ts_str, new_today_hours, group_code, addr_short)
            send_ntfy(title=s_title, message=s_body, priority="high", tags="zap,warning")

        # 3. Пуш о выходе / изменении графика на завтра
        for ts_key, day_groups in sorted(all_fact_data.items(), key=lambda x: int(x[0])):
            if int(ts_key) > today_ts_num:
                tomorrow_hours = day_groups.get(group_code, {})
                prev_tomorrow_hours = old_fact_data.get(ts_key, {}).get(group_code)
                if prev_tomorrow_hours != tomorrow_hours:
                    t_title, t_body = format_tomorrow_message(ts_key, tomorrow_hours, group_code, addr_short)
                    send_ntfy(title=t_title, message=t_body, priority="high", tags="calendar,zap")


if __name__ == "__main__":
    asyncio.run(fetch_dtek_schedule())
