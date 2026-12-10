// Trip chat between passenger and driver, so neither needs the other's phone number.
import { store, listJSON } from "./store.mjs";
import { json, readJson, bad, notFound, conflict, nowIso, sortableId, str } from "./util.mjs";
import { currentUser, currentDriver } from "./common.mjs";
import { notify } from "./services.mjs";

const LIVE = ["assigned", "arrived", "started"];
const view = m => ({ id: m.id, from: m.from, text: m.text, at: m.at });

async function list(tripId, after) {
  const l = await listJSON(`chat/${tripId}/`, { limit: 200 });
  return l.filter(m => !after || m.at > after).sort((a, b) => a.id < b.id ? -1 : 1).map(view);
}
async function send(t, from, text) {
  if (!LIVE.includes(t.status)) throw conflict("Messages can only be sent while the trip is active");
  const s = await store(); const msg = str(text, "Message", { max: 300 });
  if ((await listJSON(`chat/${t.id}/`, { limit: 100 })).length >= 100) throw conflict("This trip has reached its message limit");
  const m = { id: sortableId("MSG"), from, text: msg, at: nowIso() };
  await s.setJSON(`chat/${t.id}/${m.id}`, m);
  const toUser = from === "passenger" ? (await s.getJSON(`driver/${t.driverId}`))?.userId : t.passengerId;
  if (toUser) { try { await notify(toUser, from === "passenger" ? "Message from your passenger" : "Message from your driver", msg.slice(0, 120)); } catch {} }
  return view(m);
}

export const routes = [
  ["GET", "/trips/:id/messages", async ({ req, params, url }) => {
    const u = await currentUser(req); const t = await (await store()).getJSON(`trip/${params.id}`);
    if (!t || t.passengerId !== u.id) throw notFound();
    return json({ messages: await list(t.id, url.searchParams.get("after")), open: LIVE.includes(t.status) });
  }],
  ["POST", "/trips/:id/messages", async ({ req, params }) => {
    const u = await currentUser(req); const t = await (await store()).getJSON(`trip/${params.id}`);
    if (!t || t.passengerId !== u.id) throw notFound();
    return json({ message: await send(t, "passenger", (await readJson(req)).text) }, 201);
  }],
  ["GET", "/driver/trips/:id/messages", async ({ req, params, url }) => {
    const { d } = await currentDriver(req); const t = await (await store()).getJSON(`trip/${params.id}`);
    if (!t || t.driverId !== d.driverId) throw notFound();
    return json({ messages: await list(t.id, url.searchParams.get("after")), open: LIVE.includes(t.status) });
  }],
  ["POST", "/driver/trips/:id/messages", async ({ req, params }) => {
    const { d } = await currentDriver(req); const t = await (await store()).getJSON(`trip/${params.id}`);
    if (!t || t.driverId !== d.driverId) throw notFound();
    return json({ message: await send(t, "driver", (await readJson(req)).text) }, 201);
  }],
];
