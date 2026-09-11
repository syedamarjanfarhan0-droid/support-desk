/**
 * Google Sheets → Support Desk
 *
 * Sends each new row of your sheet in as a ticket.
 *
 * Setup
 *  1. Your sheet needs three columns with these headers in row 1:
 *     Email | Subject | Message
 *     A fourth column called Ref is filled in automatically once a row is sent.
 *  2. In the sheet, open Extensions → Apps Script and paste this whole file in.
 *  3. Change the two settings below.
 *  4. Save, then run sendNewRows once and approve the permissions prompt.
 *  5. Optional: click the clock icon (Triggers) → Add Trigger → sendNewRows,
 *     time-driven, every 5 minutes. Now it runs on its own.
 */

const DESK_URL   = "https://support-desk-4o8i.onrender.com/api/intake";
const INTAKE_KEY = "PASTE_YOUR_INTAKE_KEY_HERE";

function sendNewRows() {
  const sheet = SpreadsheetApp.getActiveSheet();
  const values = sheet.getDataRange().getValues();
  const headers = values[0].map(h => String(h).trim().toLowerCase());

  const col = name => headers.indexOf(name);
  const iEmail = col("email"), iSubject = col("subject"), iMessage = col("message");
  let iRef = col("ref");

  if (iEmail < 0 || iMessage < 0) {
    throw new Error('The sheet needs columns called "Email" and "Message" in row 1.');
  }

  // Add a Ref column if there isn't one.
  if (iRef < 0) {
    iRef = headers.length;
    sheet.getRange(1, iRef + 1).setValue("Ref");
  }

  for (let r = 1; r < values.length; r++) {
    const row = values[r];
    const email = String(row[iEmail] || "").trim();
    const message = String(row[iMessage] || "").trim();
    const alreadySent = String(row[iRef] || "").trim();

    if (!email || !message || alreadySent) continue;

    const payload = {
      email: email,
      subject: iSubject >= 0 ? String(row[iSubject] || "").trim() : "",
      body: message
    };

    const response = UrlFetchApp.fetch(DESK_URL, {
      method: "post",
      contentType: "application/json",
      headers: { "x-intake-key": INTAKE_KEY },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });

    const code = response.getResponseCode();
    const text = response.getContentText();

    if (code === 201) {
      sheet.getRange(r + 1, iRef + 1).setValue(JSON.parse(text).ref);
    } else {
      sheet.getRange(r + 1, iRef + 1).setValue("Failed: " + code);
      Logger.log("Row %s failed: %s %s", r + 1, code, text);
    }
  }
}
