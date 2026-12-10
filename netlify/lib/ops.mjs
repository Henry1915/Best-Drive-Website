import { store, listJSON } from "./store.mjs";
import { cfg, nowIso, todayStr, daysBetween } from "./util.mjs";
import { inactivityStatus } from "./rules.mjs";
import { audit, notify } from "./services.mjs";
import { sweepLocks } from "./lock.mjs";

export async function allBreaks() { return listJSON("break/", { limit: 1000 }); }
// Documents with an expiry date: the driving licence (from the application) plus insurance and road-worthiness, which staff enter on the driver.
// daysLeft is negative once expired.
export async function docStatuses(d, s) {
  const lic = (await (s || await store()).getJSON(`app/${d.appId}`))?.data?.licence?.expiry || null;
  const dates = { licence: lic, insurance: d.docDates?.insurance || null, roadworthy: d.docDates?.roadworthy || null };
  const label = { licence: "Driving licence", insurance: "Insurance", roadworthy: "Road-worthiness" };
  return Object.entries(dates).filter(([, e]) => e).map(([key, expiry]) => ({ key, label: label[key], expiry, daysLeft: daysBetween(todayStr(), expiry) }));
}
export const LICENCE_REMIND_DAYS = [30, 14, 7, 1];
export async function allDrivers() { return listJSON("driver/", { limit: 5000, newestFirst: false }); }

export async function deactivate(driver, reason, actor) {
  const s = await store();
  driver.status = "inactive";
  driver.deactivation = { at: nowIso(), reason };
  await s.setJSON(`driver/${driver.driverId}`, driver);
  await audit(actor, "driver.deactivate", driver.driverId, { reason });
  await notify(driver.userId, "Account deactivated", "Your account is deactivated. Sign in to the Best Ride website to see how to reactivate it.");
}

// Inactivity and break reminders. Reports always; deactivates only when enforce is true.
export async function runMaintenance({ enforce = false, actor = "system:scheduler" } = {}) {
  const s = await store();
  const drivers = (await allDrivers()).filter(d => d.status === "active");
  const breaks = await allBreaks();
  const today = todayStr();
  const out = { reminded: [], deactivated: [], breakReminders: [], wouldDeactivate: [] };
  await sweepLocks();

  // document expiry (licence, insurance, road-worthiness): reminder at 30, 14, 7 and 1 days, once each
  out.licenceReminders = [];
  for (const d of drivers) {
    let changed = false; d.docReminded = d.docReminded || {};
    for (const x of await docStatuses(d, s)) {
      const mark = `${x.expiry}:${x.daysLeft}`;
      if (LICENCE_REMIND_DAYS.includes(x.daysLeft) && d.docReminded[x.key] !== mark) {
        await notify(d.userId, `${x.label} expiring`, x.daysLeft === 1 ? `Your ${x.label.toLowerCase()} expires tomorrow. You cannot go online after it expires. Contact Best Ride support to update it.` : `Your ${x.label.toLowerCase()} expires in ${x.daysLeft} days (${x.expiry}). Contact Best Ride support to update it before then.`);
        d.docReminded[x.key] = mark; changed = true; out.licenceReminders.push(`${d.driverId}:${x.key}`);
      }
    }
    if (changed) await s.setJSON(`driver/${d.driverId}`, d);
  }

  // reminder before an approved break ends
  const lead = Number(cfg("BREAK_REMINDER_DAYS", 3));
  for (const b of breaks) {
    if (b.status === "approved" && !b.reminderSent && daysBetween(today, b.end) === lead) {
      const d = drivers.find(x => x.driverId === b.driverId);
      if (d) { await notify(d.userId, "Break ending", `Your approved break ends on ${b.end}. Be ready to go back online.`); }
      b.reminderSent = true; await s.setJSON(`break/${b.id}`, b); out.breakReminders.push(b.id);
    }
  }
  for (const d of drivers) {
    const st = inactivityStatus(d, breaks);
    if (st.state === "reminder" && d.inactivityReminderOn !== today) {
      await notify(d.userId, "Come back online", `You have not been online for ${st.days} days. Accounts are deactivated after ${st.limit} days of not working. You can request a temporary break if you need time off.`);
      d.inactivityReminderOn = today; await s.setJSON(`driver/${d.driverId}`, d); out.reminded.push(d.driverId);
    } else if (st.state === "overdue") {
      if (enforce) { await deactivate(d, `No online activity for ${st.days} days`, actor); out.deactivated.push(d.driverId); }
      else out.wouldDeactivate.push(d.driverId);
    }
  }
  return out;
}
