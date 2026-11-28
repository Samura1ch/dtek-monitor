import asyncio
import json
import os
import urllib.request
from datetime import datetime
from playwright.async_api import async_playwright

CITY = "м. Кривий Ріг"
STREET = "мікр. Сонячний"
HOUSE = "43"
URL = "https://www.dtek-dnem.com.ua/ua/shutdowns"
STATE_FILE = "schedule.json"

# Топик берем из переменной окружения GitHub Secrets (или впиши свой для локального теста)
NTFY_TOPIC = os.environ.get("NTFY_TOPIC", "dtek-kr-sonyachny43-9821")


def send_ntfy(title: str, message: str, priority: str = "high"):
    if not NTFY_TOPIC:
        print("NTFY_TOPIC не задан, уведомление пропущено.")
        return

    req = urllib.request.Request(
        f"https://ntfy.sh/{NTFY_TOPIC}",
        data=message.encode("utf-8"),
        headers={
            "Title": title.encode("utf-8"),
            "Priority": priority,
            "Tags": "zap,warning"
        },
        method="POST"
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        print(f"Пуш отправлен в ntfy.sh (статус: {resp.status})")


def format_summary(house_info: dict, preset: dict) -> str:
    lines = []
    sub_type = house_info.get("sub_type", "")
    start_date = house_info.get("start_date", "")
    end_date = house_info.get("end_date", "")
    groups = house_info.get("sub_type_reason", [])

    if sub_type:
        lines.append(f"Статус: {sub_type}")
        if start_date or end_date:
            lines.append(f"Период: {start_date} — {end_date}")
    else:
        lines.append("Аварийных отключений нет.")

    if groups:
        group_code = groups[0]
        lines.append(f"Очередь: {group_code}")

        # Пытаемся вытащить часы отключения на сегодня из preset
        data_map = preset.get("data", {})
        time_zones = preset.get("time_zone", {})
        if data_map and group_code in data_map:
            first_day_ts = sorted(data_map[group_code].keys())[0]
            hours_map = data_map[group_code][first_day_ts]
            off_hours = []
            for h_idx, status in sorted(hours_map.items(), key=lambda x: int(x[0])):
                if status in ("no", "maybe", "first", "second"):
                    slot = time_zones.get(str(h_idx), [f"{h_idx}:00"])[0]
                    off_hours.append(f"{slot} ({status})")
            if off_hours:
                lines.append("Слоты без света (сегодня): " + ", ".join(off_hours))
            else:
                lines.append("Сегодня по графику без отключений.")

    return "\n".join(lines)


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

        print(f"[{datetime.now().strftime('%H:%M:%S')}] Открываю сайт ДТЭК...")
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

        preset = response_data.get("preset", {})

        # Формируем текущее состояние (без метки времени для честного сравнения)
        current_payload = {
            "address": f"{CITY}, {STREET}, {HOUSE}",
            "house_data": house_info,
            "preset_data": preset.get("data", {})
        }

        old_payload = None
        if os.path.exists(STATE_FILE):
            with open(STATE_FILE, "r", encoding="utf-8") as f:
                saved = json.load(f)
                old_payload = {
                    "address": saved.get("address"),
                    "house_data": saved.get("house_data"),
                    "preset_data": saved.get("preset", {}).get("data", {})
                }

        # Сохраняем полный актуальный файл
        full_result = {
            "updated_at": datetime.now().isoformat(),
            "address": f"{CITY}, {STREET}, {HOUSE}",
            "house_data": house_info,
            "preset": preset
        }
        with open(STATE_FILE, "w", encoding="utf-8") as f:
            json.dump(full_result, f, ensure_ascii=False, indent=2)

        if old_payload != current_payload:
            print("Обнаружены изменения в графике! Отправляю уведомление...")
            summary_text = format_summary(house_info, preset)
            send_ntfy(
                title="ДТЭК: Обновление по Сонячному 43",
                message=summary_text
            )
        else:
            print("Изменений нет. Уведомление не требуется.")


if __name__ == "__main__":
    asyncio.run(fetch_dtek_schedule())