import moment from "moment-timezone";

interface ActivityDays {
  expression: string;
  parameters: Record<string, Date>;
}

// TypeORM stores submission DATETIME values using the driver's local clock.
// Bind Date objects exactly as submission creation does, including at offset changes.
function storageClock(date: Date) {
  return +date - date.getTimezoneOffset() * 60000;
}

const calendars = new Map<string, ActivityDays>();

export function activityDays(timezone: string, now: string, days: number): ActivityDays | null {
  if (!timezone || !moment.tz.zone(timezone) || !Number.isInteger(days) || days < 1) return null;
  const today = moment(now, moment.ISO_8601, true).tz(timezone);
  if (!today.isValid() || today.year() < 1002 || today.year() > 9998) return null;
  const key = `${timezone}:${today.format("YYYY-MM-DD")}:${days}`;
  const cached = calendars.get(key);
  if (cached) return cached;

  // Advance calendar labels separately so a skipped midnight never shifts subsequent days.
  const label = moment.utc([today.year(), today.month(), today.date()]).subtract(days - 1, "days");
  const midnight = () => moment.tz([label.year(), label.month(), label.date()], timezone).toDate();
  let previous = midnight();
  const parameters: Record<string, Date> = { firstDay: previous };
  const runs: string[] = [];
  let start = 0;
  let anchor = "firstDay";
  for (let i = 1; i <= days; i++) {
    label.add(1, "day");
    const next = midnight();
    const duration = storageClock(next) - storageClock(previous);
    previous = next;
    if (duration === 86400000 && i !== days) continue;
    // Each run has ordinary days and possibly one short or long final day.
    // Clamp the extra hour of a long day into its own bucket.
    const boundary = i === days ? "afterLastDay" : `day${i}`;
    parameters[boundary] = next;
    const bucket = `${start} + TIMESTAMPDIFF(DAY, :${anchor}, submitTime)`;
    runs.push(`WHEN submitTime < :${boundary} THEN LEAST(${i - 1}, ${bucket})`);
    start = i;
    anchor = boundary;
  }
  const calendar = { expression: `CASE ${runs.join(" ")} END`, parameters };
  if (calendars.size >= 32) calendars.delete(calendars.keys().next().value);
  calendars.set(key, calendar);
  return calendar;
}
