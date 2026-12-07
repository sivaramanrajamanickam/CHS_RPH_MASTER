/**
 * Materials.gs — teaching-material generator engine (Gemini text + Gemini image + Docs/Slides + Drive).
 * Part of the single e-RPH web app. Uses readLessons_, metaMap_, canSee_, me_, requireAdmin_ from Code.gs.
 *
 * Settings live in Script Properties:
 *   GEMINI_API_KEY (optional: falls back to AI_API_KEY from Code.gs), MODEL, IMAGE_MODEL,
 *   FORM_LEVEL, OUTPUT_FOLDER_ID, SUBFOLDERS
 */

const DEFAULTS = {
  MODEL: 'gemini-3.5-flash-lite',        // text model: set the exact ID in Settings
  IMAGE_MODEL: 'gemini-3.1-flash-image', // image model (same API key). Leave empty in Settings to disable images.
  FORM_LEVEL: 'Form 3',
  FOLDER_NAME: 'e-RPH Materials',
  SHEET_NAME: 'Lessons',
  TEMPERATURE: 0.6,
  MAX_RETRIES: 3,
  HEAD_FONT: 'Trebuchet MS',
  BODY_FONT: 'Arial',
  READ_FONT: 'Georgia'
};

const IMAGE_STYLE = 'Friendly flat-vector classroom illustration, bright clean colours, simple shapes, ' +
  'white or very light background, suitable for secondary school pupils. Do not include any text, letters, ' +
  'numbers or labels in the picture. Subject: ';

// [accent, tint] per material type
const THEMES = {
  worksheet: ['#2F5BEA', '#EAF0FF'], quiz: ['#7A3FD1', '#F1E9FC'], flashcards: ['#E8710A', '#FFF1E0'],
  graphic_organizer: ['#0E9F6E', '#E3F6EE'], lesson_notes: ['#0B7285', '#E3F4F7'],
  slides: ['#2F5BEA', '#EAF0FF'], exit_ticket: ['#D6336C', '#FDE8F0'], discussion_cards: ['#E67700', '#FFF4DB'],
  homework: ['#3B5BDB', '#E7ECFF'], rubric: ['#495057', '#ECEEF0'], custom: ['#2F5BEA', '#EAF0FF']
};

/** To add a format, add one entry here. format: 'doc' or 'slides'. */
const MATERIAL_TYPES = [
  { key: 'worksheet', label: 'Worksheet', format: 'doc', answerKey: true,
    description: 'Reading text (if needed) plus graded questions, easy to hard.',
    brief: 'A printable worksheet. If the lesson uses a text pupils would be handed, write it in full (about 250-350 words) as a paragraph block first. Then 2-4 sections of "questions" blocks going from easier to harder (vocabulary/recall, understanding, higher-order or short writing).' },
  { key: 'quiz', label: 'Quiz', format: 'doc', answerKey: true,
    description: 'Multiple choice plus short answer. Checks the success criteria.',
    brief: 'A short quiz. One "questions" block of multiple-choice items (4 options each), then one block of 2-3 short-answer items. No reading text unless essential.' },
  { key: 'flashcards', label: 'Flashcards', format: 'doc', answerKey: false,
    description: 'Cut-out table of key terms, meanings and example or clue.',
    brief: 'A flashcard sheet. One "table" block with columns [Term, Meaning, Example or clue] of 10-14 key terms from the lesson. Follow with a short "paragraph" block telling pupils how to cut and use the cards in pairs.' },
  { key: 'graphic_organizer', label: 'Graphic organiser', format: 'doc', answerKey: true,
    description: 'Pupils complete a table or notes frame while reading or listening.',
    brief: 'A graphic organiser. One or two "table" blocks with partly filled cells; use "________" for cells pupils must complete. Add a short "questions" block (3-4 items) that uses the completed table. Put the completed table contents in teacherNotes.' },
  { key: 'lesson_notes', label: 'Student notes', format: 'doc', answerKey: false,
    description: 'Handout pupils can keep: key points, definitions, worked example.',
    brief: 'A one-to-two page handout summarising the lesson: headings, short paragraphs, "bullets", one worked example, and a "Check yourself" block of 3 quick questions.' },
  { key: 'slides', label: 'Slides', format: 'slides', answerKey: false,
    description: 'Google Slides deck that follows pre-lesson, development and post-lesson.',
    brief: 'A slide deck of 8-12 slides that follows the planned activities in order: starter/pre-lesson, 3-5 development slides, check for understanding, summary/post-lesson. Each slide has a short title, 3-5 concise bullet points, and speaker notes for the teacher.' },
  { key: 'exit_ticket', label: 'Exit ticket', format: 'doc', answerKey: true,
    description: '3-4 quick questions pupils answer before leaving.',
    brief: 'An exit ticket on a half page: 3-4 very short "questions" items plus one self-assessment line (a "lines" block asking "One thing I learned / One thing I am unsure about").' },
  { key: 'discussion_cards', label: 'Discussion cards', format: 'doc', answerKey: false,
    description: 'Speaking or role-play cards for pairs and groups.',
    brief: 'A set of 6-8 discussion or role-play cards as a "table" with columns [Card, Situation or prompt, Useful language]. Add a short "paragraph" block with instructions for pair/group work and a simple speaking checklist as "bullets".' },
  { key: 'homework', label: 'Homework', format: 'doc', answerKey: true,
    description: '15-20 minute take-home task that extends the lesson.',
    brief: 'A take-home task that takes 15-20 minutes: a short "paragraph" explaining the task, 4-6 "questions" items of mixed type, and one open "lines" writing task.' },
  { key: 'rubric', label: 'Rubric', format: 'doc', answerKey: false,
    description: 'Marking rubric in a simplified Band 1-6 style, plus self-check.',
    brief: 'A marking rubric. One "table" block with columns [Criterion, Band 1-2 (Beginning), Band 3-4 (Developing), Band 5-6 (Secure)] with 3-4 criteria taken from the success criteria. Add a "bullets" block as a pupil self-check list.' },
  { key: 'custom', label: 'Something else', format: 'doc', answerKey: false,
    description: 'Describe what you need; it is laid out as a printable handout.',
    brief: '' }
];

const MATERIAL_OPTIONS = {
  difficulty: [
    { key: 'support', label: 'Support (easier, scaffolded)' },
    { key: 'mixed', label: 'Mixed' },
    { key: 'challenge', label: 'Challenge (higher-order)' }
  ],
  count: [
    { key: 'short', label: 'Short (about 5 items)' },
    { key: 'medium', label: 'Medium (about 10 items)' },
    { key: 'long', label: 'Long (about 15 items)' }
  ],
  style: [
    { key: 'colour', label: 'Colourful design' },
    { key: 'plain', label: 'Plain (saves printer ink)' }
  ],
  images: [
    { key: '0', label: 'No pictures' },
    { key: '1', label: '1 picture' },
    { key: '2', label: '2 pictures' },
    { key: '3', label: '3 pictures' }
  ],
  imageSource: [
    { key: 'photo', label: 'Free photos (searched online, credit printed)' },
    { key: 'auto', label: 'AI picture, free photo if AI fails' },
    { key: 'ai', label: 'AI pictures only' }
  ]
};

