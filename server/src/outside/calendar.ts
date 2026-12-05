/**
 * Scheduled US macro releases the council watches for (DES-933 `event` signal). Our own file, so the names here are the
 * only words from outside signals that reach a prompt.
 *
 * Sources, read 2026-12-06:
 * - CPI: https://www.bls.gov/schedule/news_release/cpi.htm (8:30 a.m. Eastern)
 * - Employment Situation: https://www.bls.gov/schedule/news_release/empsit.htm (8:30 a.m. Eastern)
 * - FOMC: https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm lists the meeting days (2027 marked
 *   tentative there). The time is the Fed's usual 2:00 p.m. Eastern statement on the last day; the page does not state it.
 * Eastern is UTC-5 until 2027-03-14, UTC-4 after.
 */
export interface CalendarEvent {
  name: string;
  /** ISO time (UTC). */
  at: string;
}

export const CALENDAR: readonly CalendarEvent[] = [
  { name: "FOMC rate decision", at: "2026-12-09T19:00:00Z" },
  { name: "US CPI release", at: "2026-12-10T13:30:00Z" },
  { name: "US jobs report", at: "2027-01-08T13:30:00Z" },
  { name: "US CPI release", at: "2027-01-13T13:30:00Z" },
  { name: "FOMC rate decision", at: "2027-01-27T19:00:00Z" },
  { name: "US jobs report", at: "2027-02-05T13:30:00Z" },
  { name: "US CPI release", at: "2027-02-11T13:30:00Z" },
  { name: "US jobs report", at: "2027-03-05T13:30:00Z" },
  { name: "US CPI release", at: "2027-03-10T13:30:00Z" },
  { name: "FOMC rate decision", at: "2027-03-17T18:00:00Z" },
];
