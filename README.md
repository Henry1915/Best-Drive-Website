# Best Ride – Website + shared backend

This project holds the public website, the staff dashboard and the **one backend (`/api/*`) used by all three products**:
the website, the Passenger App and the Driver App. Deploy it on Netlify (Functions + Blobs).

## Structure
- `public/` – multi-page site: home, become a driver, apply, driver portal, passenger access, support, privacy, admin login, dashboard
- `netlify/functions/api.mjs` – single router; `maintenance.mjs` – daily inactivity check (06:00 UTC)
- `netlify/lib/` – `routes-public`, `routes-driver`, `routes-passenger`, `routes-admin`, auth, crypto, rules, store
- `test/api.test.mjs` – `npm test` (node:test, no network)
- `.env.example` – every setting

## Deploy (Netlify)
1. Put this folder in a Git repo (GitHub/GitLab) and choose **Add new site > Import from Git** in Netlify. `netlify.toml` already sets the publish folder (`public`), functions folder, Node 20, the `/api/*` route, security headers (including a Content-Security-Policy), caching and the 404 page. No build command is needed. (Or drag-and-drop does not run functions: use Git or `netlify deploy --prod`.)
2. **Site settings > Environment variables**: copy everything you need from `.env.example`. Required: `JWT_SECRET` (32+ random chars), `DOC_ENCRYPTION_KEY`, `ADMIN_BOOTSTRAP_EMAIL` and `ADMIN_BOOTSTRAP_PASSWORD` (first sign-in only). Strongly advised: `ALLOWED_ORIGINS`, `SMS_API_KEY`, `PAYSTACK_SECRET_KEY`, `REKOGNITION_*`, `VAPID_*`. Never set `OTP_DEV_ECHO` in production. `npm run check-env` lists what is missing.
3. Deploy, then open `/api/health` (should return `{"ok":true}`) and sign in at `/admin-login.html`. Create real staff accounts, then delete the bootstrap variables and redeploy.
4. Paystack: set the webhook URL to `https://YOUR-SITE/api/webhooks/paystack`.
5. Passenger App and Driver App are separate Netlify sites. In each, `netlify.toml` proxies `/api/*` to this site; add their domains to `ALLOWED_ORIGINS`.
6. Add your custom domain under **Domain management** (HTTPS is automatic). Data is kept in Netlify Blobs; the daily inactivity job runs on its own.

## Key rules implemented
- Drivers sign in with **Driver ID + password**; first-time activation and reset need a code sent to the phone on file. Driver ID alone is never enough.
- Face check on every Go Online and after 5 hours of **online** time; 3 failures go to staff review. Deferred during a trip.
- A ride is claimed atomically by one driver; drivers see no passenger details before accepting, first name only after.
- Offline trip events sync idempotently with original timestamps.
- Commission is recorded per completed trip (default 7%, an example in the spec – confirm).
- Documents and face photos are AES-256-GCM encrypted; staff access is role-based and audited.

## Also included
- **Nearest-driver matching:** the closest online driver gets a request first; every `MATCH_SECONDS` (default 20, `0` = everyone at once) the offer widens to the next closest.
- **Trip sharing:** passengers send a link (`/track.html`) showing first name, vehicle and live position; it stops working an hour after the trip.
- **Saved places** (Home, Work) in the Passenger App, **Live** tab in the dashboard, and a draft **Terms** page (needs legal review).

## Fares and face matching
- **Fares** are set by staff in the dashboard (**Fares** tab: base, per km, minimum, for each vehicle type). Changes are audited.
- **Face matching** uses AWS Rekognition when `REKOGNITION_*` keys are set (create an IAM user allowed only `rekognition:CompareFaces`). Free for 1,000 checks a month for 12 months, then roughly US$1 per 1,000. Check which AWS regions offer Rekognition. Selfies are sent to AWS, so mention it in your privacy notice. If no matching service is configured, drivers cannot go online on the live site (set `FACE_ALLOW_CAPTURE_ONLY=true` only for testing). A camera selfie does not prove a live person (a photo of a photo could pass); Rekognition's separate paid Face Liveness feature would close that.

## Not decided in the specs (configurable, nothing invented)
Reactivation fee, inactivity rule (assumed 30 days online-based, enforcement off), cancellation fee, map provider.

## Local
`npm run local` serves the site and API with a file-based store (`BR_DATA_DIR`, `OTP_DEV_ECHO=true` shows codes).

## Promo codes, cash commission, locking, push alerts, emergency button