// ======================================================================
// Settings
// ======================================================================

var CUR_FORM_ = '';   // set per request from the LessonID, so Form 1 and Form 4 lessons get the right level

function getProp_(key, fallback) {
  const v = PropertiesService.getScriptProperties().getProperty(key);
  return (v === null || v === '') ? fallback : v;
}

/** One key for the whole app: Materials key if set, otherwise the key saved in Settings > AI provider. */
function geminiKey_() {
  return getProp_('GEMINI_API_KEY', '') || PropertiesService.getScriptProperties().getProperty('AI_API_KEY') || '';
}

function cfg_() {
  return {
    model: getProp_('MODEL', DEFAULTS.MODEL),
    imageModel: getProp_('IMAGE_MODEL', DEFAULTS.IMAGE_MODEL),
    formLevel: CUR_FORM_ || getProp_('FORM_LEVEL', DEFAULTS.FORM_LEVEL),
    subfolders: getProp_('SUBFOLDERS', 'true') === 'true'
  };
}

function extractId_(text) {
  const m = String(text || '').match(/[-\w]{25,}/);
  if (!m) throw new Error('That does not look like a Google Drive link or ID.');
  return m[0];
}

function getSettings_() {
  const c = cfg_();
  const out = {
    model: c.model, imageModel: c.imageModel, formLevel: c.formLevel, subfolders: c.subfolders,
    keySet: !!geminiKey_(),
    folderId: getProp_('OUTPUT_FOLDER_ID', ''), folderName: '', folderUrl: ''
  };
  if (out.folderId) {
    try {
      const f = DriveApp.getFolderById(out.folderId);
      out.folderName = f.getName();
      out.folderUrl = f.getUrl();
    } catch (e) { out.folderName = '(folder not accessible)'; }
  }
  return out;
}

function saveSettings(s) {
  requireAdmin_();
  s = s || {};
  const upd = {};
  if (s.apiKey && String(s.apiKey).trim()) upd.GEMINI_API_KEY = String(s.apiKey).trim();
  if (s.model && String(s.model).trim()) upd.MODEL = String(s.model).trim();
  if (s.imageModel !== undefined) upd.IMAGE_MODEL = String(s.imageModel).trim() || 'off';
  if (s.formLevel) upd.FORM_LEVEL = String(s.formLevel);
  if (s.subfolders !== undefined) upd.SUBFOLDERS = s.subfolders ? 'true' : 'false';
  if (s.folder && String(s.folder).trim()) {
    const folder = DriveApp.getFolderById(extractId_(s.folder));
    upd.OUTPUT_FOLDER_ID = folder.getId();
  }
  PropertiesService.getScriptProperties().setProperties(upd);
  return getSettings_();
}

// ======================================================================
// Drive
// ======================================================================

function createDefaultFolder_() {
  const it = DriveApp.getFoldersByName(DEFAULTS.FOLDER_NAME);
  const folder = it.hasNext() ? it.next() : DriveApp.createFolder(DEFAULTS.FOLDER_NAME);
  PropertiesService.getScriptProperties().setProperty('OUTPUT_FOLDER_ID', folder.getId());
  return folder;
}

function useDefaultFolder() {
  requireAdmin_();
  createDefaultFolder_();
  return getSettings_();
}

function getRootFolder_() {
  const id = getProp_('OUTPUT_FOLDER_ID', '');
  if (id) {
    try { return DriveApp.getFolderById(id); } catch (e) { /* fall through and recreate */ }
  }
  return createDefaultFolder_();
}

function getTargetFolder_(subject) {
  const root = getRootFolder_();
  if (!cfg_().subfolders) return root;
  const name = String(subject || 'General').trim() || 'General';
  const it = root.getFoldersByName(name);
  return it.hasNext() ? it.next() : root.createFolder(name);
}

function moveToFolder_(fileId, folder) {
  DriveApp.getFileById(fileId).moveTo(folder);
}

// ======================================================================
// Lessons (read through Code.gs so there is one source of truth)
// ======================================================================

function matReadLessons_() {
  return readLessons_().map(function (r) {   // readLessons_ lives in Code.gs
    return {
      id: String(r.LessonID).trim(), week: r.Week, subject: String(r.Subject), topic: String(r.Topic),
      sk: String(r.SK), sp: String(r.SP), sk2: String(r.SK2), sp2: String(r.SP2),
      objective: String(r.Objective), success: String(r.SuccessCriteria), activities: String(r.Activities),
      language: String(r.Language).trim().toUpperCase()
    };
  });
}

function getLessonById_(lessonId) {
  const all = matReadLessons_();
  for (let i = 0; i < all.length; i++) if (all[i].id === String(lessonId).trim()) return all[i];
  return null;
}

// ======================================================================
// API for the UI
// ======================================================================

function getMaterialsState() {
  const u = me_(), meta = metaMap_();
  const state = {
    types: MATERIAL_TYPES.map(function (t) {
      return { key: t.key, label: t.label, description: t.description, format: t.format, answerKey: t.answerKey };
    }),
    options: MATERIAL_OPTIONS, settings: getSettings_(), isAdmin: u.role === 'admin',
    history: getHistory_(), lessons: [], lessonsError: ''
  };
  try {
    state.lessons = matReadLessons_()
      .filter(function (l) { return u.role === 'admin' || canSee_(meta[l.id], u); })
      .map(function (l) {
        return { id: l.id, week: l.week, subject: l.subject, topic: l.topic, objective: l.objective, language: l.language };
      });
  } catch (e) { state.lessonsError = String(e.message || e); }
  return state;
}

function getMaterialsHistory() { me_(); return getHistory_(); }

