/**
 * Google Sheets → Support Desk
 *
 * Every new row in your sheet becomes a ticket, on its own, every 5 minutes.
 *
 * Your sheet needs these headers in row 1. Order does not matter, spelling does:
 *
 *   Date | Email | Subject | Message | Ref | Status
 *
 *   Date     the date the customer contacted you. Optional — today is used if empty.
 *   Email    the customer's email address. Required.
 *   Subject  a short title. Optional.
 *   Message  what they said. Required.
 *   Ref      filled in for you once the row is sent. Leave it empty.
 *   Status   filled in for you and kept up to date. Leave it empty.
 *
 * Setup
 *   1. In your sheet, open Extensions → Apps Script.
 *   2. Delete whatever is there and paste this whole file in.
 *   3. Fill in the two settings below.
 *   4. Save. Then pick "install" from the function menu at the top and press Run.
 *      Approve the permissions prompt. That is the last manual step.
 */

const DESK_URL   = "https://support-desk-4o8i.onrender.com";
const INTAKE_KEY = "PASTE_YOUR_INTAKE_KEY_HERE";

/** Run this once. It sends anything already in the sheet and sets up the schedule. */
function install() {
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger("sync").timeBased().everyMinutes(5).create();
  sync();
  SpreadsheetApp.getActiveSpreadsheet().toast("Connected. New rows will send every 5 minutes.");
}

/** Sends new rows, then refreshes the status of rows already sent. */
function sync() {
  sendNewRows();
  refreshStatuses();
}

function sheetInfo() {
  const sheet = SpreadsheetApp.getActiveSheet();
  const values = sheet.getDataRange().getValues();
  const headers = values[0].map(h => String(h).trim().toLowerCase());

  const need = name => {
    const i = headers.indexOf(name);
    if (i < 0) throw new Error('The sheet needs a column called "' + name + '" in row 1.');
    return i;
  };
  const want = name => {
    let i = headers.indexOf(name);
    if (i < 0) {
      i = headers.length;
      headers.push(name);
      sheet.getRange(1, i + 1).setValue(name.charAt(0).toUpperCase() + name.slice(1));
    }
    return i;
  };

  return {
    sheet: sheet,
    values: values,
    iEmail: need("email"),
    iMessage: need("message"),
    iSubject: headers.indexOf("subject"),
    iDate: headers.indexOf("date"),
    iRef: want("ref"),
    iStatus: want("status")
  };
}

function sendNewRows() {
  const s = sheetInfo();

  for (let r = 1; r < s.values.length; r++) {
    const row = s.values[r];
    const email = String(row[s.iEmail] || "").trim();
    const message = String(row[s.iMessage] || "").trim();
    const sentAlready = String(row[s.iRef] || "").trim();

    if (!email || !message || sentAlready) continue;

    const payload = {
      email: email,
      subject: s.iSubject >= 0 ? String(row[s.iSubject] || "").trim() : "",
      body: message
    };

    // Send the date from the sheet so the ticket carries the real contact date.
    if (s.iDate >= 0 && row[s.iDate]) {
      const d = row[s.iDate];
      payload.created_at = (d instanceof Date) ? d.toISOString() : String(d);
    }

    const res = UrlFetchApp.fetch(DESK_URL + "/api/intake", {
      method: "post",
      contentType: "application/json",
      headers: { "x-intake-key": INTAKE_KEY },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });

    if (res.getResponseCode() === 201) {
      s.sheet.getRange(r + 1, s.iRef + 1).setValue(JSON.parse(res.getContentText()).ref);
      s.sheet.getRange(r + 1, s.iStatus + 1).setValue("New");
    } else {
      s.sheet.getRange(r + 1, s.iRef + 1).setValue("Failed " + res.getResponseCode());
      Logger.log("Row %s failed: %s %s", r + 1, res.getResponseCode(), res.getContentText());
    }
  }
}

/** Reads current statuses back from the desk so the sheet stays in step. */
function refreshStatuses() {
  const s = sheetInfo();

  const res = UrlFetchApp.fetch(DESK_URL + "/api/intake/statuses", {
    method: "get",
    headers: { "x-intake-key": INTAKE_KEY },
    muteHttpExceptions: true
  });
  if (res.getResponseCode() !== 200) return;

  const labels = { "new": "New", "progress": "In progress", "waiting": "Waiting on you", "resolved": "Resolved" };
  const byRef = {};
  JSON.parse(res.getContentText()).forEach(t => { byRef[t.ref] = labels[t.status] || t.status; });

  for (let r = 1; r < s.values.length; r++) {
    const ref = String(s.values[r][s.iRef] || "").trim();
    if (!ref || !byRef[ref]) continue;
    if (String(s.values[r][s.iStatus] || "").trim() !== byRef[ref]) {
      s.sheet.getRange(r + 1, s.iStatus + 1).setValue(byRef[ref]);
    }
  }
}
