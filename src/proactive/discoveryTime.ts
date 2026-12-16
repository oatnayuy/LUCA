// Bun provides Temporal at runtime. Keep conversions in one place until TS
// includes the Temporal declarations in its standard library.
declare const Temporal: {
  Instant: { fromEpochMilliseconds(value: number): {
    toZonedDateTimeISO(zone: string): { toString(options: { timeZoneName: "never" }): string };
  }};
  PlainDateTime: { from(value: string): {
    toZonedDateTime(zone: string, options: { disambiguation: "compatible" }): { epochMilliseconds: number };
  }};
};

export type ReviewWindow = { start: string; end: string; preferred: string };

// Keep the offset on instants, including the repeated hour when daylight saving ends.
export function localInstant(date: Date, zone: string) {
  return Temporal.Instant.fromEpochMilliseconds(date.getTime()).toZonedDateTimeISO(zone)
    .toString({ timeZoneName: "never" });
}

export function wallTime(date: Date, zone: string) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: zone, dateStyle: "short", timeStyle: "medium" }).format(date);
}

function inZone(day: string, time: string, zone: string) {
  return new Date(Temporal.PlainDateTime.from(day + "T" + time)
    .toZonedDateTime(zone, { disambiguation: "compatible" }).epochMilliseconds);
}

// Always recheck at delivery as a cooldown, retry or worker may cross the window.
export function nextWindow(now: Date, zone: string, window: ReviewWindow) {
  const [day, clock] = wallTime(now, zone).split(" ");
  if (clock < window.start) return inZone(day, window.start, zone);
  if (clock >= window.end) {
    const tomorrow = new Date(Date.parse(day) + 86400000).toISOString().slice(0, 10);
    return inZone(tomorrow, window.start, zone);
  }
}

export function reviewAt(day: string, time: string | null, zone: string, window: ReviewWindow) {
  const clock = time && time >= window.start && time < window.end ? time : window.preferred;
  const date = inZone(day, clock, zone);
  return nextWindow(date, zone, window) ?? date;
}