function generateMaterial(lessonId, typeKey, opts) {
  const u = me_();
  opts = opts || {};
  const type = MATERIAL_TYPES.filter(function (t) { return t.key === typeKey; })[0];
  if (!type) throw new Error('Unknown material type: ' + typeKey);
  if (type.key === 'custom' && !String(opts.customRequest || '').trim()) {
    throw new Error('Describe the material you want in the box provided.');
  }
  if (!geminiKey_()) throw new Error('No AI key yet. An administrator must add it in Settings.');
  const lesson = getLessonById_(lessonId);
  if (!lesson) throw new Error('LessonID not found: ' + lessonId);
  if (u.role !== 'admin' && !canSee_(metaMap_()[lesson.id], u)) throw new Error('Not permitted');
  CUR_FORM_ = 'Form ' + lesson.id.charAt(1);

  const warnings = [];
  const nImages = Math.max(0, Math.min(3, parseInt(opts.images, 10) || 0));
  const imageSource = (['auto', 'photo', 'ai'].indexOf(opts.imageSource) >= 0) ? opts.imageSource : 'photo';
  const o = { difficulty: opts.difficulty, count: opts.count, customRequest: opts.customRequest,
              style: opts.style === 'plain' ? 'plain' : 'colour', images: nImages, imageSource: imageSource };

  const folder = getTargetFolder_(lesson.subject);
  const prompt = buildMaterialPrompt_(lesson, type, o);
  let file;
  if (type.format === 'slides') {
    const data = callGemini_(prompt, SLIDES_SCHEMA);
    const blobs = fetchSlideImages_(data, nImages, warnings, lesson, imageSource);
    file = buildSlides_(lesson, type, data, folder, o, blobs);
  } else {
    const data = callGemini_(prompt, DOC_SCHEMA);
    const blobs = fetchDocImages_(data, nImages, warnings, lesson, imageSource);
    const wantKey = (opts.answerKey === undefined) ? type.answerKey : !!opts.answerKey;
    file = buildDoc_(lesson, type, data, wantKey, folder, o, blobs);
  }
  const result = {
    name: file.getName(), url: file.getUrl(), folderUrl: folder.getUrl(), warnings: warnings,
    type: type.label, lessonId: lesson.id, topic: lesson.topic, ts: new Date().toISOString()
  };
  addHistory_(result);
  return result;
}

function getHistory_() {
  try { return JSON.parse(PropertiesService.getUserProperties().getProperty('HISTORY') || '[]'); }
  catch (e) { return []; }
}

function addHistory_(entry) {
  const h = getHistory_();
  h.unshift({ name: entry.name, url: entry.url, type: entry.type, lessonId: entry.lessonId,
              topic: entry.topic, ts: entry.ts });
  PropertiesService.getUserProperties().setProperty('HISTORY', JSON.stringify(h.slice(0, 20)));
}

/** Run from the editor to test the photo search; read the result in View > Logs. */
function testPhoto() {
  ['limestone cave stalactites', 'rainforest river', 'Gunung Mulu National Park cave'].forEach(function (q) {
    const r = searchPhoto_(q);
    Logger.log(q + ' -> ' + (r ? ('OK: ' + r.credit + (r.title ? ' | ' + r.title : '')) : ('SKIPPED: ' + PHOTO_ERR_)));
  });
}

/** Run from the editor to test the image model on its own. */
function testImage() {
  const out = generateImages_(['A friendly cartoon of a limestone cave with stalactites']);
  Logger.log(out[0] ? ('OK: got an image, ' + out[0].getBytes().length + ' bytes') : ('FAILED: ' + IMG_ERR_));
}

/** Quick test from the editor. */
function testMaterial() {
  CUR_FORM_ = 'Form 1';
  Logger.log(JSON.stringify(generateMaterial('L1112', 'worksheet',
    { difficulty: 'mixed', count: 'short', style: 'colour', images: '1' })));
}

// ======================================================================
// Prompt
// ======================================================================

function buildMaterialPrompt_(l, type, opts) {
  const c = cfg_();
  const lang = (l.language === 'BM') ? 'Bahasa Melayu' : 'English';
  const diff = { support: 'Easier than usual with extra scaffolding (sentence starters, hints, simpler vocabulary).',
                 challenge: 'More demanding: include higher-order thinking (analyse, evaluate, create).',
                 mixed: 'A balanced mix, easy to hard.' }[opts.difficulty || 'mixed'] || '';
  const count = { short: 'about 5 items in total', medium: 'about 10 items in total',
                  long: 'about 15 items in total' }[opts.count || 'medium'] || '';
  const brief = (type.key === 'custom') ? String(opts.customRequest) : type.brief;
  const n = opts.images || 0;
  const sq = 'Also give "searchQuery": 2-4 plain keywords naming a REAL, concrete thing a photograph could show (for example "Gunung Mulu National Park cave"), used to find a free photo.';
  const imgRule = (type.format === 'slides')
    ? (n > 0 ? '- Give an "imagePrompt" (one sentence describing a simple, friendly, classroom-appropriate illustration, no text in the picture) for exactly ' + n + ' slide(s) that a picture helps most; use an empty string for all other slides. ' + sq + ' (empty string when imagePrompt is empty).'
             : '- Set "imagePrompt" and "searchQuery" to empty strings for every slide.')
    : (n > 0 ? '- Include exactly ' + n + ' block(s) of kind "image". Put in "text" one sentence describing a simple, friendly, classroom-appropriate illustration (no text or labels in the picture). ' + sq + ' Place each where it helps most (e.g. before the reading text or next to the vocabulary).'
             : '- Do not include any "image" blocks.');

  return [
    'You are an experienced Malaysian secondary school teacher preparing teaching material.',
    'Level: ' + c.formLevel + ' (KSSM). Subject: ' + l.subject + '. Write everything in ' + lang + '.',
    '',
    'LESSON PLAN',
    'Topic: ' + l.topic,
    'Content standard: ' + l.sk,
    'Learning standard: ' + l.sp,
    l.sk2 ? 'Second content standard: ' + l.sk2 : '',
    l.sp2 ? 'Second learning standard: ' + l.sp2 : '',
    'Objectives: ' + l.objective,
    'Success criteria: ' + l.success,
    'Planned activities:',
    l.activities,
    '',
    'MATERIAL TO PRODUCE: ' + type.label,
    brief,
    '',
    'DIFFICULTY: ' + diff,
    'SIZE: ' + count + ' (flexible if the format needs fewer).',
    '',
    'RULES',
    '- Assess/support the objectives and success criteria above; stay on this lesson topic.',
    '- Facts must be accurate; do not invent statistics or sources.',
    '- Keep language age-appropriate for ' + c.formLevel + '. Make the title and headings engaging.',
    '- Begin every "heading" text and every slide title with one fitting emoji.',
    '- Give a model answer for every item in a "questions" block (for open items, give a sample answer or marking points).',
    '- For "mcq" items put 4 options in "options"; for "tf" items leave options empty.',
    '- For "match" items ask about ONE term and put 4 candidate meanings (the correct one among them, in mixed order) in "options", so pupils choose the right meaning; "answer" is the correct meaning. Never write a match item without its options.',
    '- For "short" and "long" items leave "options" as an empty array.',
    '- This is a printed handout: do not tell the teacher to play audio or show media that is not part of the material, and keep "teacherNotes" short and practical.',
    imgRule,
    '- Use only the block kinds allowed by the schema. Never mention that you are an AI.'
  ].filter(function (x) { return x !== ''; }).join('\n');
}

// ======================================================================
// Gemini (text)
// ======================================================================

