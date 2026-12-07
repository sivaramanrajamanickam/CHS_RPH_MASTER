/**
 * Inspect.gs - AppSheet dropdown re-inspection and "Fill eRPH now" for the web app.
 *
 * Tabs it uses (already in ERPH MAESTRO V2): Inspect_Status, Change_Log, AppSheet_Options, Settings.
 * The inspection itself (a read-only crawl of AppSheet) runs on GitHub, in the repo CHS_RPH_MASTER.
 * This file only asks for it and shows the result.
 *
 * Optional instant start. Project Settings > Script properties:
 *   GITHUB_REPO   sivaramanrajamanickam/CHS_RPH_MASTER
 *   GITHUB_TOKEN  fine-grained token, repository CHS_RPH_MASTER only, permission Actions: read and write
 * Without them the request is picked up by the scheduled check (every 3 hours), and the bot is started
 * from the Actions tab on GitHub.
 */

const INSPECT_LABELS = ['Result', 'Last inspection started', 'Last inspection finished', 'Options found',
  'Changes since previous inspection', 'Re-inspect requested'];

function insStatusRow_(sh, label) {
  const v = sh.getRange(1, 1, Math.max(sh.getLastRow(), 1), 1).getValues();
  for (let i = 0; i < v.length; i++) if (str_(v[i][0]) === label) return i + 1;
  return -1;
}

function insGetStatus_() {
  const sh = ss_().getSheetByName('Inspect_Status');
  if (!sh) throw new Error('The Inspect_Status tab is missing. Use the ERPH MAESTRO V2 sheet.');
  const out = {};
  INSPECT_LABELS.forEach(function (l) { const r = insStatusRow_(sh, l); out[l] = r < 0 ? '' : String(sh.getRange(r, 2).getDisplayValue()); });
  return out;
}

function insDispatch_(workflow, inputs) {
  const p = PropertiesService.getScriptProperties();
  const repo = p.getProperty('GITHUB_REPO'), token = p.getProperty('GITHUB_TOKEN');
  if (!repo || !token) return false;
  const res = UrlFetchApp.fetch('https://api.github.com/repos/' + repo + '/actions/workflows/' + workflow + '/dispatches', {
    method: 'post', muteHttpExceptions: true, contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' },
    payload: JSON.stringify({ ref: 'main', inputs: inputs || {} })
  });
  return res.getResponseCode() === 204;
}

/** Page data for the AppSheet screen. */
function getAppSheetState() {
  me_();
  const status = insGetStatus_();
  let changes = [];
  const cl = ss_().getSheetByName('Change_Log');
  if (cl && cl.getLastRow() > 1) {
    const n = Math.min(cl.getLastRow() - 1, 60);
    changes = cl.getRange(cl.getLastRow() - n + 1, 1, n, 7).getDisplayValues().reverse();
  }
  let counts = {};
  const op = ss_().getSheetByName('AppSheet_Options');
  if (op && op.getLastRow() > 1) {
    op.getRange(2, 1, op.getLastRow() - 1, 1).getValues().forEach(function (r) { const k = str_(r[0]); if (k) counts[k] = (counts[k] || 0) + 1; });
  }
  const p = PropertiesService.getScriptProperties();
  return { status: status, changes: changes, counts: counts, instant: !!(p.getProperty('GITHUB_REPO') && p.getProperty('GITHUB_TOKEN')) };
}

/** The Re-inspect button: writes the request time and, when a token is saved, starts GitHub at once. */
function requestReinspect() {
  me_();
  return withLock_(function () {
    const sh = ss_().getSheetByName('Inspect_Status');
    if (!sh) throw new Error('The Inspect_Status tab is missing.');
    const row = insStatusRow_(sh, 'Re-inspect requested');
    if (row < 0) throw new Error('The row "Re-inspect requested" is missing on Inspect_Status.');
    const stamp = Utilities.formatDate(new Date(), 'Asia/Kuala_Lumpur', 'yyyy-MM-dd HH:mm:ss');
    sh.getRange(row, 2).setNumberFormat('@').setValue(stamp);
    const started = insDispatch_('inspect.yml', { force: 'true', dry_run: 'false' });
    return { requestedAt: stamp, started: started, result: insGetStatus_()['Result'] };
  });
}

/** "Fill AppSheet now": starts the Fill eRPH workflow (needs the GitHub token property). */
function runFillBot() {
  me_();
  const ok = insDispatch_('erph.yml', {});
  if (!ok) throw new Error('Not connected to GitHub. Add GITHUB_REPO and GITHUB_TOKEN under Project Settings > Script properties, or press Run workflow on the Actions tab of the GitHub repo.');
  return true;
}

function menuReinspect() {
  const ui = SpreadsheetApp.getUi();
  if (ui.alert('Re-inspect AppSheet', 'Read every AppSheet dropdown again (read only, nothing is saved in AppSheet)?', ui.ButtonSet.OK_CANCEL) !== ui.Button.OK) return;
  const r = requestReinspect();
  const st = r.result === 'LOGIN REQUIRED'
    ? '\n\nThe last inspection says LOGIN REQUIRED: run "python save_login.py" on your computer and update the GitHub secret AUTH_STATE_B64.' : '';
  ui.alert(r.started ? 'Started on GitHub. Check Inspect_Status in a few minutes.' + st
    : 'Requested. GitHub picks it up within 3 hours, or run "python inspect_appsheet.py --login" on your computer to do it now.' + st);
}
