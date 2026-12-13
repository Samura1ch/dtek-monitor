export function parseDtekDateTime(value) {
  if (!value || typeof value !== "string") return null;
  const match = value.trim().match(/^(\d{2}):(\d{2})\s+(\d{2})\.(\d{2})\.(\d{4})$/);
  if (!match) return null;
  const [, hour, minute, day, month, year] = match;
  const result = new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), 0);
  return Number.isNaN(result.getTime()) ? null : result;
}

export function hasDaySchedule(dayHours) {
  return Boolean(dayHours && typeof dayHours === "object" && Object.keys(dayHours).length > 0);
}

export function halfHourArray(dayHours) {
  const slots = [];
  for (let hour = 1; hour <= 24; hour += 1) {
    const code = dayHours?.[String(hour)] || "yes";
    let firstHalf = true;
    let secondHalf = true;
    if (code === "no" || code === "maybe") {
      firstHalf = false;
      secondHalf = false;
    } else if (code === "first" || code === "mfirst") {
      firstHalf = false;
    } else if (code === "second" || code === "msecond") {
      secondHalf = false;
    }
    slots.push(firstHalf, secondHalf);
  }
  return slots;
}

export function fmtMins(totalMinutes) {
  if (totalMinutes === 1440) return "24:00";
  const hours = String(Math.floor(totalMinutes / 60)).padStart(2, "0");
  const minutes = String(totalMinutes % 60).padStart(2, "0");
  return `${hours}:${minutes}`;
}

export function formatHmFromDate(date) {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function buildIntervals(slots) {
  const intervals = [];
  if (!Array.isArray(slots) || !slots.length) return intervals;
  let start = 0;
  let state = slots[0];

  for (let index = 1; index <= slots.length; index += 1) {
    if (index === slots.length || slots[index] !== state) {
      intervals.push({
        text: `${fmtMins(start * 30)} - ${fmtMins(index * 30)} ${state ? "свет есть" : "нет света"}`,
        isOn: state,
      });
      if (index < slots.length) {
        start = index;
        state = slots[index];
      }
    }
  }
  return intervals;
}

export function getTodayAndNextSlots(fact, queue) {
  const factData = fact?.data || {};
  const keys = Object.keys(factData).sort((a, b) => Number(a) - Number(b));
  const todayKey = String(fact?.today || keys[0] || "");
  const todayHours = (queue && factData?.[todayKey]?.[queue]) || {};
  const nextKey = keys.find((key) => Number(key) > Number(todayKey));
  const nextHours = nextKey ? (factData?.[nextKey]?.[queue] || {}) : null;
  return {
    keys,
    todayKey,
    todayHours,
    hasSchedule: hasDaySchedule(todayHours),
    slots: nextHours ? [...halfHourArray(todayHours), ...halfHourArray(nextHours)] : halfHourArray(todayHours),
  };
}
