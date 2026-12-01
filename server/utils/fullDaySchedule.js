import { timeMinutes } from './shiftTime.js';

export const FULL_DAY_WEEKDAYS = [
  ['monday', 'Monday'],
  ['tuesday', 'Tuesday'],
  ['wednesday', 'Wednesday'],
  ['thursday', 'Thursday'],
  ['friday', 'Friday'],
  ['saturday', 'Saturday'],
  ['sunday', 'Sunday'],
];

export function defaultFullDaySchedule() {
  return {
    enabled: false,
    weekdays: Object.fromEntries(FULL_DAY_WEEKDAYS.map(([day]) => [day, { enabled: false, start: '', end: '' }])),
  };
}

export function normalizeFullDaySchedule(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Provide a weekly Full Day schedule.');
  if (typeof value.enabled !== 'boolean') throw new Error('Choose whether to use recurring Full Day hours.');
  if (!value.weekdays || typeof value.weekdays !== 'object' || Array.isArray(value.weekdays)) {
    throw new Error('Provide Full Day hours for each weekday.');
  }
  const allowedDays = new Set(FULL_DAY_WEEKDAYS.map(([day]) => day));
  if (Object.keys(value.weekdays).some((day) => !allowedDays.has(day))) throw new Error('The schedule contains an unknown weekday.');

  const weekdays = Object.fromEntries(FULL_DAY_WEEKDAYS.map(([day]) => {
    const entry = value.weekdays[day] ?? { enabled: false };
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.enabled !== 'boolean') {
      throw new Error(`Choose whether Full Day hours are scheduled on ${day}.`);
    }
    if (!entry.enabled) return [day, { enabled: false, start: '', end: '' }];
    const start = String(entry.start || '').trim();
    const end = String(entry.end || '').trim();
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(start) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(end)
      || timeMinutes(start) == null || timeMinutes(end) == null || start === end) {
      throw new Error(`Enter valid, different start and end times for ${day}.`);
    }
    return [day, { enabled: true, start, end }];
  }));
  return { enabled: value.enabled, weekdays };
}

export function parseFullDaySchedule(value) {
  try {
    return normalizeFullDaySchedule(JSON.parse(value || ''));
  } catch {
    return defaultFullDaySchedule();
  }
}

export function fullDayScheduleForDate(schedule, date) {
  if (!schedule?.enabled || !/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return null;
  const [year, month, day] = date.split('-').map(Number);
  const dateObject = new Date(Date.UTC(year, month - 1, day, 12));
  if (dateObject.getUTCFullYear() !== year || dateObject.getUTCMonth() !== month - 1 || dateObject.getUTCDate() !== day) return null;
  const weekday = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][dateObject.getUTCDay()];
  const scheduledDay = schedule.weekdays?.[weekday];
  return {
    label: 'full_day',
    start: scheduledDay?.enabled ? scheduledDay.start : null,
    end: scheduledDay?.enabled ? scheduledDay.end : null,
  };
}
