// Every 5 minutes: scheduled rides whose pickup time is within 10 minutes become live requests.
import { releaseDueScheduled } from "../lib/routes-passenger.mjs";
export const config = { schedule: "*/5 * * * *" };
export default async () => { console.log("dispatch", await releaseDueScheduled()); };
