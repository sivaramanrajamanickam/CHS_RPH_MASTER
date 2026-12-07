/**
 * ERPH MAESTRO V2 - menu and Re-inspect button.
 * Install: in the sheet, Extensions > Apps Script, paste this file, save, reload the sheet.
 * A menu "ERPH" appears. To get a clickable button on a tab: Insert > Drawing, draw a box with the text
 * "RE-INSPECT", save, then the three dots on it > Assign script > requestReinspect
 *
 * Optional instant start (otherwise the check runs every 3 hours on its own):
 *   Project Settings > Script properties: GITHUB_REPO = sivaramanrajamanickam/CHS_RPH_MASTER
 *                                          GITHUB_TOKEN = a fine-grained token with Actions: read and write on that repo
 */
var TZ = 'Asia/Kuala_Lumpur';

function onOpen() {
  SpreadsheetApp.getUi().createMenu('ERPH')
    .addItem('Re-inspect AppSheet', 'requestReinspect')
    .addItem('Show inspection status', 'showInspectStatus')
    .addToUi();
}

function statusSheet_() {
  return SpreadsheetApp.getActive().getSheetByName('Inspect_Status');
}

function findRow_(sheet, label) {
  var values = sheet.getRange(1, 1, sheet.getLastRow(), 1).getValues();
  for (var i = 0; i < values.length; i++) {
    if (String(values[i][0]).trim() === label) return i + 1;
  }
  return -1;
}

function getValue_(sheet, label) {
  var row = findRow_(sheet, label);
  return row < 0 ? '' : String(sheet.getRange(row, 2).getValue());
}

function requestReinspect() {
  var ui = SpreadsheetApp.getUi();
  var sheet = statusSheet_();
  var answer = ui.alert('Re-inspect AppSheet',
    'Use this after the admin changes a dropdown in AppSheet.\n\n' +
    'It reads every dropdown again (read only, nothing is saved in AppSheet) and shows what changed on the Change_Log tab.\n\n' +
    'You may be asked to sign in to AppSheet again. Continue?', ui.ButtonSet.OK_CANCEL);
  if (answer !== ui.Button.OK) return;

  var now = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss');
  var row = findRow_(sheet, 'Re-inspect requested');
  if (row < 0) { ui.alert('The row "Re-inspect requested" is missing on Inspect_Status.'); return; }
  sheet.getRange(row, 2).setNumberFormat('@').setValue(now);

  var props = PropertiesService.getScriptProperties();
  var repo = props.getProperty('GITHUB_REPO'), token = props.getProperty('GITHUB_TOKEN');
  var started = false;
  if (repo && token) {
    try {
      var response = UrlFetchApp.fetch('https://api.github.com/repos/' + repo + '/actions/workflows/inspect.yml/dispatches', {
        method: 'post', muteHttpExceptions: true,
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' },
        contentType: 'application/json', payload: JSON.stringify({ ref: 'main' })
      });
      started = response.getResponseCode() === 204;
    } catch (e) { started = false; }
  }
  var result = getValue_(sheet, 'Result');
  var text = started
    ? 'Started now on GitHub. Check Inspect_Status in a few minutes.'
    : 'Requested. GitHub picks the request up within 3 hours.\n\nTo run it right now on your computer, open a terminal in the project folder and run:\n    python inspect_appsheet.py --login\nChrome opens, you sign in to AppSheet, and it does the rest.';
  if (result === 'LOGIN REQUIRED') {
    text += '\n\nThe last inspection says LOGIN REQUIRED: the saved AppSheet sign-in has expired. Run "python save_login.py" on your computer, paste auth.b64 into the GitHub secret AUTH_STATE_B64, or just use the command above.';
  }
  ui.alert('Re-inspect', text, ui.ButtonSet.OK);
}

function showInspectStatus() {
  var sheet = statusSheet_();
  var labels = ['Result', 'Last inspection started', 'Last inspection finished', 'Options found', 'Changes since previous inspection', 'Re-inspect requested'];
  var lines = labels.map(function (l) { return l + ': ' + getValue_(sheet, l); });
  SpreadsheetApp.getUi().alert('Inspection status', lines.join('\n') + '\n\nDetails of every change are on the Change_Log tab.', SpreadsheetApp.getUi().ButtonSet.OK);
}
