'use strict';
const DAY = 86400000;
const WEEK = 7 * DAY;

// The Unix epoch is Thursday. Shift to a Monday boundary before rounding.
function monday(ts) {
  return Math.floor((ts + 3 * DAY) / WEEK) * WEEK - 3 * DAY;
}

// A first visit is the earliest retained, consented session for this site.
// Scan the covering index in person/time order so earlier visits disqualify
// returning people even when those visits precede the selected dates.
function retention(db, { siteId, from, to }) {
  const now = Date.now();
  const last = to ? Date.parse(to + 'T00:00:00Z') : Math.floor(now / DAY) * DAY;
  const start = from ? Date.parse(from + 'T00:00:00Z') : last - 6 * DAY;
  const end = Math.min(last + DAY, now + 1);
  if (!(start < end)) return [];

  const rows = db.prepare(`SELECT person, ts FROM returning_sessions
    WHERE site_id=? AND ts<? ORDER BY person, ts`).iterate(siteId, end);
  const cohorts = new Map();
  let person, firstWeek, lastWeek, cohort;
  for (const row of rows) {
    const week = monday(row.ts);
    if (row.person !== person) {
      person = row.person;
      cohort = null;
      if (row.ts < start) continue;
      firstWeek = lastWeek = week;
      if (!cohorts.has(week)) {
        cohorts.set(week, {
          week: new Date(week).toISOString().slice(0, 10),
          visitors: 0,
          returns: [1, 2, 3, 4].map(n => week + (n + 1) * WEEK <= end ? 0 : null),
        });
      }
      cohort = cohorts.get(week);
      cohort.visitors++;
    } else if (cohort && week !== lastWeek) {
      const index = (week - firstWeek) / WEEK - 1;
      if (index < 4 && cohort.returns[index] !== null) cohort.returns[index]++;
      lastWeek = week;
    }
  }
  return Array.from(cohorts.values()).sort((a, b) => a.week.localeCompare(b.week));
}

module.exports = { retention };