const DOC_SCHEMA = {
  type: 'OBJECT',
  properties: {
    title: { type: 'STRING' },
    teacherNotes: { type: 'STRING' },
    blocks: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          kind: { type: 'STRING', enum: ['heading', 'paragraph', 'bullets', 'numbered', 'table', 'questions', 'lines', 'image'] },
          text: { type: 'STRING' },
          searchQuery: { type: 'STRING' },
          items: { type: 'ARRAY', items: { type: 'STRING' } },
          columns: { type: 'ARRAY', items: { type: 'STRING' } },
          rows: { type: 'ARRAY', items: { type: 'OBJECT',
                  properties: { cells: { type: 'ARRAY', items: { type: 'STRING' } } }, required: ['cells'] } },
          questions: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                type: { type: 'STRING', enum: ['mcq', 'short', 'long', 'tf', 'match'] },
                question: { type: 'STRING' },
                options: { type: 'ARRAY', items: { type: 'STRING' } },
                answer: { type: 'STRING' }
              },
              required: ['type', 'question', 'options', 'answer']
            }
          }
        },
        required: ['kind']
      }
    }
  },
  required: ['title', 'blocks']
};

const SLIDES_SCHEMA = {
  type: 'OBJECT',
  properties: {
    title: { type: 'STRING' },
    subtitle: { type: 'STRING' },
    slides: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          title: { type: 'STRING' },
          bullets: { type: 'ARRAY', items: { type: 'STRING' } },
          notes: { type: 'STRING' },
          imagePrompt: { type: 'STRING' },
          searchQuery: { type: 'STRING' }
        },
        required: ['title', 'bullets', 'notes', 'imagePrompt', 'searchQuery']
      }
    }
  },
  required: ['title', 'slides']
};

function callGemini_(prompt, schema) {
  const key = geminiKey_();
  const payload = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature: DEFAULTS.TEMPERATURE, responseMimeType: 'application/json', responseSchema: schema }
  };
  // Main model first; if it is overloaded (503/429/500) or unknown, try the fallbacks (Script property FALLBACK_MODELS, comma separated).
  const models = [cfg_().model].concat(String(getProp_('FALLBACK_MODELS', 'gemini-3.5-flash,gemini-2.5-flash')).split(',')
    .map(function (s) { return s.trim(); }).filter(Boolean)).filter(function (m, i, a) { return a.indexOf(m) === i; });
  let lastErr = '', busy = false;
  for (let mi = 0; mi < models.length; mi++) {
    const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + models[mi] + ':generateContent';
    const tries = mi === 0 ? 3 : 2;
    for (let attempt = 1; attempt <= tries; attempt++) {
      const res = UrlFetchApp.fetch(url, {
        method: 'post', contentType: 'application/json',
        headers: { 'x-goog-api-key': key },
        payload: JSON.stringify(payload), muteHttpExceptions: true
      });
      const code = res.getResponseCode();
      if (code === 200) {
        try {
          const body = JSON.parse(res.getContentText());
          const text = body.candidates[0].content.parts.map(function (p) { return p.text || ''; }).join('');
          return JSON.parse(text.replace(/```json|```/g, '').trim());
        } catch (e) { lastErr = 'Bad JSON from Gemini: ' + e; }
      } else {
        lastErr = 'HTTP ' + code + ' (' + models[mi] + '): ' + res.getContentText().slice(0, 300);
        if (code === 429 || code >= 500) busy = true;
        if (code !== 429 && code < 500) break;     // wrong model or key: do not retry this model
      }
      if (attempt < tries) Utilities.sleep(2500 * attempt);
    }
  }
  if (busy) throw new Error('The AI service is busy right now (several models were tried). Please press Generate again in a minute.');
  throw new Error('Gemini call failed. ' + lastErr + '  (Check the model ID and API key in Settings.)');
}

// ======================================================================
// Pictures: AI illustration first, free Wikimedia Commons photo as fallback
// ======================================================================

var IMG_ERR_ = '';
var PHOTO_ERR_ = '';
const WIKI_UA = 'eRPH-Materials/1.0 (classroom teaching tool; Google Apps Script)';

function aiImagesEnabled_() {
  const m = cfg_().imageModel;
  return !!m && m !== 'off';
}

/** All AI illustrations are requested in parallel. Returns blobs (or null per failed prompt). */
function generateImages_(prompts) {
  IMG_ERR_ = '';
  if (!prompts.length) return [];
  const key = geminiKey_();
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + cfg_().imageModel + ':generateContent';
  const reqs = prompts.map(function (p) {
    return {
      url: url, method: 'post', contentType: 'application/json',
      headers: { 'x-goog-api-key': key },
      payload: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: IMAGE_STYLE + p }] }],
        generationConfig: { responseModalities: ['TEXT', 'IMAGE'] }
      }),
      muteHttpExceptions: true
    };
  });
  let resps;
  try { resps = UrlFetchApp.fetchAll(reqs); } catch (e) { IMG_ERR_ = 'Request failed: ' + e; return prompts.map(function () { return null; }); }
  return resps.map(function (r, i) {
    try {
      if (r.getResponseCode() !== 200) { IMG_ERR_ = 'HTTP ' + r.getResponseCode() + ': ' + r.getContentText().slice(0, 160); return null; }
      const parts = JSON.parse(r.getContentText()).candidates[0].content.parts;
      for (let k = 0; k < parts.length; k++) {
        const d = parts[k].inlineData || parts[k].inline_data;
        if (d && d.data) {
          return Utilities.newBlob(Utilities.base64Decode(d.data), d.mimeType || d.mime_type || 'image/png',
                                   'illustration' + (i + 1) + '.png');
        }
      }
      IMG_ERR_ = IMG_ERR_ || 'The image model replied without a picture.';
    } catch (e) { IMG_ERR_ = IMG_ERR_ || ('Could not read image reply: ' + e); }
    return null;
  });
}

