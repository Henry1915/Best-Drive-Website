// Run before deploying: node scripts/check-env.mjs   (reads the current environment, e.g. after `netlify env:pull`)
const need = [["JWT_SECRET", v => v && v.length >= 32, "32+ random characters"],
  ["DOC_ENCRYPTION_KEY", v => !!v, "set (see .env.example)"]];
const warn = [["ALLOWED_ORIGINS", "Passenger and Driver app domains"], ["PAYSTACK_SECRET_KEY", "online payments"], ["SMS_API_KEY", "OTP and notice SMS"],
  ["REKOGNITION_ACCESS_KEY_ID", "face matching"], ["VAPID_PUBLIC_KEY", "driver push alerts"], ["ADMIN_BOOTSTRAP_EMAIL", "first admin (remove after first sign-in)"]];
let bad = 0;
for (const [k, ok, hint] of need) if (!ok(process.env[k])) { console.log("MISSING  " + k + " - " + hint); bad++; }
for (const [k, what] of warn) if (!process.env[k]) console.log("not set  " + k + " - " + what);
if (process.env.OTP_DEV_ECHO === "true") { console.log("UNSAFE   OTP_DEV_ECHO=true must not be set in production"); bad++; }
if (process.env.FACE_ALLOW_CAPTURE_ONLY === "true") console.log("note     FACE_ALLOW_CAPTURE_ONLY=true is for testing only");
console.log(bad ? "\nFix the items above." : "\nRequired settings look fine.");
process.exit(bad ? 1 : 0);
