/**
 * RTA-Tickets sheet → RTA Tickets board
 *
 * Reads your existing columns. Nothing in the sheet needs renaming.
 *
 *   Ticket # | Phase | Priority | Status | Blocked by | Title | Targets | Problem |
 *   Solution | Done when | Not in scope | Undo | Risk
 *
 * Sending a row twice updates that ticket rather than duplicating it, so you can
 * edit the sheet and run it again safely.
 *
 * Setup
 *   1. Paste this whole file into the Apps Script editor, replacing what is there.
 *   2. Put your intake key on the INTAKE_KEY line below.
 *   3. Save. Choose "install" in the function dropdown at the top and press Run.
 *      Approve the permission prompt. That is the only manual step.
 *
 * After that it syncs every 10 minutes: new and changed rows go up, and the
 * Status column is written back from the board so the sheet stays in step.
 */

const DESK_URL   = "https://support-desk-4o8i.onrender.com";
const INTAKE_KEY = "PASTE_YOUR_INTAKE_KEY_HERE";
const SHEET_ID   = "16Uhp-YUBA8iU98VlDLlAMIskSe0MfxtvXokCWqfkvnU";  // your "copy RTA-Tickets" sheet
const SHEET_NAME = "";   // leave empty to use the first tab, or put the tab name here

function install() {
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger("sync").timeBased().everyMinutes(10).create();
  sync();
}

function sync() {
  const sent = pushRows();
  pullStatuses();
  Logger.log(sent + " tickets sent to the board.");
}

function sheetInfo() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const sheet = SHEET_NAME ? ss.getSheetByName(SHEET_NAME) : ss.getSheets()[0];
  if (!sheet) throw new Error('No tab called "' + SHEET_NAME + '" in this spreadsheet.');

  const values = sheet.getDataRange().getValues();
  const headers = values[0].map(h => String(h).trim().toLowerCase());
  const at = name => headers.indexOf(name);

  return {
    sheet: sheet,
    values: values,
    iNumber:  at("ticket #"),
    iPhase:   at("phase"),
    iPriority:at("priority"),
    iStatus:  at("status"),
    iBlocked: at("blocked by"),
    iTitle:   at("title"),
    iTargets: at("targets"),
    iProblem: at("problem"),
    iSolution:at("solution"),
    iDoneWhen:at("done when"),
    iScope:   at("not in scope"),
    iUndo:    at("undo"),
    iRisk:    at("risk")
  };
}

function cell(row, i) {
  return i >= 0 ? String(row[i] == null ? "" : row[i]).trim() : "";
}

function pushRows() {
  const s = sheetInfo();
  let sent = 0;

  for (let r = 1; r < s.values.length; r++) {
    const row = s.values[r];
    const title = cell(row, s.iTitle);
    const problem = cell(row, s.iProblem);
    if (!title && !problem) continue;      // skip blank rows

    const payload = {
      number:     cell(row, s.iNumber),
      phase:      cell(row, s.iPhase),
      priority:   cell(row, s.iPriority),
      status:     cell(row, s.iStatus),
      blocked_by: cell(row, s.iBlocked),
      title:      title,
      targets:    cell(row, s.iTargets),
      problem:    problem,
      solution:     cell(row, s.iSolution),
      done_when:    cell(row, s.iDoneWhen),
      not_in_scope: cell(row, s.iScope),
      undo:         cell(row, s.iUndo),
      risk:         cell(row, s.iRisk),
      source_row:   r + 1
    };

    const res = UrlFetchApp.fetch(DESK_URL + "/api/intake", {
      method: "post",
      contentType: "application/json",
      headers: { "x-intake-key": INTAKE_KEY },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });

    if (res.getResponseCode() === 201) sent++;
    else Logger.log("Row %s failed: %s %s", r + 1, res.getResponseCode(), res.getContentText());
  }
  return sent;
}

function pullStatuses() {
  const s = sheetInfo();
  if (s.iStatus < 0 || s.iNumber < 0) return;

  const res = UrlFetchApp.fetch(DESK_URL + "/api/intake/statuses", {
    method: "get",
    headers: { "x-intake-key": INTAKE_KEY },
    muteHttpExceptions: true
  });
  if (res.getResponseCode() !== 200) return;

  const byNumber = {};
  JSON.parse(res.getContentText()).forEach(t => { byNumber[String(t.number)] = t.status; });

  for (let r = 1; r < s.values.length; r++) {
    const num = cell(s.values[r], s.iNumber);
    const current = cell(s.values[r], s.iStatus);
    if (!num || !byNumber[num]) continue;
    if (current !== byNumber[num]) {
      s.sheet.getRange(r + 1, s.iStatus + 1).setValue(byNumber[num]);
    }
  }
}