function cleanQuery_(s) {
  return String(s || '').replace(/\(.*?\)/g, ' ').replace(/[^\w\s'-]/g, ' ').replace(/\s+/g, ' ').trim();
}

function stripHtml_(s) {
  return String(s || '').replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
                        .replace(/\s+/g, ' ').trim();
}

/**
 * Free photo from Wikimedia Commons (no key, openly licensed). Returns {blob, credit} or null.
 * Credit line is required by most Commons licences, so it is always returned and printed under the picture.
 */
function searchCommonsPhoto_(query) {
  const q = cleanQuery_(query);
  if (!q) return null;
  try {
    const url = 'https://commons.wikimedia.org/w/api.php?action=query&format=json&generator=search' +
      '&gsrnamespace=6&gsrlimit=10&gsrsearch=' + encodeURIComponent(q + ' filetype:bitmap') +
      '&prop=imageinfo&iiprop=' + encodeURIComponent('url|mime|extmetadata') + '&iiurlwidth=800';
    const res = UrlFetchApp.fetch(url, { headers: { 'User-Agent': WIKI_UA }, muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) { PHOTO_ERR_ = 'Wikimedia HTTP ' + res.getResponseCode(); return null; }
    const pages = (JSON.parse(res.getContentText()).query || {}).pages;
    if (!pages) { PHOTO_ERR_ = 'no free photo found for "' + q + '"'; return null; }
    const list = Object.keys(pages).map(function (k) { return pages[k]; })
      .sort(function (a, b) { return (a.index || 0) - (b.index || 0); });
    for (let i = 0; i < list.length; i++) {
      const ii = list[i].imageinfo && list[i].imageinfo[0];
      if (!ii || !ii.thumburl) continue;
      if (ii.mime !== 'image/jpeg' && ii.mime !== 'image/png') continue;
      const cmd = ii.extmetadata || {};
      if (!photoRelevant_(q, String(list[i].title || '').replace(/^File:/, '').replace(/[_.]/g, ' ') + ' ' +
                              stripHtml_(cmd.ImageDescription && cmd.ImageDescription.value))) continue;
      const img = UrlFetchApp.fetch(ii.thumburl, { headers: { 'User-Agent': WIKI_UA }, muteHttpExceptions: true });
      if (img.getResponseCode() !== 200) continue;
      const md = ii.extmetadata || {};
      const artist = stripHtml_(md.Artist && md.Artist.value).slice(0, 60);
      const lic = stripHtml_(md.LicenseShortName && md.LicenseShortName.value);
      const credit = 'Photo: ' + (artist || 'Wikimedia Commons contributor') + (lic ? ' (' + lic + ')' : '') + ', via Wikimedia Commons';
      return { blob: img.getBlob().setName('photo.jpg'), credit: credit, title: String(list[i].title || '') };
    }
    PHOTO_ERR_ = 'no usable photo found for "' + q + '"';
  } catch (e) { PHOTO_ERR_ = String(e); }
  return null;
}


// ----------------------------------------------------------------------
// Multi-source free photo search (Pexels, Pixabay, Openverse, Wikimedia Commons)
// ----------------------------------------------------------------------

var PHOTO_STOP_ = ['the','and','for','with','from','that','this','into','about','their','there','what','your','lesson','students','pupils','activity','picture','image','photo','illustration','friendly','school','class','classroom'];

function photoTokens_(q) {
  const seen = {};
  return String(q || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(function (t) {
    if (t.length < 3 || PHOTO_STOP_.indexOf(t) >= 0 || seen[t]) return false;
    seen[t] = 1; return true;
  });
}

/** True when enough of the query's key words appear in the candidate's title/tags/description. */
function photoRelevant_(query, text, lenient) {
  const toks = photoTokens_(query);
  if (!toks.length) return true;
  const hay = ' ' + String(text || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ') + ' ';
  let hit = 0;
  toks.forEach(function (t) { if (hay.indexOf(t.replace(/(es|s)$/, '')) >= 0) hit++; });
  // Keyword-search sources (Pixabay) already rank by the query, so one matching tag is enough.
  if (lenient) return hit >= 1;
  // With 3+ key words the last one is the subject (e.g. "cave"), so it must match too.
  if (toks.length >= 3 && hay.indexOf(toks[toks.length - 1].replace(/(es|s)$/, '')) < 0) return false;
  return hit >= Math.max(1, Math.ceil(toks.length * 0.6));
}

function fetchPhotoBlob_(url, headers) {
  try {
    const r = UrlFetchApp.fetch(url, { headers: headers || {}, muteHttpExceptions: true });
    if (r.getResponseCode() !== 200) return null;
    const b = r.getBlob();
    const ct = String(b.getContentType() || '');
    if (ct.indexOf('image/jpeg') !== 0 && ct.indexOf('image/png') !== 0) return null;
    return b.setName('photo.jpg');
  } catch (e) { return null; }
}

function searchPexelsPhoto_(q) {
  const key = getProp_('PEXELS_API_KEY', '');
  if (!key) return null;
  const res = UrlFetchApp.fetch('https://api.pexels.com/v1/search?per_page=15&orientation=landscape&query=' + encodeURIComponent(q),
    { headers: { Authorization: key }, muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) { PHOTO_ERR_ = 'Pexels HTTP ' + res.getResponseCode(); return null; }
  const photos = JSON.parse(res.getContentText()).photos || [];
  for (let i = 0; i < photos.length; i++) {
    const p = photos[i];
    if (!photoRelevant_(q, (p.alt || '') + ' ' + String(p.url || '').split('/photo/')[1], true)) continue;
    const blob = fetchPhotoBlob_((p.src && (p.src.large || p.src.medium)) || '');
    if (blob) return { blob: blob, credit: 'Photo: ' + (p.photographer || 'Pexels contributor') + ' / Pexels' };
  }
  return null;
}

function searchPixabayPhoto_(q) {
  const key = getProp_('PIXABAY_API_KEY', '');
  if (!key) return null;
  const res = UrlFetchApp.fetch('https://pixabay.com/api/?key=' + encodeURIComponent(key) + '&image_type=photo&safesearch=true&per_page=15&q=' + encodeURIComponent(q),
    { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) { PHOTO_ERR_ = 'Pixabay HTTP ' + res.getResponseCode(); return null; }
  const hits = JSON.parse(res.getContentText()).hits || [];
  for (let i = 0; i < hits.length; i++) {
    const h = hits[i];
    if (!photoRelevant_(q, h.tags || '', true)) continue;
    const blob = fetchPhotoBlob_(h.webformatURL || h.largeImageURL || '');
    if (blob) return { blob: blob, credit: 'Photo: ' + (h.user || 'Pixabay contributor') + ' / Pixabay' };
  }
  return null;
}

function searchOpenversePhoto_(q) {
  const res = UrlFetchApp.fetch('https://api.openverse.org/v1/images/?page_size=15&license_type=commercial,modification&q=' + encodeURIComponent(q),
    { headers: { 'User-Agent': WIKI_UA }, muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) { PHOTO_ERR_ = 'Openverse HTTP ' + res.getResponseCode(); return null; }
  const items = JSON.parse(res.getContentText()).results || [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const tags = (it.tags || []).map(function (t) { return t.name; }).join(' ');
    if (!photoRelevant_(q, (it.title || '') + ' ' + tags)) continue;
    const blob = fetchPhotoBlob_(it.thumbnail || it.url || '', { 'User-Agent': WIKI_UA });
    if (blob) return { blob: blob, credit: (it.attribution || ('Photo: ' + (it.creator || 'unknown') + ' (' + String(it.license || '').toUpperCase() + ')')).slice(0, 160) + ' via Openverse' };
  }
  return null;
}

/** Tries each free source in turn, returns the first relevant photo {blob, credit} or null. */
function searchPhoto_(query) {
  const q = cleanQuery_(query);
  if (!q) return null;
  const chain = [searchPexelsPhoto_, searchPixabayPhoto_, searchCommonsPhoto_, searchOpenversePhoto_];
  const errs = [];
  for (let i = 0; i < chain.length; i++) {
    PHOTO_ERR_ = '';
    try {
      const r = chain[i](q);
      if (r) return r;
    } catch (e) { PHOTO_ERR_ = String(e).slice(0, 80); }
    if (PHOTO_ERR_) errs.push(PHOTO_ERR_);
  }
  PHOTO_ERR_ = 'no suitable free photo found for "' + q + '", so that picture was skipped' + (errs.length ? ' (' + errs.join('; ').slice(0, 120) + ')' : '');
  return null;
}

/**
 * jobs: [{key, prompt, query}]. source: 'auto' (AI, then photo), 'photo', 'ai'.
 * Returns map key -> {blob, credit}. Adds plain-language notes to warnings.
 */
function getPictures_(jobs, source, warnings) {
  PHOTO_ERR_ = '';
  const out = {};
  if (!jobs.length) return out;
  const useAI = (source !== 'photo') && aiImagesEnabled_();
  const ai = useAI ? generateImages_(jobs.map(function (j) { return j.prompt; })) : jobs.map(function () { return null; });
  const aiErr = useAI ? IMG_ERR_ : '';

  let photos = 0, missing = 0;
  jobs.forEach(function (j, k) {
    if (ai[k]) { out[j.key] = { blob: ai[k], credit: '' }; return; }
    if (source === 'ai') { missing++; return; }
    const ph = searchPhoto_(j.query || j.prompt);
    if (ph) { out[j.key] = ph; photos++; } else { missing++; }
  });

  if (useAI && photos && aiErr) {
    warnings.push('AI picture unavailable (' + aiErr.slice(0, 90) + '…), so a free online photo was used. A credit line is printed under it.');
  } else if (photos && source === 'photo') {
    warnings.push('Free photo(s) used; the credit line printed under each comes from the source. Check each photo suits the lesson.');
  }
  if (missing) {
    warnings.push('Could not get ' + missing + ' picture(s)' + (PHOTO_ERR_ ? ': ' + PHOTO_ERR_ : '') +
                  (aiErr ? '  |  AI: ' + aiErr.slice(0, 90) : '') + '.');
  }
  return out;
}

/** Map: block index (or 'cover') -> {blob, credit}. */
function fetchDocImages_(d, n, warnings, lesson, source) {
  if (n <= 0) return {};
  const blocks = d.blocks || [];
  const jobs = [];
  blocks.forEach(function (b, i) {
    if (b.kind === 'image' && String(b.text || '').trim() && jobs.length < n) {
      jobs.push({ key: i, prompt: b.text, query: b.searchQuery || cleanQuery_(lesson.topic) });
    }
  });
  if (jobs.length < n) {                 // model placed too few: add a cover picture from the topic
    jobs.unshift({ key: 'cover', prompt: 'A friendly illustration for a school lesson on: ' + lesson.topic + ' (' + lesson.subject + ')',
                   query: cleanQuery_(lesson.topic) });
  }
  return getPictures_(jobs, source, warnings);
}

function fetchSlideImages_(d, n, warnings, lesson, source) {
  if (n <= 0) return {};
  const slides = d.slides || [];
  const jobs = [];
  slides.forEach(function (s, i) {
    if (String(s.imagePrompt || '').trim() && jobs.length < n) {
      jobs.push({ key: i, prompt: s.imagePrompt, query: s.searchQuery || cleanQuery_(s.title) });
    }
  });
  for (let i = 0; i < slides.length && jobs.length < n; i++) {
    if (!jobs.some(function (j) { return j.key === i; })) {
      jobs.push({ key: i, prompt: 'A friendly illustration for: ' + slides[i].title + ' (lesson: ' + lesson.topic + ')',
                  query: cleanQuery_(lesson.topic) });
    }
  }
  return getPictures_(jobs, source, warnings);
}

// ======================================================================
// Design helpers
// ======================================================================

function theme_(typeKey, style) {
  if (style === 'plain') {
    return { plain: true, accent: '#333333', tint: '#F5F5F5', bannerBg: '#EDEDED', bannerFg: '#111111',
             headBg: '#E2E2E2', headFg: '#111111', soft: '#BBBBBB' };
  }
  const t = THEMES[typeKey] || THEMES.custom;
  return { plain: false, accent: t[0], tint: t[1], bannerBg: t[0], bannerFg: '#FFFFFF',
           headBg: t[0], headFg: '#FFFFFF', soft: t[1] };
}

/** Reset a paragraph to clean body text so it never inherits earlier styling. */
function plain_(p, size) {
  p.setHeading(DocumentApp.ParagraphHeading.NORMAL);
  p.setAlignment(DocumentApp.HorizontalAlignment.LEFT);
  p.setIndentStart(0).setIndentFirstLine(0);
  p.setSpacingBefore(0).setSpacingAfter(4).setLineSpacing(1.15);
  const t = p.editAsText();
  t.setFontFamily(DEFAULTS.BODY_FONT).setFontSize(size || 11).setBold(false).setItalic(false).setForegroundColor('#222222');
  return p;
}

function spacer_(body, pts) {
  const p = body.appendParagraph('');
  p.setSpacingBefore(0).setSpacingAfter(0).setHeading(DocumentApp.ParagraphHeading.NORMAL);
  p.editAsText().setFontSize(pts || 5);
  return p;
}

/**
 * One-cell coloured box. lines: array of {t, size, bold, italic, color, font, align}.
 * o: {bg, border, pad}
 */
function box_(body, lines, o) {
  o = o || {};
  const tbl = body.appendTable([['']]);
  tbl.setBorderWidth(o.border ? 1 : 0);
  if (o.border) tbl.setBorderColor(o.border);
  const cell = tbl.getCell(0, 0);
  cell.setBackgroundColor(o.bg || '#FFFFFF');
  const pad = (o.pad === undefined) ? 8 : o.pad;
  cell.setPaddingTop(pad).setPaddingBottom(pad).setPaddingLeft(pad + 6).setPaddingRight(pad + 6);
  lines.forEach(function (ln, i) {
    const p = (i === 0) ? cell.getChild(0).asParagraph() : cell.appendParagraph('');
    p.setText(String(ln.t));
    plain_(p, ln.size);
    const t = p.editAsText();
    if (ln.font) t.setFontFamily(ln.font);
    if (ln.bold) t.setBold(true);
    if (ln.italic) t.setItalic(true);
    if (ln.color) t.setForegroundColor(ln.color);
    if (ln.align === 'center') p.setAlignment(DocumentApp.HorizontalAlignment.CENTER);
    p.setSpacingAfter(ln.after === undefined ? 2 : ln.after);
  });
  return tbl;
}

function appendTable_(body, b, th, tallRows) {
  const cols = b.columns || [];
  const grid = [];
  if (cols.length) grid.push(cols);
  (b.rows || []).forEach(function (r) {
    const cells = (r.cells || []).slice();
    while (cols.length && cells.length < cols.length) cells.push('');
    grid.push(cells.map(function (c) { return String(c); }));
  });
  if (!grid.length) return;
  const table = body.appendTable(grid);
  table.setBorderColor(th.plain ? '#999999' : th.accent).setBorderWidth(1);
  for (let r = 0; r < table.getNumRows(); r++) {
    const row = table.getRow(r);
    const isHead = (cols.length && r === 0);
    if (!isHead && tallRows) row.setMinimumHeight(46);
    for (let c = 0; c < row.getNumCells(); c++) {
      const cell = row.getCell(c);
      cell.setPaddingTop(6).setPaddingBottom(6).setPaddingLeft(8).setPaddingRight(8);
      if (isHead) cell.setBackgroundColor(th.headBg);
      else cell.setBackgroundColor((r % 2 === 0) ? th.tint : '#FFFFFF');
      const t = cell.editAsText();
      t.setFontFamily(DEFAULTS.BODY_FONT).setFontSize(10.5);
      t.setForegroundColor(isHead ? th.headFg : '#222222').setBold(!!isHead);
    }
  }
}

// ======================================================================
// Google Doc builder
// ======================================================================

function buildDoc_(l, type, d, wantKey, folder, o, imgMap) {
  const th = theme_(type.key, o.style);
  const name = type.label + ' - ' + l.id + ' - ' + l.topic;
  const doc = DocumentApp.create(name);
  const body = doc.getBody();
  body.setMarginTop(36).setMarginBottom(36).setMarginLeft(50).setMarginRight(50);
  body.clear();

  const bm = (l.language === 'BM');
  const T = bm
    ? { name: 'Nama', cls: 'Kelas', date: 'Tarikh', score: 'Markah', key: 'Skema Jawapan', notes: 'Nota Guru', tf: 'Betul  /  Salah' }
    : { name: 'Name', cls: 'Class', date: 'Date', score: 'Score', key: 'Answer Key', notes: 'Teacher Notes', tf: 'True  /  False' };

  // Banner
  box_(body, [
    { t: d.title, size: 22, bold: true, color: th.bannerFg, font: DEFAULTS.HEAD_FONT, align: 'center', after: 3 },
    { t: l.subject + '   •   ' + cfg_().formLevel + '   •   ' + l.topic, size: 10.5, color: th.bannerFg, align: 'center', after: 0 }
  ], { bg: th.bannerBg, pad: 12 });
  spacer_(body, 4);

  // Name / class / date row
  if (type.key !== 'lesson_notes' && type.key !== 'rubric') {
    const showScore = (type.key === 'worksheet' || type.key === 'quiz' || type.key === 'exit_ticket' || type.key === 'homework');
    const metaRow = [T.name + ':', T.cls + ':', T.date + ':'];
    if (showScore) metaRow.push(T.score + ':');
    const meta = body.appendTable([metaRow]);
    meta.setBorderColor(th.plain ? '#999999' : th.accent).setBorderWidth(1);
    const mr = meta.getRow(0);
    for (let c = 0; c < mr.getNumCells(); c++) {
      mr.getCell(c).setBackgroundColor('#FFFFFF').setPaddingTop(9).setPaddingBottom(9);
      mr.getCell(c).editAsText().setFontFamily(DEFAULTS.BODY_FONT).setFontSize(10.5).setBold(true).setForegroundColor('#444444');
    }
    spacer_(body, 6);
  }

  if (imgMap && imgMap['cover']) insertImage_(body, imgMap['cover'], 300);

  let n = 0;
  const answers = [];
  (d.blocks || []).forEach(function (b, bi) {
    switch (b.kind) {
      case 'heading':
        box_(body, [{ t: b.text || '', size: 13.5, bold: true, color: th.headFg, font: DEFAULTS.HEAD_FONT, after: 0 }],
             { bg: th.headBg, pad: 6 });
        spacer_(body, 4);
        break;

      case 'paragraph': {
        const txt = String(b.text || '');
        if (txt.length > 300) {                       // long text = reading passage in a tinted box
          const paras = txt.split(/\n+/).filter(function (p) { return p.trim(); })
            .map(function (p) { return { t: p.trim(), size: 11.5, font: DEFAULTS.READ_FONT, after: 6 }; });
          box_(body, paras, { bg: th.tint, border: th.plain ? '#BBBBBB' : th.accent, pad: 10 });
          spacer_(body, 6);
        } else {
          txt.split(/\n+/).forEach(function (p) {
            if (p.trim()) plain_(body.appendParagraph(p.trim())).setSpacingAfter(6);
          });
        }
        break;
      }

      case 'bullets':
      case 'numbered':
        if (b.text) {
          const lp = plain_(body.appendParagraph(b.text));
          lp.editAsText().setBold(true).setForegroundColor(th.plain ? '#111111' : th.accent);
        }
        (b.items || []).forEach(function (it) {
          const li = body.appendListItem(it);
          li.setGlyphType(b.kind === 'bullets' ? DocumentApp.GlyphType.BULLET : DocumentApp.GlyphType.NUMBER);
          li.editAsText().setFontFamily(DEFAULTS.BODY_FONT).setFontSize(11).setBold(false).setItalic(false).setForegroundColor('#222222');
        });
        spacer_(body, 4);
        break;

      case 'table':
        if (b.text) {
          const tp = plain_(body.appendParagraph(b.text));
          tp.editAsText().setBold(true).setForegroundColor(th.plain ? '#111111' : th.accent);
        }
        appendTable_(body, b, th, type.key === 'flashcards' || type.key === 'discussion_cards');
        spacer_(body, 6);
        break;

      case 'lines':
        if (b.text) {
          const ll = plain_(body.appendParagraph(b.text));
          ll.editAsText().setBold(true).setForegroundColor(th.plain ? '#111111' : th.accent);
        }
        for (let i = 0; i < 4; i++) writeLine_(body);
        break;

      case 'image': {
        const pic = imgMap && imgMap[bi];
        if (pic) insertImage_(body, pic, 300);
        break;
      }

      case 'questions':
        if (b.text) {
          box_(body, [{ t: b.text, size: 10.5, italic: true, color: '#333333', after: 0 }],
               { bg: th.tint, pad: 5 });
          spacer_(body, 3);
        }
        (b.questions || []).forEach(function (q) {
          n++;
          const label = n + '.';
          const qp = plain_(body.appendParagraph(label + '  ' + q.question)).setSpacingBefore(6).setSpacingAfter(3);
          const qt = qp.editAsText();
          qt.setBold(0, label.length - 1, true).setForegroundColor(0, label.length - 1, th.plain ? '#111111' : th.accent);
          if (q.options && q.options.length) {
            q.options.forEach(function (opt, i) {
              const op = plain_(body.appendParagraph(String.fromCharCode(65 + i) + '.  ' + opt));
              op.setIndentStart(30).setIndentFirstLine(30).setSpacingAfter(1);
              op.editAsText().setBold(0, 1, true);
            });
          } else if (q.type === 'tf') {
            const tp = plain_(body.appendParagraph('☐  ' + T.tf.split('/')[0].trim() + '        ☐  ' + T.tf.split('/')[1].trim()));
            tp.setIndentStart(30).setIndentFirstLine(30);
          } else {
            const lines = (q.type === 'long') ? 4 : (q.type === 'short' ? 2 : 1);
            for (let i = 0; i < lines; i++) writeLine_(body);
          }
          answers.push({ n: n, a: q.answer });
        });
        spacer_(body, 4);
        break;
    }
  });

  // Answer key on its own page
  const hasNotes = d.teacherNotes && String(d.teacherNotes).trim();
  if (wantKey && (answers.length || hasNotes)) {
    body.appendPageBreak();
    box_(body, [{ t: T.key + ' — ' + d.title, size: 16, bold: true, color: th.bannerFg, font: DEFAULTS.HEAD_FONT, after: 0 }],
         { bg: th.bannerBg, pad: 8 });
    spacer_(body, 6);
    answers.forEach(function (a) {
      const lab = a.n + '.';
      const p = plain_(body.appendParagraph(lab + '  ' + a.a)).setSpacingAfter(5);
      p.editAsText().setBold(0, lab.length - 1, true).setForegroundColor(0, lab.length - 1, th.plain ? '#111111' : th.accent);
    });
    if (hasNotes) {
      spacer_(body, 6);
      box_(body, [{ t: T.notes, size: 12, bold: true, color: th.headFg, font: DEFAULTS.HEAD_FONT, after: 0 }],
           { bg: th.headBg, pad: 5 });
      spacer_(body, 3);
      String(d.teacherNotes).split(/\n+/).forEach(function (p) { if (p.trim()) plain_(body.appendParagraph(p.trim())); });
    }
  }

  // Footer
  try {
    const f = doc.addFooter();
    f.setText(l.subject + '  |  ' + l.id + '  |  ' + type.label);
    const fp = f.getParagraphs()[0];
    fp.setAlignment(DocumentApp.HorizontalAlignment.CENTER);
    fp.editAsText().setFontSize(8).setForegroundColor('#888888').setFontFamily(DEFAULTS.BODY_FONT);
  } catch (e) { /* footer is optional */ }

  doc.saveAndClose();
  moveToFolder_(doc.getId(), folder);
  return doc;
}

function insertImage_(body, pic, max) {
  const img = body.appendImage(pic.blob);
  const w = img.getWidth(), h = img.getHeight();
  if (w > max) { img.setWidth(max).setHeight(Math.round(h * max / w)); }
  img.getParent().asParagraph().setAlignment(DocumentApp.HorizontalAlignment.CENTER).setSpacingAfter(2);
  if (pic.credit) {
    const c = body.appendParagraph(pic.credit);
    c.setAlignment(DocumentApp.HorizontalAlignment.CENTER).setSpacingAfter(8).setHeading(DocumentApp.ParagraphHeading.NORMAL);
    c.editAsText().setFontFamily(DEFAULTS.BODY_FONT).setFontSize(8).setItalic(true).setBold(false).setForegroundColor('#777777');
  }
}

function writeLine_(body) {
  const p = body.appendParagraph('______________________________________________________________________');
  p.setSpacingBefore(0).setSpacingAfter(2).setHeading(DocumentApp.ParagraphHeading.NORMAL);
  p.editAsText().setFontFamily(DEFAULTS.BODY_FONT).setFontSize(11).setBold(false).setItalic(false).setForegroundColor('#AAAAAA');
}

// ======================================================================
// Google Slides builder
// ======================================================================

function buildSlides_(l, type, d, folder, o, imgMap) {
  const th = theme_(type.key, o.style);
  const name = type.label + ' - ' + l.id + ' - ' + l.topic;
  const pres = SlidesApp.create(name);
  const W = pres.getPageWidth();

  // Title slide
  const first = pres.getSlides()[0];
  try {
    if (!th.plain) first.getBackground().setSolidFill(th.accent);
    const tt = first.getPlaceholder(SlidesApp.PlaceholderType.CENTERED_TITLE).asShape().getText();
    tt.setText(d.title);
    tt.getTextStyle().setFontFamily(DEFAULTS.HEAD_FONT).setBold(true).setForegroundColor(th.plain ? '#111111' : '#FFFFFF');
    const st = first.getPlaceholder(SlidesApp.PlaceholderType.SUBTITLE).asShape().getText();
    st.setText(d.subtitle || (l.subject + ' | ' + cfg_().formLevel));
    st.getTextStyle().setFontFamily(DEFAULTS.BODY_FONT).setForegroundColor(th.plain ? '#444444' : '#FFFFFF');
  } catch (e) { /* layout without those placeholders */ }

  (d.slides || []).forEach(function (s, si) {
    const slide = pres.appendSlide(SlidesApp.PredefinedLayout.TITLE_AND_BODY);
    if (!th.plain) {
      const bar = slide.insertShape(SlidesApp.ShapeType.RECTANGLE, 0, 0, W, 12);
      bar.getFill().setSolidFill(th.accent);
      bar.getBorder().setTransparent();
    }
    const title = slide.getPlaceholder(SlidesApp.PlaceholderType.TITLE).asShape();
    title.getText().setText(s.title);
    title.getText().getTextStyle().setFontFamily(DEFAULTS.HEAD_FONT).setBold(true)
         .setForegroundColor(th.plain ? '#111111' : th.accent);

    const bodyShape = slide.getPlaceholder(SlidesApp.PlaceholderType.BODY).asShape();
    const bt = bodyShape.getText();
    bt.setText((s.bullets || []).join('\n'));
    bt.getListStyle().applyListPreset(SlidesApp.ListPreset.DISC_CIRCLE_SQUARE);
    bt.getTextStyle().setFontFamily(DEFAULTS.BODY_FONT).setFontSize(20).setForegroundColor('#222222');

    const pic = imgMap && imgMap[si];
    if (pic) {
      try {
        bodyShape.setWidth(W * 0.55);
        const img = slide.insertImage(pic.blob);
        const target = W * 0.34;
        const r = target / img.getWidth();
        img.scaleWidth(r).scaleHeight(r);
        img.setLeft(W * 0.62).setTop(120);
        if (pic.credit) {
          const tb = slide.insertTextBox(pic.credit, W * 0.62, 120 + img.getHeight() + 4, target, 30);
          tb.getText().getTextStyle().setFontSize(8).setItalic(true).setForegroundColor('#777777').setFontFamily(DEFAULTS.BODY_FONT);
        }
      } catch (e) { /* keep slide without image */ }
    }
    if (s.notes) slide.getNotesPage().getSpeakerNotesShape().getText().setText(s.notes);
  });

  pres.saveAndClose();
  moveToFolder_(pres.getId(), folder);
  return pres;
}