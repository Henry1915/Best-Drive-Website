// Runs every day at 06:00 UTC: break-ending reminders, inactivity reminders, and (only if INACTIVITY_ENFORCE=true) deactivation.
import { runMaintenance } from "../lib/ops.mjs";
export const config = { schedule: "0 6 * * *" };
export default async () => {
  const out = await runMaintenance({ enforce: process.env.INACTIVITY_ENFORCE === "true" });
  console.log("maintenance", JSON.stringify(out));
};
