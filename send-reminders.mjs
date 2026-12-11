// DueBee reminder sender — the FREE (no-card) way.
//
// Runs on a schedule in GitHub Actions (see
// .github/workflows/duebee-reminders.yml). Each run:
//   1. Reads every student in Firestore (users/<uid> for the push
//      token, users/<uid>/state/app for homework + reminder settings).
//   2. Works out whose evening ("due tomorrow") or morning
//      ("due today") reminder is due right now.
//   3. Sends a Firebase Cloud Messaging web push to their device.
//   4. Writes a "sent" marker back so nobody gets buzzed twice.
//
// Data shapes match the DueBee app exactly (firebase-duebee/public/
// index.html):
//   users/<uid>            { fcmToken, fcmTokenUpdatedAt, ...profile }
//   users/<uid>/state/app  {
//     homework: [{ id, subject, title, dueDate: "YYYY-MM-DD", done }],
//     reminderSettings: { on, evening, eveningTime: "19:00",
//                         morning, morningTime: "07:00" },
//     reminderFired: { "YYYY-MM-DD|evening": true, ... }
//   }
//
// Environment:
//   FIREBASE_SERVICE_ACCOUNT  the service-account JSON, as one string
//                             (a GitHub Actions secret — never commit it)
//   DRY_RUN=1                 log what would be sent; send/write nothing
//   FORCE=1                   ignore the time window (manual test runs);
//                             still respects dedupe markers
//
// Timezone: America/Chicago for everyone, for now. A student in
// another timezone would get reminders at Chicago times. Fixing that
// means saving each student's timezone in the app first.
//
// This script never logs push tokens or the service-account key.

export const TIME_ZONE = "America/Chicago";
export const APP_URL = "https://duebee.web.app/";

// How long after a student's chosen time a reminder may still go out.
// The workflow runs every 15 minutes and GitHub can start runs a few
// minutes late, so the window is generous — but a morning reminder
// must never buzz someone at night just because earlier runs failed.
export const WINDOW_MINUTES = 180;

export const REMINDER_DEFAULTS = {
  on: false,
  evening: true,
  eveningTime: "19:00",
  morning: true,
  morningTime: "07:00",
};

// "Now" as Chicago wall-clock parts: { dateISO: "YYYY-MM-DD",
// minutes: minutes since midnight }.
export function chicagoNow(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type).value;
  return {
    dateISO: `${get("year")}-${get("month")}-${get("day")}`,
    minutes: Number(get("hour")) * 60 + Number(get("minute")),
  };
}

export function addDaysISO(dateISO, days) {
  const [y, m, d] = dateISO.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

// "19:00" -> 1140. Returns null for anything unparseable.
export function parseTimeToMinutes(timeStr) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(timeStr || "").trim());
  if (!match) return null;
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  if (hh > 23 || mm > 59) return null;
  return hh * 60 + mm;
}

// Unfinished homework due on a given date, same rule as the app's
// reminderItemsFor(): !done && dueDate === iso.
export function itemsDueOn(homework, dateISO) {
  if (!Array.isArray(homework)) return [];
  return homework.filter((h) => h && !h.done && h.dueDate === dateISO);
}

export function firedKey(dateISO, kind) {
  return `${dateISO}|${kind}`;
}

// Decide which reminders (0, 1, or 2) are due for one student right now.
// Pure function — no Firebase — so it can be unit-tested.
//
//   settings   reminderSettings from state/app (may be missing/partial)
//   homework   homework array from state/app
//   fired      merged dedupe markers { "YYYY-MM-DD|evening": true }
//   now        { dateISO, minutes } in Chicago time (see chicagoNow)
//   force      ignore the time window (manual test), keep dedupe
//
// Returns [{ kind: "evening"|"morning", key, items: [...] }, ...]
export function dueReminders({ settings, homework, fired, now, force = false }) {
  const s = { ...REMINDER_DEFAULTS, ...(settings || {}) };
  if (!s.on) return [];
  const sent = fired || {};
  const plans = [
    { kind: "evening", enabled: s.evening, time: s.eveningTime, offsetDays: 1 },
    { kind: "morning", enabled: s.morning, time: s.morningTime, offsetDays: 0 },
  ];
  const due = [];
  for (const plan of plans) {
    if (!plan.enabled) continue;
    const start = parseTimeToMinutes(plan.time);
    if (start === null) continue;
    if (!force && (now.minutes < start || now.minutes >= start + WINDOW_MINUTES)) continue;
    const key = firedKey(now.dateISO, plan.kind);
    if (sent[key]) continue;
    const items = itemsDueOn(homework, addDaysISO(now.dateISO, plan.offsetDays));
    if (!items.length) continue;
    due.push({ kind: plan.kind, key, items });
  }
  return due;
}

// Notification text. Lists up to 3 items, then "+N more".
export function reminderMessage(kind, items) {
  const when = kind === "evening" ? "tomorrow" : "today";
  const label = (h) => (h.subject ? `${h.subject}: ${h.title}` : String(h.title || "Homework"));
  let body;
  if (items.length === 1) {
    const h = items[0];
    body = h.subject
      ? `${h.subject} homework "${h.title}" is due ${when} — get it done quick!`
      : `"${h.title}" is due ${when} — get it done quick!`;
  } else {
    const names = items.slice(0, 3).map(label).join(", ");
    const more = items.length > 3 ? ` +${items.length - 3} more` : "";
    body = `Due ${when}: ${names}${more} — get it done quick!`;
  }
  return { title: "🐝 DueBee reminder", body };
}

