// Business rules from the specification. Pure functions, so they are easy to test and to change.
import { addDays, daysBetween, todayStr, cfg } from "./util.mjs";

export const BREAK_NOTICE_DAYS = 10;
export const BREAK_MAX_DAYS = 40;

// Returns a list of problems; empty means the request is valid.
export function validateBreak(start, end, now = new Date()) {
  const errs = [];
  const days = daysBetween(start, end) + 1;
  if (days < 1) errs.push("The end date must be on or after the start date.");
  if (daysBetween(todayStr(now), start) < BREAK_NOTICE_DAYS)
    errs.push(`Breaks must be requested at least ${BREAK_NOTICE_DAYS} days before they start. The earliest start date is ${addDays(todayStr(now), BREAK_NOTICE_DAYS)}.`);
  if (days > BREAK_MAX_DAYS) errs.push(`A break cannot be longer than ${BREAK_MAX_DAYS} days. You asked for ${days}.`);
  return { errs, days };
}

// Application status machine. Keys are current status, values are the statuses admin or applicant may move to.
export const APP_STATUSES = ["draft", "submitted", "under_review", "needs_correction", "approved", "rejected"];
export const TRANSITIONS = {
  draft: ["submitted"],
  submitted: ["under_review", "needs_correction", "approved", "rejected"],
  under_review: ["needs_correction", "approved", "rejected"],
  needs_correction: ["submitted"],
  rejected: ["submitted"], // resubmission route, only when staff allow it (canResubmit)
  approved: [],
};
export const canMove = (from, to) => (TRANSITIONS[from] || []).includes(to);

export const REQUIRED_DOCS = ["ghanaCardFront", "ghanaCardBack", "selfie", "licenceFront", "licenceBack", "vehicleDocs"];

// ---- voluntary inactivity (ASSUMPTION: the spec leaves the measurement open) ----
// A driver counts as voluntarily inactive when they have not been ONLINE for INACTIVITY_DAYS days.
// Being online with no ride requests keeps lastOnlineAt fresh, so those drivers are never flagged.
// Drivers with an approved break covering today are exempt (the countdown is paused).
export function inactivityStatus(driver, breaks, now = new Date()) {
  const days = Number(cfg("INACTIVITY_DAYS", 30));
  const today = todayStr(now);
  const onBreak = breaks.some(b => b.driverId === driver.driverId && b.status === "approved" && b.start <= today && today <= b.end);
  if (onBreak) return { state: "paused_break", days: 0 };
  // The countdown restarts when an approved break ends.
  const endedBreaks = breaks.filter(b => b.driverId === driver.driverId && b.status === "approved" && b.end < today).map(b => b.end);
  const lastBreakEnd = endedBreaks.sort().pop();
  const since = [driver.lastOnlineAt?.slice(0, 10), driver.activatedAt?.slice(0, 10), lastBreakEnd].filter(Boolean).sort().pop();
  const idle = since ? daysBetween(since, today) : 0;
  const state = idle >= days ? "overdue" : idle >= days - 5 ? "reminder" : "ok";
  return { state, days: idle, limit: days };
}
