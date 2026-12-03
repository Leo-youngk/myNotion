/**
 * Date/time context for prompts. The system prompt only carries a day-level date line so the cached
 * prompt prefix changes once a day; the exact local time goes into the latest user message.
 */

export const DEFAULT_TIME_ZONE = 'Asia/Shanghai';
const resolvedZones = new Map<string, string>();
const formatters = new Map<string, Intl.DateTimeFormat>();

const WEEKDAYS: Record<string, string> = {
  Sun: '星期日', Mon: '星期一', Tue: '星期二', Wed: '星期三', Thu: '星期四', Fri: '星期五', Sat: '星期六',
};

/** Returns a valid IANA time zone, falling back to Asia/Shanghai for missing or unknown values. */
export function resolveTimeZone(input?: unknown): string {
  if (typeof input !== 'string') return DEFAULT_TIME_ZONE;
  const candidate = input.trim();
  if (!candidate || candidate.length > 80) return DEFAULT_TIME_ZONE;
  const cached = resolvedZones.get(candidate);
  if (cached) return cached;
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: candidate }).resolvedOptions().timeZone || DEFAULT_TIME_ZONE;
    if (resolvedZones.size >= 64) resolvedZones.delete(resolvedZones.keys().next().value!);
    resolvedZones.set(candidate, resolved);
    return resolved;
  } catch {
    return DEFAULT_TIME_ZONE;
  }
}

export interface LocalDateParts {
  date: string; // YYYY-MM-DD
  time: string; // HH:mm
  weekday: string; // 星期X
}

export function localDateParts(now: Date, timeZone: string): LocalDateParts {
  const tz = resolveTimeZone(timeZone);
  let formatter = formatters.get(tz);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
    });
    if (formatters.size >= 64) formatters.delete(formatters.keys().next().value!);
    formatters.set(tz, formatter);
  }
  const parts = formatter.formatToParts(now);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? '';
  const hour = get('hour') === '24' ? '00' : get('hour');
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    time: `${hour}:${get('minute')}`,
    weekday: WEEKDAYS[get('weekday')] ?? '',
  };
}

/** Day-level line for system prompts (stable for the whole day, so prompt caching keeps working). */
export function buildDateLine(now: Date, timeZone: string): string {
  const tz = resolveTimeZone(timeZone);
  const { date, weekday } = localDateParts(now, tz);
  return `当前日期：${date} ${weekday}（${tz}）；“今天/明天/本周”以此为准，日期统一写 YYYY-MM-DD。`;
}

/** Exact local time for the latest user message's context block. */
export function buildTimeLine(now: Date, timeZone: string): string {
  const tz = resolveTimeZone(timeZone);
  const { date, time, weekday } = localDateParts(now, tz);
  return `[当前时间] ${date} ${weekday} ${time}（${tz}）`;
}
