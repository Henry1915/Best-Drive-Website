// Prints a VAPID key pair for driver push notifications. Put the values in Netlify environment variables.
import { makeVapidKeys } from "../netlify/lib/push.mjs";
const k = makeVapidKeys();
console.log(`VAPID_PUBLIC_KEY=${k.publicKey}\nVAPID_PRIVATE_KEY=${k.privateKey}\nVAPID_SUBJECT=mailto:you@yourdomain.com`);
