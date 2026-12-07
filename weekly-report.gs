/**
 * Weekly client report email (Google Apps Script)
 *
 * Every Friday afternoon this reads the support desk and emails the client:
 * what was done this week, what is in progress, what is waiting on them,
 * and what is coming next week, grouped by website.
 *
 * Setup (once)
 *   1. Go to script.google.com, New project, paste this whole file.
 *   2. Fill in the five settings below.
 *   3. Project Settings (gear icon) → Time zone → (GMT+00:00) London.
 *   4. In the function dropdown pick "sendTestToMe" and press Run.
 *      Approve the permission prompt. Check the email in your inbox.
 *   5. When it looks right, pick "install" and press Run. Done.
 *
 * From then on it sends every Friday at about 4pm UK time.
 * To pause it, run "uninstall".
 */

const DESK_URL      = "https://support-desk-4o8i.onrender.com";
const INTAKE_KEY    = "PASTE_YOUR_INTAKE_KEY_HERE";   // same value as INTAKE_KEY on Render
const CLIENT_EMAIL  = "client@example.com";           // the client's address (comma separate for more)
const MY_EMAIL      = "you@example.com";              // you get a copy and the test emails
const DASHBOARD_URL = "";                             // Looker Studio link, once it exists
const SENDER_NAME   = "Marjan · SEO & Web Development";

function install() {
  uninstall();
  ScriptApp.newTrigger("sendWeeklyReport")
    .timeBased().onWeekDay(ScriptApp.WeekDay.FRIDAY).atHour(16).create();
  Logger.log("Weekly report scheduled for Fridays around 4pm.");
}

function uninstall() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === "sendWeeklyReport")
    .forEach(t => ScriptApp.deleteTrigger(t));
}

function sendWeeklyReport() { send_(CLIENT_EMAIL, MY_EMAIL); }
function sendTestToMe()     { send_(MY_EMAIL, ""); }

// On Render's free plan the desk sleeps when idle and takes up to a minute to wake.
function wake_() {
  for (let i = 0; i < 4; i++) {
    try {
      if (UrlFetchApp.fetch(DESK_URL + "/api/health", { muteHttpExceptions: true }).getResponseCode() === 200) return;
    } catch (e) { /* still waking */ }
    Utilities.sleep(20000);
  }
}

function send_(to, cc) {
  wake_();
  const res = UrlFetchApp.fetch(DESK_URL + "/api/report/weekly", {
    headers: { "x-intake-key": INTAKE_KEY },
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) {
    throw new Error("Support desk returned " + res.getResponseCode() + ": " + res.getContentText().slice(0, 200));
  }
  const r = JSON.parse(res.getContentText());
  const subject = "Weekly SEO report" + (r.week ? " · Week " + r.week : "") +
    " · Expert Legal Reports & Expert Direct Barristers";

  const opts = { name: SENDER_NAME, htmlBody: html_(r) };
  if (cc) opts.cc = cc;
  MailApp.sendEmail(to, subject, text_(r), opts);
}

/* ---------- email body ---------- */

const esc_ = s => String(s == null ? "" : s)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const date_ = iso => iso
  ? Utilities.formatDate(new Date(String(iso).slice(0, 10) + "T12:00:00Z"), "Europe/London", "EEE d MMM") : "";

function section_(title, items, empty, extra) {
  let h = '<h3 style="font:600 15px Arial,sans-serif;color:#14532d;margin:22px 0 8px">' + title + "</h3>";
  if (!items.length) return h + '<p style="font:14px Arial,sans-serif;color:#57534e;margin:0">' + empty + "</p>";
  h += '<table style="border-collapse:collapse;width:100%;font:14px Arial,sans-serif">';
  items.forEach(t => {
    h += '<tr><td style="padding:7px 10px 7px 0;border-bottom:1px solid #e7e2d9;vertical-align:top;width:120px;' +
      'color:#57534e;font-size:12px;text-transform:uppercase;letter-spacing:.05em">' + esc_(t.property) + "</td>" +
      '<td style="padding:7px 0;border-bottom:1px solid #e7e2d9;color:#1c1917">' + esc_(t.title) +
      (extra ? '<div style="color:#57534e;font-size:12.5px">' + extra(t) + "</div>" : "") + "</td></tr>";
  });
  return h + "</table>";
}

function html_(r) {
  const total = r.totals.reduce((a, x) => a + x.total, 0);
  const done = r.totals.reduce((a, x) => a + x.done, 0);
  const pct = total ? Math.round(done / total * 100) : 0;

  let h = '<div style="max-width:640px;margin:0 auto;background:#faf8f4;padding:24px;border:1px solid #e7e2d9">';
  h += '<p style="font:12px Arial,sans-serif;letter-spacing:.12em;text-transform:uppercase;color:#14532d;margin:0">' +
    "Weekly report" + (r.week ? " · Week " + r.week : "") + "</p>";
  h += '<h2 style="font:400 24px Georgia,serif;color:#1c1917;margin:6px 0 4px">Expert Legal Reports &amp; Expert Direct Barristers</h2>';
  h += '<p style="font:14px Arial,sans-serif;color:#57534e;margin:0 0 6px">Overall plan progress: <b style="color:#14532d">' +
    done + " of " + total + " tasks done (" + pct + "%)</b></p>";

  h += section_("✅ Done this week", r.done, "Nothing marked done this week.", t => t.targets ? "Delivered: " + esc_(t.targets) : "");
  h += section_("🔄 In progress", r.in_progress, "Nothing in progress right now.", t => t.due_date ? "Due " + date_(t.due_date) : "");
  h += section_("⚠️ Waiting on you", r.blocked, "Nothing is waiting on you. Thank you!",
    t => t.status === "Need to check" ? "Please check and approve on the project desk" : esc_(t.blocked_by || t.status));
  h += section_("➡️ Coming next week", r.next, "Next week's tasks will appear here.", t => "Due " + date_(t.due_date));

  if (DASHBOARD_URL) {
    h += '<p style="font:14px Arial,sans-serif;margin:24px 0 0"><a href="' + DASHBOARD_URL +
      '" style="background:#14532d;color:#fff;padding:10px 16px;text-decoration:none;display:inline-block">Open your live dashboard</a></p>';
  }
  h += '<p style="font:14px Arial,sans-serif;color:#1c1917;margin:24px 0 0">Any questions, just reply to this email.<br><br>Best regards,<br>Marjan</p>';
  h += '<p style="font:12px Arial,sans-serif;color:#57534e;margin:18px 0 0">Live task board: <a href="' + DESK_URL + '" style="color:#14532d">' + DESK_URL + "</a></p>";
  return h + "</div>";
}

function text_(r) {
  const list = (title, items) => title + "\n" + (items.length
    ? items.map(t => "- [" + t.property + "] " + t.title).join("\n") : "- none") + "\n\n";
  return "Weekly report" + (r.week ? " · Week " + r.week : "") + "\n\n" +
    list("Done this week", r.done) + list("In progress", r.in_progress) +
    list("Waiting on you", r.blocked) + list("Coming next week", r.next) +
    (DASHBOARD_URL ? "Live dashboard: " + DASHBOARD_URL + "\n" : "") +
    "Live task board: " + DESK_URL + "\n\nBest regards,\nMarjan";
}
