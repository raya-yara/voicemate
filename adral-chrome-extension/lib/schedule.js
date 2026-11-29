// Recurring tasks: when they run next (pure, unit-tested), and keeping chrome.alarms in step.
//
// Times are the user's local wall-clock time, so "9:00 every weekday" stays 9:00 across DST.
// Monthly runs on a day the month doesn't have (the 31st in April) fall on its last day. If
// Chrome is closed when a run is due, Chrome fires the alarm once at next launch.

export const FREQUENCIES = ["daily", "weekdays", "weekly", "monthly"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const ALARM_PREFIX = "schedule:";

const ordinal = (n) => {
  const tail = n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th";
  return `${n}${tail}`;
};

/** The first run strictly after `from` (ms). */
export function nextRunAt(schedule, from = Date.now()) {
  const [hours, minutes] = schedule.time.split(":").map(Number);
  const start = new Date(from);
  const at = (date) => {
    const run = new Date(date);
    run.setHours(hours, minutes, 0, 0);
    return run;
  };
  if (schedule.frequency === "monthly") {
    for (let i = 0; i < 14; i++) {
      const year = start.getFullYear();
      const month = start.getMonth() + i;
      const days = new Date(year, month + 1, 0).getDate();
      const run = at(new Date(year, month, Math.min(schedule.day, days)));
      if (run.getTime() > from) return run.getTime();
    }
  }
  for (let i = 0; i < 8; i++) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    const run = at(day);
    if (run.getTime() <= from) continue;
    const weekday = run.getDay();
    if (schedule.frequency === "weekdays" && (weekday === 0 || weekday === 6)) continue;
    if (schedule.frequency === "weekly" && weekday !== schedule.weekday) continue;
    return run.getTime();
  }
  throw new Error(`Can't compute the next run for ${JSON.stringify(schedule)}`);
}

export function describeSchedule(schedule) {
  const time = schedule.time;
  switch (schedule.frequency) {
    case "daily": return `Every day at ${time}`;
    case "weekdays": return `Every weekday at ${time}`;
    case "weekly": return `Every ${WEEKDAYS[schedule.weekday]} at ${time}`;
    case "monthly": return `Monthly on the ${ordinal(schedule.day)} at ${time}`;
    default: return time;
  }
}

/** Check and normalize user input; throws an Error with a message fit for the form. */
export function validateSchedule(input) {
  const name = String(input.name ?? "").trim();
  const prompt = String(input.prompt ?? "").trim();
  const frequency = String(input.frequency ?? "");
  const time = String(input.time ?? "").trim();
  if (!prompt) throw new Error("Say what VoiceMate should do.");
  if (!FREQUENCIES.includes(frequency)) throw new Error("Pick how often it runs.");
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error("Pick a time like 09:00.");
  const schedule = {
    id: input.id || crypto.randomUUID(),
    name: name || prompt.slice(0, 40),
    prompt,
    frequency,
    time,
    enabled: input.enabled !== false,
    startUrl: String(input.startUrl ?? "").trim(),
  };
  if (schedule.startUrl && !/^https?:\/\//i.test(schedule.startUrl)) schedule.startUrl = `https://${schedule.startUrl}`;
  if (schedule.startUrl && !URL.canParse(schedule.startUrl)) {
    throw new Error("The start page isn't a valid web address.");
  }
  if (frequency === "weekly") {
    schedule.weekday = Number(input.weekday);
    if (!(schedule.weekday >= 0 && schedule.weekday <= 6)) throw new Error("Pick a day of the week.");
  }
  if (frequency === "monthly") {
    schedule.day = Number(input.day);
    if (!(Number.isInteger(schedule.day) && schedule.day >= 1 && schedule.day <= 31)) {
      throw new Error("Pick a day of the month from 1 to 31.");
    }
  }
  return schedule;
}

/** Stored schedules, their alarms, and starting their runs as background tasks. */
export class ScheduleManager {
  constructor({ tasks, broadcast }) {
    this.tasks = tasks;
    this.broadcast = broadcast;
  }

  async list() {
    const { schedules = [] } = await chrome.storage.local.get("schedules");
    return schedules;
  }

  async store(schedules) {
    await chrome.storage.local.set({ schedules });
    this.broadcast({ type: "schedules", schedules });
  }

  async arm(schedule) {
    const name = ALARM_PREFIX + schedule.id;
    await chrome.alarms.clear(name);
    if (!schedule.enabled) return schedule;
    schedule.nextRunAt = nextRunAt(schedule);
    await chrome.alarms.create(name, { when: schedule.nextRunAt });
    return schedule;
  }

  async save(input) {
    const schedule = validateSchedule(input);
    const schedules = await this.list();
    const previous = schedules.find((s) => s.id === schedule.id);
    Object.assign(schedule, { lastRunAt: previous?.lastRunAt ?? null, lastTaskId: previous?.lastTaskId ?? null });
    await this.arm(schedule);
    await this.store([...schedules.filter((s) => s.id !== schedule.id), schedule]);
    return schedule;
  }

  async remove(id) {
    await chrome.alarms.clear(ALARM_PREFIX + id);
    await this.store((await this.list()).filter((s) => s.id !== id));
  }

  /** Re-arm every schedule (service worker start, install): alarms and storage agree. */
  async sync() {
    const schedules = await this.list();
    for (const schedule of schedules) await this.arm(schedule);
    const known = new Set(schedules.map((s) => ALARM_PREFIX + s.id));
    for (const alarm of await chrome.alarms.getAll()) {
      if (alarm.name.startsWith(ALARM_PREFIX) && !known.has(alarm.name)) await chrome.alarms.clear(alarm.name);
    }
    await this.store(schedules);
  }

  async run(id) {
    const schedules = await this.list();
    const schedule = schedules.find((s) => s.id === id);
    if (!schedule) throw new Error("That schedule no longer exists.");
    const taskId = await this.tasks.send({
      text: schedule.prompt, source: "schedule", title: schedule.name, scheduleId: schedule.id,
      startUrl: schedule.startUrl || undefined, foreground: false,
    });
    schedule.lastRunAt = Date.now();
    schedule.lastTaskId = taskId;
    await this.store(schedules);
    return taskId;
  }

  async onAlarm(alarm) {
    if (!alarm.name.startsWith(ALARM_PREFIX)) return;
    const id = alarm.name.slice(ALARM_PREFIX.length);
    const schedule = (await this.list()).find((s) => s.id === id);
    if (!schedule?.enabled) return;
    await this.run(id);
    const schedules = await this.list();
    const fresh = schedules.find((s) => s.id === id);
    if (fresh) await this.arm(fresh);
    await this.store(schedules);
  }
}