- **Promo codes** (Admin > Promos, needs `pricing.manage`): percent or fixed, optional cap, minimum fare, start/end, total uses, uses per passenger and ride type. The passenger enters a code on the fare screen; the discount is taken off the fare at the end of the trip. Best Ride pays for it: the discount is credited against the driver's commission, so the driver is never out of pocket (a driver can end up with a credit, which is netted off the next commission). A cancelled ride gives the use back.
- **Cash commission** (Admin > Collections): a driver's balance is what they owe, less promo credits. When it reaches `COMMISSION_LIMIT_GHS`, or the oldest unpaid trip is older than `COMMISSION_GRACE_DAYS`, the driver stops receiving new trips (never mid-trip). To clear it the driver pays online (Paystack), or pays by mobile money or at the office and taps "I paid" with the transaction or receipt number. Staff then confirm the amount actually received (it must match) or reject it with a reason. Staff can also record cash received in person in one step. Everything is audited.
- **Locking**: `netlify/lib/lock.mjs` gives short-lived locks on top of the store's atomic create. Every change to a trip, a driver record, a promo, a driver's commission ledger and a payment webhook runs under one, so a cancel and an accept at the same instant, two staff clicking Confirm, or a duplicate webhook can never be counted twice. A crashed holder's lock expires after 15 seconds.
- **Push alerts for drivers**: run `node scripts/make-vapid-keys.mjs`, set the three `VAPID_*` variables, and drivers can turn on ride alerts from the app. A new request alerts the nearest online drivers (`PUSH_MAX_DRIVERS`, within `PUSH_RADIUS_KM`) who can take it; commission, break and other notices reach them too. Without keys the app still sounds an alert while it is open. Push needs HTTPS.
- **Emergency button**: passengers (during a trip) and drivers (on the map and during a trip) send an alert with place and trip to the control centre. Emergencies appear first in Admin > Reports with a map link. Repeat presses within two minutes join the same report.

## Staff two-step sign-in, proof of delivery, trip chat
- **Two-step sign-in (TOTP):** each staff member can turn it on under Dashboard > Security (authenticator app + 8 one-time backup codes). Set `ADMIN_REQUIRE_2FA=true` to make it mandatory: staff without it can only reach the Security tab until they enrol. A super-admin can clear a lost phone with `POST /admin/staff/:id/2fa-reset`. Codes cannot be reused and failed attempts lock the account for 15 minutes.
- **Delivery (Moto):** the sender gets a 4-digit code in the Passenger App and gives it to the receiver; the driver must enter it to complete the delivery. After 5 wrong codes the driver is told to contact support. The driver never sees the code.
- **Trip chat:** passenger and driver can message each other while a trip is active (300 characters, 100 messages per trip). Neither needs the other's phone number. The other side also gets a notification (push for drivers).

## Licence expiry, ratings, receipts, support tools
- **Licence expiry:** drivers are reminded at 30, 14, 7 and 1 days (daily job). Once the licence has expired the driver cannot go online (`BLOCK_EXPIRED_LICENCE=false` turns that off). Staff see the list under Dashboard > Licences; the Driver App shows a banner from 30 days out. Staff update the date by re-verifying the driver; there is no self-service renewal yet.
- **Ratings:** the Driver App profile shows the driver's average star rating and count.
- **Receipts:** a completed trip in the Passenger App has a Share receipt button (fare, promo, amount paid, driver, trip ID).
- **Support tools:** Dashboard > Trips has New delivery code for active deliveries (sender is notified); Dashboard > Staff lists staff with two-step status and a Reset button; `GET /admin/export` (super-admin) downloads a JSON backup of drivers, trips, commissions, promos and reports, with no documents, photos or password data.

## Scheduled rides, fees, more document expiry
- **Scheduled rides:** passengers choose Later and a time (20 minutes to 7 days ahead, up to 3 at once). A ride is released to drivers 10 minutes before pickup by `netlify/functions/dispatch.mjs` (every 5 minutes), and also whenever a driver or passenger fetches their list. Cancelling a scheduled ride is always free.
- **Fees** (Dashboard > Fares > Fees, both default 0): a cancellation fee charged only when the passenger cancels after a driver is assigned (recorded on the trip and shown before confirming; collecting it is a manual step for now), and a delivery surcharge added to every Moto fare.
- **Documents:** Dashboard > Documents tracks driving licence (from the application) plus insurance and road-worthiness dates entered by staff. All three get reminders at 30, 14, 7 and 1 days, and an expired one blocks going online.
