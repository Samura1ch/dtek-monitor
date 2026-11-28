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
            "Tags": tags
        },
        method="POST"
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        print(f"Пуш '{title}' отправлен в ntfy.sh (статус: {resp.status})")


def format_day_hours(day_hours: dict, time_zones: dict, time_types: dict, day_label: str) -> str:
    if not day_hours:
        return f"{day_label}: данных по часам нет."

    off_hours = []
    for h_idx, status in sorted(day_hours.items(), key=lambda x: int(x[0])):
        if status != "yes":
            slot = time_zones.get(str(h_idx), [f"{h_idx}:00"])[0]
            label = time_types.get(status, status)
            off_hours.append(f"{slot} ({label})")

    if off_hours:
        return f"{day_label}:\n• " + "\n• ".join(off_hours)
    return f"{day_label}: по графику свет весь день."


def format_general_summary(house_info: dict, fact: dict, preset: dict) -> str:
    lines = []
    sub_type = house_info.get("sub_type", "")
    start_date = house_info.get("start_date", "")
    end_date = house_info.get("end_date", "")
    groups = house_info.get("sub_type_reason", [])

    if sub_type:
        lines.append(f"Авария/статус: {sub_type}")
        if start_date or end_date:
            lines.append(f"Период: {start_date} — {end_date}")
    else:
        lines.append("Аварийных отключений нет.")

    if groups:
        group_code = groups[0]
        lines.append(f"Очередь: {group_code}")

        fact_data = fact.get("data", {})
        today_ts = str(fact.get("today", ""))
        time_zones = preset.get("time_zone", {})
        time_types = preset.get("time_type", {})

        today_hours = fact_data.get(today_ts, {}).get(group_code, {})
        lines.append(format_day_hours(today_hours, time_zones, time_types, "Сегодня"))

    return "\n".join(lines)


def format_tomorrow_message(ts_str: str, day_hours: dict, group_code: str, preset: dict) -> tuple[str, str]:
    dt_str = datetime.fromtimestamp(int(ts_str), tz=KYIV_TZ).strftime("%d.%m.%Y")
    time_zones = preset.get("time_zone", {})
    time_types = preset.get("time_type", {})
    title = f"ДТЭК: График на завтра ({dt_str})"
    body = f"Адрес: {STREET}, {HOUSE} · {group_code}\n" + format_day_hours(
        day_hours, time_zones, time_types, f"Расписание на {dt_str}"
    )
    return title, body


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


def find_next_outage(fact_data: dict, today_ts_str: str, group_code: str, now_kyiv: datetime) -> datetime | None:
    keys = sorted(fact_data.keys(), key=lambda x: int(x))
    if not keys:
        return None

    base_ts = int(today_ts_str) if today_ts_str in fact_data else int(keys[0])
    base_midnight = datetime.fromtimestamp(base_ts, tz=KYIV_TZ).replace(
        hour=0, minute=0, second=0, microsecond=0
    )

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
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True)
        context = await browser.new_context(
            user_agent=(
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/131.0.0.0 Safari/537.36"
            ),
            locale="uk-UA"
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
            {"city": CITY, "street": STREET, "csrf": csrf_token}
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
            "data": filtered_fact_data
        }

        checked_iso = now_kyiv.isoformat()

        current_payload = {
            "address": f"{CITY}, {STREET}, {HOUSE}",
            "house_data": house_info,
            "fact_data": filtered_fact_data,
            "checked_at": checked_iso
        }

        old_payload = None
        old_fact_data = {}
        last_warned_outage = ""
        if os.path.exists(STATE_FILE):
            with open(STATE_FILE, "r", encoding="utf-8") as f:
                saved = json.load(f)
                old_fact_data = saved.get("fact", {}).get("data", {})
                last_warned_outage = saved.get("last_warned_outage", "")
                old_payload = {
                    "address": saved.get("address"),
                    "house_data": saved.get("house_data"),
                    "fact_data": old_fact_data
                }

        # Проверяем, нужно ли отправить напоминание за 20 минут до начала отключения
        now_kyiv = datetime.now(KYIV_TZ)
        next_outage = find_next_outage(
            filtered_fact_data,
            str(compact_fact.get("today") or ""),
            group_code,
            now_kyiv
        )
        warned_tag = last_warned_outage
        if next_outage:
            mins_left = (next_outage - now_kyiv).total_seconds() / 60.0
            outage_key = next_outage.isoformat()
            if 0 < mins_left <= 20 and last_warned_outage != outage_key:
                mins_rounded = max(1, round(mins_left))
                hh_mm = next_outage.strftime("%H:%M")
                send_ntfy(
                    title=f"ДТЭК: Отключение через ~{mins_rounded} мин",
                    message=f"Адрес: {STREET}, {HOUSE} ({group_code})\nПлановое отключение в {hh_mm}.",
                    tags="hourglass_flowing_sand,zap"
                )
                warned_tag = outage_key

        full_result = {
            "updated_at": datetime.now(KYIV_TZ).isoformat(),
            "checked_at": checked_iso,
            "address": f"{CITY}, {STREET}, {HOUSE}",
            "house_data": house_info,
            "fact": compact_fact,
            "last_warned_outage": warned_tag,
            "preset": {
                "days": preset.get("days", {}),
                "days_mini": preset.get("days_mini", {}),
                "sch_names": preset.get("sch_names", {}),
                "time_zone": preset.get("time_zone", {}),
                "time_type": preset.get("time_type", {})
            }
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
                    t_title, t_body = format_tomorrow_message(ts_key, tomorrow_hours, group_code, preset)
                    send_ntfy(title=t_title, message=t_body, tags="calendar,zap")
                    new_tomorrow_sent = True

        if old_payload != current_payload and not new_tomorrow_sent:
            print("Обнаружены изменения в графике/статусе! Отправляю уведомление...")
            summary_text = format_general_summary(house_info, compact_fact, preset)
            send_ntfy(
                title="ДТЭК: Обновление по Сонячному 43",
                message=summary_text
            )
        elif not new_tomorrow_sent:
            print("Изменений в графике нет.")


if __name__ == "__main__":
    asyncio.run(fetch_dtek_schedule())