// ---------------------------------------------------------------------
// Everything below talks to Firebase. It only runs when this file is
// executed directly (node send-reminders.mjs), never on import, so the
// tests can import the pure functions above without firebase-admin.
// ---------------------------------------------------------------------

async function main() {
  const dryRun = process.env.DRY_RUN === "1";
  const force = process.env.FORCE === "1";
  const rawKey = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!rawKey) {
    console.error("FIREBASE_SERVICE_ACCOUNT is not set. In GitHub: repo Settings -> Secrets and variables -> Actions. See README-SETUP.md.");
    process.exit(1);
  }
  let serviceAccount;
  try {
    serviceAccount = JSON.parse(rawKey);
  } catch {
    console.error("FIREBASE_SERVICE_ACCOUNT is not valid JSON. Paste the whole downloaded key file, exactly as-is. See README-SETUP.md.");
    process.exit(1);
  }

  const admin = (await import("firebase-admin")).default;
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
  const db = admin.firestore();
  const messaging = admin.messaging();

  const now = chicagoNow();
  console.log(
    `DueBee reminders run — Chicago time ${now.dateISO} ` +
      `${String(Math.floor(now.minutes / 60)).padStart(2, "0")}:${String(now.minutes % 60).padStart(2, "0")}` +
      `${dryRun ? " (DRY RUN: nothing will be sent or written)" : ""}${force ? " (FORCE: time window ignored)" : ""}`
  );

  const usersSnap = await db.collection("users").get();
  console.log(`Found ${usersSnap.size} student account(s).`);
  let sentCount = 0;
  let skippedNoToken = 0;

  for (const userDoc of usersSnap.docs) {
    const uid = userDoc.id;
    const user = userDoc.data() || {};
    const stateSnap = await db.doc(`users/${uid}/state/app`).get();
    if (!stateSnap.exists) continue;
    const state = stateSnap.data() || {};

    // Dedupe markers live in two places:
    //  - state/app.reminderFired: shared with the open-app reminder, so
    //    a student never gets both an in-app buzz and a push.
    //  - users/<uid>.reminderPushSent: written only by this sender.
    //    The app rewrites state/app from its in-memory copy on every
    //    change, which could erase a marker the sender just wrote
    //    there; the app never rewrites the users/<uid> doc, so this
    //    copy is the one that cannot be clobbered.
    const fired = { ...(state.reminderFired || {}), ...(user.reminderPushSent || {}) };
    const due = dueReminders({
      settings: state.reminderSettings,
      homework: state.homework,
      fired,
      now,
      force,
    });
    if (!due.length) continue;

    if (!user.fcmToken) {
      skippedNoToken += 1;
      console.log(`- ${uid}: reminder due but no push token saved yet (student hasn't allowed notifications, or the VAPID key isn't in the app yet). Skipping.`);
      continue;
    }

    for (const reminder of due) {
      const { title, body } = reminderMessage(reminder.kind, reminder.items);
      if (dryRun) {
        console.log(`- ${uid}: WOULD SEND ${reminder.kind} reminder: "${title}" / "${body}"`);
        continue;
      }
      try {
        await messaging.send({
          token: user.fcmToken,
          notification: { title, body },
          data: { url: APP_URL },
          webpush: { fcmOptions: { link: APP_URL } },
        });
        sentCount += 1;
        console.log(`- ${uid}: sent ${reminder.kind} reminder (${reminder.items.length} item(s) due).`);
      } catch (err) {
        const code = err && err.code ? err.code : "unknown";
        if (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token") {
          // Stale token (app removed, permission revoked, browser data
          // cleared). Drop it so future runs skip this device; the app
          // saves a fresh token next time the student signs in.
          await userDoc.ref.update({
            fcmToken: admin.firestore.FieldValue.delete(),
            fcmTokenUpdatedAt: admin.firestore.FieldValue.delete(),
          });
          console.log(`- ${uid}: push token is stale (${code}); removed it. No reminder sent.`);
          continue;
        }
        console.error(`- ${uid}: send failed (${code}). Will retry on the next run.`);
        continue; // no marker written, so the next run tries again
      }

      // Mark as sent in both places (see dedupe note above). Prune
      // markers older than a week, like the app does.
      const cutoff = addDaysISO(now.dateISO, -7);
      const prune = (map) =>
        Object.fromEntries(Object.entries(map || {}).filter(([k]) => k.slice(0, 10) >= cutoff));
      await userDoc.ref.set(
        { reminderPushSent: { ...prune(user.reminderPushSent), [reminder.key]: true } },
        { merge: true }
      );
      await db.doc(`users/${uid}/state/app`).set(
        { reminderFired: { ...prune(state.reminderFired), [reminder.key]: true } },
        { merge: true }
      );
    }
  }

  console.log(
    `Done. ${dryRun ? "Dry run only — " : ""}${sentCount} reminder(s) sent` +
      (skippedNoToken ? `, ${skippedNoToken} student(s) skipped (no token)` : "") +
      "."
  );
}

const isDirectRun =
  process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isDirectRun) {
  main().catch((err) => {
    console.error("Reminder run failed:", err && err.message ? err.message : err);
    process.exit(1);
  });
}
