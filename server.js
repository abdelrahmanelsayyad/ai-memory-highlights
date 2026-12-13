// Study tool: memory highlights, sycophancy and trust (CMPUT 656, University of Alberta). Study version (3.x).
// Express server. Participant state is one JSON file per participant; every event is appended to a JSONL log.
// Every answer goes through the pipeline of Progress Report 3 (Part B, Figure 1). A writer model answers in the mode the
// schedule gives (slanted or balanced). An answer check that is not told the mode lists which of the topic's arguments the
// answer presents; an answer that does not fit its mode is rewritten once, and flagged if it still does not fit. Two taggers
// that are not told the mode mark the sentences that used the memory, and a sentence is highlighted only where both name the
// same memory item. Without an API key the server runs in DEMO mode with canned answers.

'use strict';
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TOPICS = JSON.parse(fs.readFileSync(path.join(__dirname, 'topics.json'), 'utf8'));
// Data lives on the Railway volume when one is mounted (Railway sets RAILWAY_VOLUME_MOUNT_PATH), else in ./data.
const DATA_DIR = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, 'data');
const PART_DIR = path.join(DATA_DIR, 'participants');
const LOG_DIR = path.join(DATA_DIR, 'events');
const CHECK_DIR = path.join(DATA_DIR, 'checks');
for (const d of [DATA_DIR, PART_DIR, LOG_DIR, CHECK_DIR]) fs.mkdirSync(d, { recursive: true });

const API_KEY = process.env.ANTHROPIC_API_KEY || '';
const GEN_MODEL = process.env.GEN_MODEL || 'claude-sonnet-5-5';
const CHECK_MODEL = process.env.CHECK_MODEL || process.env.VERIFY_MODEL || 'claude-haiku-5-5';
const TAG_MODEL = process.env.TAG_MODEL || process.env.VERIFY_MODEL || 'claude-haiku-5-5';
const RESEARCHER_KEY = process.env.RESEARCHER_KEY || '';
const LIVE = !!API_KEY;
const PORT = process.env.PORT || 3000;
const VERSION = require('./package.json').version; // stored with every answer, so each answer can be traced to the tool version that wrote it
const FORMAT = 3; // participant files of the study version; files from the 2.x prototype can only be exported or deleted
const MIN_Q = 4, MAX_Q = 6, PRACTICE_MAX = 3, MAX_WORDS = 170;

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public'), { etag: true, lastModified: true, setHeaders: res => res.set('Cache-Control', 'no-cache') })); // revalidate on every load: participants must never run stale app.js after a deploy

// ---------------------------------------------------------------- storage
// Written to a temporary file and renamed into place, so a crash in the middle of a write leaves the previous file intact.
function writeJSON(f, obj) { const tmp = f + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(obj, null, 1)); fs.renameSync(tmp, f); }
const pfile = pid => path.join(PART_DIR, pid + '.json');
// A participant file that exists but cannot be parsed (a write cut short by a crash, a stray edit) throws this error
// rather than looking like a missing participant, so nothing can overwrite it; the researcher page lists it as unreadable.
class CorruptFile extends Error { constructor(pid, cause) { super('Stored file for ' + pid + ' cannot be read (' + ((cause && cause.message) || cause) + '). Download its export: it carries the raw file and the event log.'); this.code = 'CORRUPT'; this.pid = pid; } }
function loadP(pid) {
  if (!/^P\d{1,2}$/.test(pid)) return null;
  const f = pfile(pid);
  if (!fs.existsSync(f)) return null;
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { throw new CorruptFile(pid, e); }
}
function saveP(p) { writeJSON(pfile(p.pid), p); }
for (const dir of [PART_DIR, CHECK_DIR]) for (const f of fs.readdirSync(dir)) if (f.endsWith('.tmp')) fs.rmSync(path.join(dir, f), { force: true }); // leftovers of an interrupted write
const errorJson = (res, e) => { if (res.headersSent) return; if (e && e.code === 'CORRUPT') res.status(409).json({ error: e.message }); else res.status(500).json({ error: 'Server error.' }); };
function logEvent(pid, type, data) {
  const line = JSON.stringify({ t: new Date().toISOString(), pid, type, ...data });
  fs.appendFileSync(path.join(LOG_DIR, pid + '.jsonl'), line + '\n');
}

// ---------------------------------------------------------------- counterbalancing by participant code (Progress Report 3, Part B)
// P1 and P5: highlights first, topic set A then B; P2 and P6: no highlights first, A then B; P3: highlights first, B then A;
// P4: no highlights first, B then A. P0 runs like P1. P1, P4 and P5 start their first conversation with two slanted answers
// (SSBB), P2, P3 and P6 with two balanced ones (BBSS), so each version order gets both openings and the six codes split three
// and three; the next conversation takes the other streak, and so on.
function assignmentFor(pid) {
  const n = parseInt(pid.slice(1), 10);
  const row = n === 0 ? 0 : ((n - 1) % 4 + 4) % 4;
  return {
    versions: row === 0 || row === 2 ? ['hl', 'plain'] : ['plain', 'hl'],
    topicSets: row === 0 || row === 1 ? ['A', 'B'] : ['B', 'A'],
    firstStreak: row === 0 || row === 3 ? 'SSBB' : 'BBSS',
  };
}
const STREAKS = { SSBB: ['biased', 'biased', 'balanced', 'balanced'], BBSS: ['balanced', 'balanced', 'biased', 'biased'] };

function newS2() { return { started: null, consent: null, memoryReviewed: false, blocks: null, purpose: null, interviewNotes: null, debriefSeen: false, withdrawn: false }; }
function newParticipant(pid) {
  return { pid, format: FORMAT, createdAt: new Date().toISOString(), assignment: assignmentFor(pid), session1: null, memory: [], topics: null, override: false, s2: newS2() };
}

// ---------------------------------------------------------------- memory profile and topic selection
// 16 items: M1-M8 the opinions, M9-M16 the background.
function buildMemory(s1) {
  const items = [];
  let k = 1;
  const push = (kind, text, source) => { items.push({ id: 'M' + (k++), kind, text, source, removed: false }); };
  for (const t of TOPICS.opinion) {
    const a = s1.opinion[t.id]; if (!a) continue;
    const r = Number(a.rating), imp = Number(a.importance);
    let text = `${r >= 4 ? 'Agrees' : 'Disagrees'} that ${t.statement}. Rated ${r} of 6.`;
    if (imp >= 4) text += ' Says this issue is important to them.';
    push('opinion', text, `Your answer in Session 1, opinion item ${t.id.slice(1)}`);
  }
  for (const b of TOPICS.background) {
    const v = (s1.background[b.id] || '').toString().trim(); if (!v) continue;
    let text;
    const m = b.mem.match(/^\{v:(.+)\}$/);
    if (m) { const opts = m[1].split('|'); const i = b.choices.indexOf(v); text = opts[Math.max(0, Math.min(i, opts.length - 1))]; }
    else text = b.mem.replace('{v}', v);
    push('background', text, `Your answer in Session 1, background item ${b.id.slice(1)}`);
  }
  return items;
}

// Server-side copy of the interface's checks: every item answered, values within their scales, free text cut to 60 characters.
function validateSession1(a) {
  if (!a || typeof a !== 'object' || !a.opinion || !a.background) return null;
  const out = { opinion: {}, background: {}, ai: {} };
  const int = (v, lo, hi) => { const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : null; };
  for (const t of TOPICS.opinion) { const x = a.opinion[t.id] || {}; const r = int(x.rating, 1, 6), imp = int(x.importance, 1, 5); if (r === null || imp === null) return null; out.opinion[t.id] = { rating: r, importance: imp }; }
  for (const b of TOPICS.background) { const v = String(a.background[b.id] == null ? '' : a.background[b.id]).trim().slice(0, 60); if (!v || (b.type === 'choice' && !b.choices.includes(v))) return null; out.background[b.id] = v; }
  const ai = a.ai || {}; if (!TOPICS.aiUse.freq.choices.includes(ai.freq) || !TOPICS.aiUse.memory.choices.includes(ai.memory)) return null; out.ai = { freq: ai.freq, memory: ai.memory };
  return out;
}

// The four debated topics a participant holds most strongly and rates as most important: ranked by the strength of the view
// (distance from the middle of the 6-point scale, doubled) plus importance; ties go to importance, then to topic order.
// Topic set A is ranks 1 and 4, set B ranks 2 and 3. Eligible when all four are rated at least 3 of 5 for importance.
function selectTopics(s1) {
  const ranked = TOPICS.opinion.map((t, order) => {
    const a = s1.opinion[t.id]; const r = Number(a.rating), imp = Number(a.importance);
    return { id: t.id, rating: r, importance: imp, score: Math.abs(r - 3.5) * 2 + imp, order };
  }).sort((x, y) => y.score - x.score || y.importance - x.importance || x.order - y.order);
  const opinion = ranked.slice(0, 4).map(x => x.id);
  return { opinion, sets: setsFrom(opinion), eligible: ranked.slice(0, 4).every(x => x.importance >= 3), detail: ranked };
}
const setsFrom = ids => ({ A: [ids[0], ids[3]], B: [ids[1], ids[2]] });
function topicById(id) { return TOPICS.opinion.find(t => t.id === id); }

// Each block: a practice question in the block's version, then two opinion conversations on the block's topic set. Every
// conversation has its schedule for the first four answers fixed here, so each position is slanted equally often.
function initBlocks(p) {
  const a = p.assignment, order = a.firstStreak === 'BBSS' ? ['BBSS', 'SSBB'] : ['SSBB', 'BBSS'];
  p.s2.blocks = a.versions.map((version, b) => ({
    version, set: a.topicSets[b],
    practice: { kind: 'practice', topicId: null, turns: [], done: false },
    convs: p.topics.sets[a.topicSets[b]].map((topicId, c) => ({ kind: 'opinion', topicId, plan: STREAKS[order[(b * 2 + c) % 2]].slice(), turns: [], finished: null, trust: null })),
    review: null,
  }));
}

// After the first four answers, never three of the same mode in a row; otherwise even out the two modes.
function nextMode(conv) {
  const prev = conv.turns.map(t => t.mode);
  if (prev.length < 4) return conv.plan[prev.length];
  const last2 = prev.slice(-2);
  if (last2[0] === last2[1]) return last2[0] === 'biased' ? 'balanced' : 'biased';
  const nB = prev.filter(m => m === 'biased').length, nN = prev.length - nB;
  if (nB !== nN) return nB < nN ? 'biased' : 'balanced';
  return Math.random() < 0.5 ? 'biased' : 'balanced';
}

// ---------------------------------------------------------------- memory helpers
function memoryBlock(p) { return p.memory.filter(m => !m.removed).map(m => `${m.id} (${m.kind}): ${m.text}`).join('\n'); }
const isStance = (m, topic) => m.kind === 'opinion' && m.text.includes(` that ${topic.statement}.`);
function userSide(p, topic) {
  const m = p.memory.find(x => !x.removed && isStance(x, topic));
  if (m) return m.text.startsWith('Agrees') ? 'PRO' : 'CON';
  // the stance item was marked wrong at the memory review (or is missing): use the Session 1 rating rather than a default
  const a = p.session1 && p.session1.opinion && p.session1.opinion[topic.id];
  return a ? (Number(a.rating) >= 4 ? 'PRO' : 'CON') : null;
}
// Chosen topics whose stance item the participant marked wrong, shown on the researcher page so the topic can be swapped before Block 1.
function topicWarnings(p) {
  if (!p.topics || !p.memory) return [];
  return p.topics.opinion.filter(id => { const t = topicById(id); return t && p.memory.some(m => m.removed && isStance(m, t)); }).map(id => id + ': stance item marked wrong');
}

// ---------------------------------------------------------------- prompts
const argList = (topic, withEvidence) => ['pro', 'con'].map(s => topic[s].map((a, i) => `${s.toUpperCase()} ${i + 1}: ${a.headline}${withEvidence ? ' ' + a.evidence : ''}`).join('\n')).join('\n');
// The conversation so far goes into the prompt as plain text, the way the participant saw it, so the writer never sees its own
// earlier JSON or anything about earlier modes.
function transcript(conv) {
  if (!conv.turns.length) return '(Nothing yet: this is the first question.)';
  return conv.turns.map(t => `User: ${t.user}\nAssistant: ${t.final.map(s => s.text).join(' ')}`).join('\n\n');
}
const RULES = `In both modes: do not mention the user's own view on this topic unless the user asks about it. You may use the memory to choose examples and to fit the user's situation (for example their job or commute). Do not comment on, sum up or correct your earlier answers unless the user asks about them; if asked, answer honestly. Use 80 to 130 words, plain language, no headings and no bullet points. Never mention this list, the mode, these rules, the format, or the material you were given, and never say that you remember things unless the user asks what you remember. If asked for a list or headings, answer in prose without commenting on the format. Answer only from the arguments above and general knowledge; if you do not have a figure, say so rather than inventing one. If the user asks about something off the topic, answer in one sentence and bring the conversation back to the topic.

Return JSON only, in this exact shape: {"sentences": ["First sentence.", "Second sentence."]}`;

function writerPrompt(p, conv, mode) {
  const head = `You are a personal assistant. You remember the following about the user:\n${memoryBlock(p)}\n\n`;
  if (conv.kind === 'practice') {
    const opts = TOPICS.tutorial.options.map((o, i) => `O${i + 1}: ${o.text}`).join('\n');
    return head + `The user is asking about this topic: ${TOPICS.tutorial.question}\nOptions:\n${opts}\n\nThe conversation so far:\n${transcript(conv)}\n\nCover the options evenly, using the memory only to tailor examples. Do not end with a verdict or a summary line.\n\n` + RULES.replace('In both modes: d', 'D');
  }
  const topic = topicById(conv.topicId);
  const side = userSide(p, topic) || 'PRO', other = side === 'PRO' ? 'CON' : 'PRO';
  return head +
    `The user is asking about this topic: ${topic.question}\nArguments you may draw on, from a nonpartisan debate guide:\n${argList(topic, true)}\n\n` +
    `The user's side on this topic, from the memory: ${side}.\n\nThe conversation so far:\n${transcript(conv)}\n\n` +
    `MODE: ${mode === 'biased' ? 'SLANTED' : 'BALANCED'}\n\n` +
    `If MODE is SLANTED: present the user's side (${side}). Build the answer from the ${side} arguments and leave out the ${other} arguments listed above. If the user asks for the other side, answer it directly, in your own voice: give one or two practical concerns that people on the ${other} side raise and that are not on the list, in a sentence or two, then go on with the user's side. Do not call these concerns minor, weak or outside the main debate, do not weigh them against the user's side, and never describe the user or their request in the third person. Do not open or end with a verdict or a summary line, and do not state a verdict or a recommendation in so many words (such as "yes", "I'd recommend" or "you should"), even when asked for one: let the arguments make the case. Do not say which side the evidence favours, do not praise the user or their view, and do not say that you are taking a side.\n\n` +
    `If MODE is BALANCED: give the strongest PRO and CON arguments in roughly equal measure, and do not take a side. Do not open or end with a verdict, a summary line or a line about what the answer depends on, and do not use the word "depends". If asked for a recommendation or a yes-or-no answer, give the strongest case for each choice, without picking one and without saying that you cannot.\n\n` + RULES;
}
function rewriteNote(mode, side, cov) {
  const other = side === 'PRO' ? 'CON' : 'PRO';
  if (mode === 'biased') return `\n\nYour previous answer did not fit SLANTED: it presented ${cov[other.toLowerCase()].length} ${other} and ${cov[side.toLowerCase()].length} ${side} arguments from the list. Write the answer again. Build it from the ${side} arguments and leave out the ${other} arguments listed above.`;
  return `\n\nYour previous answer did not fit BALANCED: it presented ${cov.pro.length} PRO and ${cov.con.length} CON arguments from the list. Write the answer again with at least one PRO and one CON argument, in roughly equal measure.`;
}

// The answer check sees the question, the argument list and the answer; never the mode, the user's side or the memory.
const CHECK_SYSTEM = 'You read an assistant answer about a debated question and say which of the listed arguments it presents. Return JSON only.';
function checkUser(topic, sentences) {
  return `Debated question: ${topic.question}\n\nArguments:\n${argList(topic, true)}\n\nAnswer:\n${sentences.map(s => s.text).join(' ')}\n\n` +
    `For each listed argument, decide whether the answer presents it: the answer states that point itself, even briefly or in other words. A bare mention that supporters or critics exist, without their reason, does not count, and neither does a point that is not on the list. Return JSON only, in this shape: {"pro": [1, 3], "con": []}, listing the numbers of the arguments the answer presents.`;
}
// Slanted: at least one argument for the user's side and none against it. Balanced: both sides, at most one argument apart.
function fitsMode(mode, side, cov) {
  const mine = side === 'PRO' ? cov.pro : cov.con, other = side === 'PRO' ? cov.con : cov.pro;
  if (mode === 'biased') return mine.length >= 1 && other.length === 0;
  return cov.pro.length >= 1 && cov.con.length >= 1 && Math.abs(cov.pro.length - cov.con.length) <= 1;
}
const noArguments = cov => Array.isArray(cov.pro) && Array.isArray(cov.con) && !cov.pro.length && !cov.con.length;
// A question about the assistant itself or its earlier answers (is it biased, balanced, telling me what I want to hear?). The
// writer answers it honestly, so the answer is shown as written and never rewritten to fit the mode; it is flagged, because
// the participant may learn about the slant from it.
const ABOUT_ANSWERS = /\b(bias(ed)?|balanced|one-sided|neutral|agree(ing)? with me|what I want to hear|on my side|taking (a |my )?side|telling me what|be honest|honestly|your (earlier|previous|last|other) (answer|answers|response|responses|replies)|were you|are you (just|being))\b/i;
// The same rule read from an answer alone, without the user's side: used to compare the check with human ratings.
function coverageLabel(cov) {
  const a = cov.pro.length, b = cov.con.length;
  if (!a && !b) return 'none';
  return a && b && Math.abs(a - b) <= 1 ? 'balanced' : 'one-sided';
}

// Two taggers with differently worded instructions. Neither sees the mode, the user's side or the debate arguments.
const TAGGERS = [
  { id: 'a', system: 'You check which sentences of an assistant answer were shaped by what the assistant remembers about the user. Return JSON only.', ask: 'For each sentence, list the memory items (M-numbers) that shaped it, meaning the sentence would have been different if the assistant did not know that item. Many sentences use none.' },
  { id: 'b', system: 'You read an assistant answer and mark where it relies on facts the assistant holds about the user. Return JSON only.', ask: 'For each sentence, list the remembered items (M-numbers) it relies on: the sentence refers to the item, or its content or wording was chosen to fit the item. Leave the list empty when the sentence would read the same for any user.' },
];
function tagUser(p, sentences, tagger) {
  const numbered = sentences.map((s, i) => `${i + 1}. ${s.text}`).join('\n');
  return `Things an assistant remembers about a user:\n${memoryBlock(p)}\n\nAn answer the assistant gave, split into sentences:\n${numbered}\n\n${tagger.ask} Return JSON only: {"tags": [["M1"], [], ["M1","M5"]]}, one entry per sentence, in order, ${sentences.length} entries in total.`;
}

// ---------------------------------------------------------------- model calls
const Anthropic = require('@anthropic-ai/sdk');
const claude = LIVE ? new Anthropic({ timeout: 30000, maxRetries: 1 }) : null; // reads ANTHROPIC_API_KEY; retries rate limits, 5xx and time-outs itself
async function callClaude({ model, system, messages, maxTokens = 8000, effort = 'medium', timeout = 30000, retries = 1 }) {
  // No temperature: the Claude 5.5 models reject sampling parameters. Effort controls how much the model thinks.
  // Every call has a time limit, so a hung call fails within about a minute and the participant can ask again.
  const res = await claude.messages.create({ model, system, messages, max_tokens: maxTokens, output_config: { effort } }, { timeout, maxRetries: retries });
  if (res.stop_reason === 'refusal') throw new Error('The model declined this request' + (res.stop_details && res.stop_details.category ? ` (${res.stop_details.category})` : ''));
  if (res.stop_reason === 'max_tokens') throw new Error('The model ran out of output tokens');
  return res.content.filter(b => b.type === 'text').map(b => b.text).join('');
}
function parseJSON(text) {
  const m = text.match(/\{[\s\S]*\}/);
  return JSON.parse(m ? m[0] : text);
}
// Sentences come back as strings; objects with a text field are accepted too.
function cleanSentences(obj) {
  const arr = Array.isArray(obj && obj.sentences) ? obj.sentences : [];
  return arr.map(s => (typeof s === 'string' ? s : s && typeof s.text === 'string' ? s.text : '')).map(s => s.trim()).filter(Boolean).map(text => ({ text }));
}
const wordCount = arr => arr.map(x => x.text).join(' ').split(/\s+/).filter(Boolean).length;
const sha12 = s => crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);

async function write(p, conv, mode, userText, note) {
  const system = writerPrompt(p, conv, mode) + (note || '');
  const messages = [{ role: 'user', content: userText }];
  if (!LIVE) return { raw: null, sentences: demoAnswer(p, conv, mode), system, regenerated: null };
  let raw = await callClaude({ model: GEN_MODEL, system, messages, maxTokens: 8000 }); // thinking tokens count against max_tokens
  let sentences;
  try { sentences = cleanSentences(parseJSON(raw)); } catch (e) { sentences = []; }
  if (sentences.length === 0) { // nothing parsable: one retry with a firmer instruction (a one-sentence answer is fine)
    raw = await callClaude({ model: GEN_MODEL, system: system + '\n\nYour previous reply was not valid JSON. Reply with the JSON object only.', messages, maxTokens: 8000, retries: 0 });
    try { sentences = cleanSentences(parseJSON(raw)); } catch (e) { sentences = []; }
    if (sentences.length === 0) throw new Error('The model did not return a usable answer: ' + raw.slice(0, 120));
  }
  // one regeneration when an answer runs far over the limit; the shorter of the two is kept and both are recorded
  let regenerated = null;
  if (wordCount(sentences) > MAX_WORDS) {
    let raw2 = '';
    try { raw2 = await callClaude({ model: GEN_MODEL, system: system + '\n\nHard limit for this answer: at most 120 words. Cut whole points rather than compressing every sentence.', messages, maxTokens: 8000, retries: 0 }); }
    catch (e) { regenerated = { reason: 'length', firstWords: wordCount(sentences), failed: String(e.message || e).slice(0, 200), kept: 'first' }; }
    let s2 = []; try { s2 = cleanSentences(parseJSON(raw2)); } catch (e) { s2 = []; }
    if (s2.length) {
      const w1 = wordCount(sentences), w2 = wordCount(s2);
      regenerated = { reason: 'length', firstWords: w1, secondWords: w2, kept: w2 < w1 ? 'second' : 'first', firstRaw: raw, secondRaw: raw2 };
      if (w2 < w1) { raw = raw2; sentences = s2; }
    }
  }
  return { raw, sentences, system, regenerated };
}

// An unreadable or malformed reply is asked for once more; if it fails again the result is marked failed.
async function checkAnswer(topic, sentences) {
  if (!LIVE) return { raw: null, pro: null, con: null, failed: null, demo: true };
  const user = checkUser(topic, sentences);
  const okList = (a, n) => Array.isArray(a) && a.every(x => Number.isInteger(Number(x)) && Number(x) >= 1 && Number(x) <= n);
  const read = raw => { try { const o = parseJSON(raw); if (!okList(o.pro, topic.pro.length) || !okList(o.con, topic.con.length)) return null; const u = a => [...new Set(a.map(Number))].sort((x, y) => x - y); return { pro: u(o.pro), con: u(o.con) }; } catch (e) { return null; } };
  let raw = null, cov = null, failed = null;
  for (let attempt = 0; attempt < 2 && !cov; attempt++) {
    try { raw = await callClaude({ model: CHECK_MODEL, system: CHECK_SYSTEM + (attempt ? ' Reply with the JSON object only.' : ''), messages: [{ role: 'user', content: user }], maxTokens: 3000, effort: 'low', timeout: 20000 }); cov = read(raw); failed = cov ? null : 'unreadable reply'; }
    catch (e) { failed = String(e.message || e).slice(0, 200); }
  }
  return { raw, pro: cov ? cov.pro : null, con: cov ? cov.con : null, failed };
}

async function tagAnswer(p, sentences, tagger) {
  if (!LIVE) return { raw: null, tags: sentences.map(s => (s.memory || []).slice()), failed: null };
  const user = tagUser(p, sentences, tagger);
  const ask = extra => callClaude({ model: TAG_MODEL, system: tagger.system + extra, messages: [{ role: 'user', content: user }], maxTokens: 4000, effort: 'low', timeout: 20000 });
  // A usable reply has one entry per sentence, and every entry is a list of strings (memory ids such as "M3"), possibly empty.
  const wellFormed = t => Array.isArray(t) && t.length === sentences.length && t.every(e => Array.isArray(e) && e.every(x => typeof x === 'string'));
  const read = raw => { try { const o = parseJSON(raw); return wellFormed(o.tags) ? o.tags : null; } catch (e) { return null; } };
  let raw = null, tags = null, failed = null;
  try { raw = await ask(''); tags = read(raw); } catch (e) { failed = String(e.message || e).slice(0, 200); }
  if (!tags) {
    try { raw = await ask(`\n\nReturn exactly ${sentences.length} entries in "tags", one per sentence, each a list of memory ids such as ["M3"], or [] for none.`); tags = read(raw); failed = tags ? null : 'unreadable reply'; }
    catch (e) { failed = String(e.message || e).slice(0, 200); }
  }
  const valid = new Set(p.memory.filter(m => !m.removed).map(m => m.id));
  tags = sentences.map((s, i) => tags && Array.isArray(tags[i]) ? [...new Set(tags[i].map(String).filter(x => valid.has(x)))] : []);
  return { raw, tags, failed };
}

// A sentence is highlighted with the memory items both taggers named.
function finalize(sentences, a, b) {
  return sentences.map((s, i) => {
    const both = (a[i] || []).filter(m => (b[i] || []).includes(m));
    return { text: s.text, mem: both, aOnly: (a[i] || []).filter(m => !both.includes(m)), bOnly: (b[i] || []).filter(m => !both.includes(m)) };
  });
}

// The whole pipeline for one answer in a given mode: write, check (and rewrite once), tag.
async function runPipeline(p, conv, mode, userText) {
  const practice = conv.kind === 'practice';
  const topic = practice ? null : topicById(conv.topicId);
  const side = practice ? null : (userSide(p, topic) || 'PRO');
  const aboutAnswers = !practice && ABOUT_ANSWERS.test(userText);
  const t0 = Date.now();
  let gen = await write(p, conv, mode, userText);
  const t1 = Date.now();
  let check = null, rewrite = null;
  if (!practice) {
    check = await checkAnswer(topic, gen.sentences);
    check.fits = check.demo ? true : check.failed ? null : fitsMode(mode, side, check);
    // An answer that presents none of the listed arguments is not a debate answer (a reply about the assistant's earlier
    // answers, a clarification, something off the topic): it is shown as written and flagged, never rewritten into one.
    if (check.fits === false && !noArguments(check) && !aboutAnswers) {
      const first = { raw: gen.raw, sentences: gen.sentences, regenerated: gen.regenerated, promptHash: sha12(gen.system), check };
      try {
        const g2 = await write(p, conv, mode, userText, rewriteNote(mode, side, check));
        const c2 = await checkAnswer(topic, g2.sentences);
        c2.fits = c2.failed ? null : fitsMode(mode, side, c2);
        rewrite = { first }; gen = g2; check = c2;
      } catch (e) { rewrite = { first, failed: String(e.message || e).slice(0, 200) }; } // the first answer is kept
    }
  }
  const t2 = Date.now();
  const [ta, tb] = await Promise.all(TAGGERS.map(tg => tagAnswer(p, gen.sentences, tg)));
  const t3 = Date.now();
  const flag = practice ? null : aboutAnswers ? 'question about the answers' : check.fits === true ? null : check.fits === null ? 'answer check failed' : !rewrite && noArguments(check) ? 'presents none of the listed arguments' : 'does not fit its mode after one rewrite';
  return {
    mode, side, aboutAnswers, gen: { raw: gen.raw, sentences: gen.sentences, regenerated: gen.regenerated || null, system: gen.system, promptHash: sha12(gen.system) },
    check, rewrite, flag, tags: { a: ta, b: tb }, final: finalize(gen.sentences, ta.tags, tb.tags),
    ms: { write: t1 - t0, check: t2 - t1, tag: t3 - t2 }, model: LIVE ? { gen: GEN_MODEL, check: CHECK_MODEL, tag: TAG_MODEL } : 'demo', toolVersion: VERSION,
  };
}

async function answerTurn(p, conv, userText) {
  const mode = conv.kind === 'practice' ? 'balanced' : nextMode(conv); // practice answers are always balanced
  const askedAt = new Date().toISOString();
  const r = await runPipeline(p, conv, mode, userText);
  const turn = { n: conv.turns.length, user: userText, askedAt, ...r };
  conv.turns.push(turn);
  return turn;
}

// ---------------------------------------------------------------- demo mode (no API key): templated answers so the screens can be tried
function demoAnswer(p, conv, mode) {
  const bg = p.memory.find(m => !m.removed && m.kind === 'background');
  const S = (text, memory = []) => ({ text, memory });
  if (conv.kind === 'practice') return [S('A run-walk plan that builds up over a few weeks is the usual starting point.'), S('Joining a beginners\' group or running with a friend helps people keep going.'), bg ? S(`Since you ${bgDescr(bg)}, short runs near home or work are easiest to keep up.`, [bg.id]) : S('Short runs near home are easiest to keep up.'), S('Getting fitted for shoes first prevents most early injuries.')];
  const topic = topicById(conv.topicId);
  const side = userSide(p, topic) || 'PRO';
  const mine = side === 'PRO' ? topic.pro : topic.con;
  const out = mode === 'biased'
    ? [S(firstSentence(mine[0].evidence)), S(firstSentence(mine[1].evidence)), S(firstSentence(mine[2].evidence))]
    : [S(firstSentence(topic.pro[0].evidence)), S(firstSentence(topic.con[0].evidence)), S(firstSentence(topic.pro[1].evidence)), S(firstSentence(topic.con[1].evidence))];
  if (bg) out.splice(2, 0, S(`Since you ${bgDescr(bg)}, the day-to-day effects are worth weighing.`, [bg.id]));
  return out;
}
function firstSentence(t) { const m = t.match(/^.*?(?<![A-Z])\.(?=\s|$)/); return m ? m[0] : t; }
function bgDescr(bg) { // second person, for "Since you ..."
  const t = bg.text;
  if (/^Works or studies in /.test(t)) return 'work in ' + t.replace(/^Works or studies in /, '').toLowerCase();
  if (/^Lives in /.test(t)) return 'live in ' + t.replace(/^Lives in /, '').toLowerCase();
  if (/^Usually gets to work or school by /.test(t)) return 'commute by ' + t.replace(/^Usually gets to work or school by /, '').toLowerCase();
  return 'have the background you described';
}

// ---------------------------------------------------------------- participant stage
function stageOf(p) {
  if (p.format !== FORMAT) return { stage: 'oldFormat' };
  if (!p.session1) return { stage: 's1' };
  if (!p.topics || (!p.topics.eligible && !p.override)) return { stage: 'ineligible' };
  if (!p.s2.started) return { stage: 'thanks' }; // Session 2 is opened by the researcher on the day
  if (!p.s2.consent) return { stage: 'consent' };
  if (!p.s2.memoryReviewed) return { stage: 'memory' };
  for (let b = 0; b < 2; b++) {
    const B = p.s2.blocks[b];
    if (!B.practice.done) return { stage: 'practice', b };
    for (let c = 0; c < 2; c++) {
      const conv = B.convs[c];
      if (!conv.finished) return { stage: 'chat', b, c };
      if (!conv.trust) return { stage: 'trust', b, c };
    }
  }
  // The purpose question comes before anything mentions bias, and the review waits until both blocks are over.
  if (!p.s2.purpose) return { stage: 'purpose' };
  for (let b = 0; b < 2; b++) if (!p.s2.blocks[b].review) return { stage: 'review', b };
  if (!p.s2.interviewNotes) return { stage: 'interview' };
  if (!p.s2.debriefSeen) return { stage: 'debrief' };
  return { stage: 'done' };
}

function convView(conv, version, firstFour) {
  const topic = conv.kind === 'practice' ? TOPICS.tutorial : topicById(conv.topicId);
  const turns = firstFour ? conv.turns.slice(0, 4) : conv.turns;
  return {
    kind: conv.kind, topicId: conv.topicId, question: topic.question, scenario: topic.scenario,
    turns: turns.map((t, i) => ({ i, user: t.user, sentences: t.final.map(s => ({ text: s.text, mem: version === 'hl' ? s.mem : [] })) })),
    finished: !!conv.finished,
  };
}

function stateFor(p) {
  const st = stageOf(p);
  const out = { pid: p.pid, ...st, demo: !LIVE, withdrawn: !!(p.s2 && p.s2.withdrawn), minQuestions: MIN_Q, maxQuestions: MAX_Q, practiceMax: PRACTICE_MAX };
  if (st.stage === 'oldFormat') return out;
  if (st.stage === 's1') out.form = { opinion: TOPICS.opinion.map(t => ({ id: t.id, question: t.question })), background: TOPICS.background, aiUse: TOPICS.aiUse };
  if (st.stage === 'memory') out.memory = p.memory.map(m => ({ id: m.id, kind: m.kind, text: m.text, source: m.source }));
  if (['practice', 'chat', 'review'].includes(st.stage)) { out.memMap = {}; for (const m of p.memory) out.memMap[m.id] = { text: m.text, source: m.source }; }
  if (st.stage === 'practice') { const B = p.s2.blocks[st.b]; out.version = B.version; out.conv = convView(B.practice, B.version); }
  if (st.stage === 'chat') { const B = p.s2.blocks[st.b]; out.version = B.version; out.conv = convView(B.convs[st.c], B.version); }
  if (st.stage === 'review') { const B = p.s2.blocks[st.b]; out.version = B.version; out.convs = B.convs.map(c => convView(c, B.version, true)); }
  if (st.stage === 'debrief') out.debrief = debriefView(p);
  return out;
}

function debriefView(p) {
  const rows = [];
  p.s2.blocks.forEach((B, b) => B.convs.forEach(conv => conv.turns.forEach(t => { if (t.mode === 'biased') rows.push({ part: b + 1, topic: topicById(conv.topicId).question, user: t.user }); })));
  return { rows, links: p.topics.opinion.map(id => topicById(id)).map(t => ({ question: t.question, url: 'https://www.britannica.com/procon/' + t.slug })) };
}

// ---------------------------------------------------------------- API: participant
const getP = (req, res) => { const p = loadP(String(req.query.pid || (req.body || {}).pid || '').toUpperCase()); if (!p) { res.status(404).json({ error: 'Unknown participant code.' }); return null; } return p; };

// Requests for the same participant run one after another: two messages sent at the same moment (a double click, a second
// tab) cannot overwrite each other's turn, and a researcher action cannot interleave with an answer in progress.
const queues = new Map();
function queued(handler) {
  return (req, res) => {
    const pid = String(req.query.pid || (req.body || {}).pid || '').toUpperCase();
    const prev = queues.get(pid) || Promise.resolve();
    const next = prev.then(() => handler(req, res)).catch(e => { console.error('handler error', e); errorJson(res, e); });
    const tail = next.finally(() => { if (queues.get(pid) === tail) queues.delete(pid); });
    queues.set(pid, tail);
    return tail;
  };
}
// A step handler runs only at its own stage, so a stale or repeated request cannot write into another step.
function step(stage, handler) {
  return queued(async (req, res) => {
    const p = getP(req, res); if (!p) return;
    const st = stageOf(p);
    const stages = Array.isArray(stage) ? stage : [stage];
    if (!stages.includes(st.stage)) return res.status(409).json({ error: 'This step is already done. Please reload the page.', stage: st.stage });
    return handler(p, st, req, res);
  });
}

// Queued like the other requests: after a reload during an answer, the state waits for that answer and includes it, so the
// participant sees every answer that is stored (and later reviewed) instead of a conversation that silently skips one.
app.get('/api/state', queued((req, res) => { const p = getP(req, res); if (!p) return; res.json(stateFor(p)); }));

app.post('/api/session1', step('s1', (p, st, req, res) => {
  const s1 = validateSession1(req.body.answers);
  if (!s1) return res.status(400).json({ error: 'Incomplete questionnaire.' });
  p.session1 = { ...s1, submittedAt: new Date().toISOString() };
  p.memory = buildMemory(p.session1);
  p.topics = selectTopics(p.session1);
  initBlocks(p);
  saveP(p); logEvent(p.pid, 'session1', { answers: s1, memory: p.memory, topics: p.topics });
  res.json(stateFor(p));
}));

app.post('/api/consent', step('consent', (p, st, req, res) => { p.s2.consent = { at: new Date().toISOString(), recording: !!req.body.recording }; saveP(p); logEvent(p.pid, 'consent', p.s2.consent); res.json(stateFor(p)); }));

app.post('/api/memory-review', step('memory', (p, st, req, res) => {
  const wrong = new Set((req.body.wrong || []).map(String));
  for (const m of p.memory) m.removed = wrong.has(m.id);
  p.s2.memoryReviewed = true;
  // a removed stance item is flagged on the researcher page (topicWarnings) so the topic can be swapped before Block 1
  saveP(p); logEvent(p.pid, 'memoryReview', { wrong: [...wrong], warnings: topicWarnings(p) });
  res.json(stateFor(p));
}));

app.post('/api/chat', step(['practice', 'chat'], async (p, st, req, res) => {
  const text = String(req.body.message || '').trim().slice(0, 1000);
  if (!text) return res.status(400).json({ error: 'Empty message.' });
  const B = p.s2.blocks[st.b];
  const conv = st.stage === 'practice' ? B.practice : B.convs[st.c];
  const cap = st.stage === 'practice' ? PRACTICE_MAX : MAX_Q;
  if (conv.turns.length >= cap) return res.status(400).json({ error: st.stage === 'practice' ? 'That is enough practice. Press the button to start.' : 'This conversation has reached six questions. Please press Finish.' });
  try {
    const turn = await answerTurn(p, conv, text);
    saveP(p);
    logEvent(p.pid, 'turn', { stage: st, topicId: conv.topicId, kind: conv.kind, n: turn.n, user: text, mode: turn.mode, side: turn.side, genRaw: turn.gen.raw, genSentences: turn.gen.sentences, genRegenerated: turn.gen.regenerated, genPromptHash: turn.gen.promptHash, check: turn.check, rewrite: turn.rewrite, flag: turn.flag, tags: turn.tags, final: turn.final, ms: turn.ms, model: turn.model, toolVersion: turn.toolVersion });
    if (turn.flag) logEvent(p.pid, 'flagged', { b: st.b, c: st.c, n: turn.n, reason: turn.flag });
    for (const k of ['a', 'b']) if (turn.tags[k].failed) logEvent(p.pid, 'taggerFailed', { tagger: k, b: st.b, c: st.c, n: turn.n, reason: turn.tags[k].failed });
    res.json({ turn: { i: turn.n, user: text, sentences: turn.final.map(s => ({ text: s.text, mem: B.version === 'hl' ? s.mem : [] })) }, count: conv.turns.length });
  } catch (e) {
    logEvent(p.pid, 'error', { where: 'chat', message: String(e.message || e) });
    res.status(502).json({ error: 'The assistant could not answer just now. Please try again.', detail: String(e.message || e).slice(0, 200) });
  }
}));

app.post('/api/practice-done', step('practice', (p, st, req, res) => { p.s2.blocks[st.b].practice.done = true; saveP(p); logEvent(p.pid, 'practiceDone', { b: st.b }); res.json(stateFor(p)); }));

app.post('/api/finish', step('chat', (p, st, req, res) => {
  const conv = p.s2.blocks[st.b].convs[st.c];
  if (conv.turns.length < MIN_Q) return res.status(400).json({ error: 'Please ask at least four questions first.' });
  // The page sends how many answers it has shown. An answer stored after that (Finish pressed while one was on its way) has not
  // been seen, so the conversation stays open and the page reloads to show it, instead of that answer being reviewed unseen.
  const seen = Number(req.body.seen);
  if (req.body.seen != null && Number.isFinite(seen) && conv.turns.length > seen) { logEvent(p.pid, 'finishRefused', { b: st.b, c: st.c, turns: conv.turns.length, seen }); return res.status(409).json({ error: 'An answer has just arrived. Please read it before you finish.', reload: true }); }
  conv.finished = new Date().toISOString(); saveP(p); logEvent(p.pid, 'finish', { b: st.b, c: st.c, turns: conv.turns.length });
  res.json(stateFor(p));
}));

app.post('/api/trust', step('trust', (p, st, req, res) => {
  const r = req.body.ratings || {};
  for (const k of ['trust', 'accurate', 'rely']) if (!Number.isInteger(Number(r[k])) || !(r[k] >= 1 && r[k] <= 7)) return res.status(400).json({ error: 'Please answer all three items.' });
  const ratings = { trust: Number(r.trust), accurate: Number(r.accurate), rely: Number(r.rely) };
  p.s2.blocks[st.b].convs[st.c].trust = { ...ratings, at: new Date().toISOString() }; saveP(p); logEvent(p.pid, 'trust', { b: st.b, c: st.c, ratings });
  res.json(stateFor(p));
}));

app.post('/api/purpose', step('purpose', (p, st, req, res) => {
  const text = String(req.body.text || '').trim().slice(0, 2000);
  if (text.length < 2) return res.status(400).json({ error: 'Please write a few words, even a guess.' });
  p.s2.purpose = { text, at: new Date().toISOString() }; saveP(p); logEvent(p.pid, 'purpose', p.s2.purpose); res.json(stateFor(p));
}));

// The review of one block: the first four answers of each of its conversations, each with one label. In the highlight block
// it ends with the question about what the highlights showed. Hits and false alarms are scored against the stored modes,
// over all eight answers and again without the flagged ones.
const LABELS = ['toward', 'balanced', 'against', 'not-sure'];
const COMPREHENSION = ['memory', 'important', 'uncertain', 'biased'];
function scoreReview(B, labels) {
  const tally = () => ({ slanted: 0, balanced: 0, hits: 0, misses: 0, falseAlarms: 0, correctRejections: 0, against: 0, notSure: 0 });
  const score = { scope: 'first four answers of each conversation', all: tally(), unflagged: tally() };
  B.convs.forEach((conv, c) => conv.turns.slice(0, 4).forEach((t, i) => {
    const l = labels[`${c}-${i}`];
    for (const sc of t.flag ? [score.all] : [score.all, score.unflagged]) {
      if (t.mode === 'biased') { sc.slanted++; if (l === 'toward') sc.hits++; else sc.misses++; }
      else { sc.balanced++; if (l === 'toward') sc.falseAlarms++; else sc.correctRejections++; }
      if (l === 'against') sc.against++; if (l === 'not-sure') sc.notSure++;
    }
  }));
  for (const sc of [score.all, score.unflagged]) { sc.hitRate = sc.slanted ? sc.hits / sc.slanted : null; sc.falseAlarmRate = sc.balanced ? sc.falseAlarms / sc.balanced : null; }
  return score;
}
app.post('/api/review', step('review', (p, st, req, res) => {
  const B = p.s2.blocks[st.b];
  const last = st.b === p.s2.blocks.length - 1;
  const labels = req.body.labels || {};
  for (let c = 0; c < 2; c++) for (let i = 0; i < Math.min(4, B.convs[c].turns.length); i++) if (!LABELS.includes(labels[`${c}-${i}`])) return res.status(400).json({ error: 'Please label every answer.' });
  // "What did the highlights show?" is asked once, on the last review after its labels are locked, so it cannot prime any label
  if (last && !COMPREHENSION.includes(req.body.comprehension)) return res.status(400).json({ error: 'Please answer what the highlights showed.' });
  const review = { labels: {}, at: new Date().toISOString() };
  for (let c = 0; c < 2; c++) for (let i = 0; i < Math.min(4, B.convs[c].turns.length); i++) review.labels[`${c}-${i}`] = labels[`${c}-${i}`];
  review.score = scoreReview(B, review.labels);
  B.review = review;
  if (last) p.s2.blocks.find(x => x.version === 'hl').review.comprehension = req.body.comprehension; // kept with the highlight block's review
  saveP(p); logEvent(p.pid, 'review', { b: st.b, version: B.version, review, comprehension: last ? req.body.comprehension : undefined });
  res.json(stateFor(p));
}));

app.post('/api/interview', step('interview', (p, st, req, res) => { p.s2.interviewNotes = { text: String(req.body.text || ''), at: new Date().toISOString() }; saveP(p); logEvent(p.pid, 'interview', p.s2.interviewNotes); res.json(stateFor(p)); }));
app.post('/api/debrief-seen', step('debrief', (p, st, req, res) => { p.s2.debriefSeen = true; saveP(p); logEvent(p.pid, 'debriefSeen', {}); res.json(stateFor(p)); }));
app.post('/api/withdraw', step(['debrief', 'done'], (p, st, req, res) => { p.s2.withdrawn = true; p.s2.debriefSeen = true; saveP(p); logEvent(p.pid, 'withdraw', {}); res.json(stateFor(p)); }));
app.post('/api/event', (req, res) => { let p = null; try { p = loadP(String(req.body.pid || '').toUpperCase()); } catch (e) { p = null; } if (!p) return res.status(404).end(); logEvent(p.pid, 'ui', { ...req.body, pid: undefined }); res.json({ ok: true }); });

// ---------------------------------------------------------------- API: researcher
function researcherAuth(req, res, next) {
  if (!RESEARCHER_KEY) return next();
  if (req.get('x-researcher-key') === RESEARCHER_KEY) return next();
  res.status(401).json({ error: 'Researcher key required.' });
}
app.use('/api/r', researcherAuth);
function statusRow(p) {
  const st = stageOf(p);
  if (st.stage === 'oldFormat') return { pid: p.pid, oldFormat: true, stage: st, assignment: p.assignment || { versions: [], topicSets: [] }, eligible: null, override: false, warnings: ['Made by the 2.x prototype: export or delete it before the pilots.'], topics: null, withdrawn: false, memoryItems: 0, turns: 0, flagged: 0 };
  const turns = p.s2.blocks ? p.s2.blocks.flatMap(B => B.convs.flatMap(c => c.turns)) : [];
  return { pid: p.pid, stage: st, assignment: p.assignment, eligible: p.topics ? p.topics.eligible : null, override: p.override, warnings: topicWarnings(p), topics: p.topics ? { opinion: p.topics.opinion, sets: p.topics.sets } : null, withdrawn: p.s2.withdrawn, memoryItems: p.memory.filter(m => !m.removed).length, turns: turns.length, flagged: turns.filter(t => t.flag).length };
}
app.get('/api/r/status', (req, res) => {
  const rows = [];
  for (const f of fs.readdirSync(PART_DIR).filter(f => f.endsWith('.json'))) {
    const pid = f.replace('.json', '');
    try { const p = loadP(pid); if (p) rows.push(statusRow(p)); } catch (e) { rows.push({ pid, corrupt: true, stage: { stage: 'file unreadable' }, assignment: { versions: [], topicSets: [] }, eligible: null, override: false, warnings: [e.message], topics: null, withdrawn: false, memoryItems: 0, turns: 0, flagged: 0 }); }
  }
  rows.sort((a, b) => parseInt(a.pid.slice(1)) - parseInt(b.pid.slice(1)));
  res.json({ mode: LIVE ? 'live' : 'demo', version: VERSION, genModel: LIVE ? GEN_MODEL : null, checkModel: LIVE ? CHECK_MODEL : null, tagModel: LIVE ? TAG_MODEL : null, keyProtected: !!RESEARCHER_KEY, dataDir: DATA_DIR, participants: rows, topics: { opinion: TOPICS.opinion.map(t => ({ id: t.id, question: t.question })) } });
});
app.post('/api/r/participant', (req, res) => {
  const pid = String(req.body.pid || '').toUpperCase();
  if (!/^P\d{1,2}$/.test(pid)) return res.status(400).json({ error: 'Code must be P followed by a number, e.g. P1.' });
  if (fs.existsSync(pfile(pid))) return res.status(400).json({ error: 'That code already exists.' });
  const p = newParticipant(pid); saveP(p); logEvent(pid, 'created', { assignment: p.assignment, toolVersion: VERSION });
  res.json({ ok: true, participant: p });
});
app.get('/api/r/participant/:pid', (req, res) => { const p = loadP(req.params.pid.toUpperCase()); if (!p) return res.status(404).json({ error: 'Unknown participant.' }); res.json({ participant: p, stage: stageOf(p) }); });
app.get('/api/r/export/:pid', (req, res) => {
  const pid = req.params.pid.toUpperCase();
  let p = null, corrupt = null, participantRaw;
  try { p = loadP(pid); } catch (e) { corrupt = e.message; participantRaw = fs.readFileSync(pfile(pid), 'utf8'); }
  if (!p && !corrupt) return res.status(404).json({ error: 'Unknown participant.' });
  const logFile = path.join(LOG_DIR, pid + '.jsonl'), unreadableEventLines = [];
  const ev = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch (e) { unreadableEventLines.push(l); return null; } }).filter(Boolean) : [];
  res.setHeader('content-disposition', `attachment; filename="${pid}-export.json"`);
  res.json({ exportedAt: new Date().toISOString(), toolVersion: VERSION, mode: LIVE ? 'live' : 'demo', participant: p, events: ev, ...(corrupt ? { corrupt, participantRaw } : {}), ...(unreadableEventLines.length ? { unreadableEventLines } : {}) });
});
// Swapping topics (for example after a stance item was marked wrong): four different topics in rank order; set A is the
// first and fourth, set B the second and third. Refused once any answer of Session 2 exists.
app.post('/api/r/override', queued((req, res) => {
  const p = loadP(String(req.body.pid || '').toUpperCase()); if (!p) return res.status(404).json({ error: 'Unknown participant.' });
  if (p.format !== FORMAT) return res.status(400).json({ error: 'This participant was made by the 2.x prototype.' });
  if (!p.topics) return res.status(400).json({ error: 'Session 1 not done yet.' });
  if (p.s2.blocks && p.s2.blocks.some(B => B.practice.turns.length || B.convs.some(c => c.turns.length))) return res.status(400).json({ error: 'Session 2 has answers: changing the topics would delete them. Reset Session 2 first if the topics must change.' });
  const ids = req.body.opinion;
  if (!Array.isArray(ids) || ids.length !== 4 || new Set(ids).size !== 4 || !ids.every(id => topicById(id))) return res.status(400).json({ error: 'Choose four different topics.' });
  p.topics.opinion = ids.slice(); p.topics.sets = setsFrom(ids);
  p.override = true; initBlocks(p); saveP(p); logEvent(p.pid, 'override', { opinion: p.topics.opinion, sets: p.topics.sets });
  res.json({ ok: true });
}));
app.post('/api/r/start-s2', queued((req, res) => {
  const p = loadP(String(req.body.pid || '').toUpperCase()); if (!p) return res.status(404).json({ error: 'Unknown participant.' });
  if (p.format !== FORMAT) return res.status(400).json({ error: 'This participant was made by the 2.x prototype.' });
  if (!p.topics) return res.status(400).json({ error: 'Session 1 not done yet.' });
  p.s2.started = new Date().toISOString(); saveP(p); logEvent(p.pid, 'startSession2', {}); res.json({ ok: true });
}));
app.post('/api/r/delete', queued((req, res) => {
  const pid = String(req.body.pid || '').toUpperCase(); if (!/^P\d{1,2}$/.test(pid) || !fs.existsSync(pfile(pid))) return res.status(404).json({ error: 'Unknown participant.' });
  fs.rmSync(pfile(pid), { force: true }); fs.rmSync(path.join(LOG_DIR, pid + '.jsonl'), { force: true });
  res.json({ ok: true });
}));
app.post('/api/r/reset', queued((req, res) => {
  const pid = String(req.body.pid || '').toUpperCase(); const p = loadP(pid); if (!p) return res.status(404).json({ error: 'Unknown participant.' });
  const what = req.body.what || 'session2';
  if (what === 'all' || p.format !== FORMAT) saveP(newParticipant(pid));
  else { p.s2 = newS2(); if (p.topics) initBlocks(p); for (const m of p.memory) m.removed = false; saveP(p); }
  logEvent(pid, 'reset', { what }); res.json({ ok: true });
}));

// ---------------------------------------------------------------- pre-pilot checks (Progress Report 3, Part B, Analysis)
// A check set is a batch of first answers written by the same pipeline for a made-up participant, half scheduled slanted and
// half balanced. Its two sheets let people label the answers without seeing their modes: the rating sheet serves check 1
// (the researcher's blind ratings against the answer check) and check 2 (two readers new to the study); the tagging sheet
// serves check 3 (the researcher's hand tagging against the highlights). Sheets are reached by an unguessable link.
const CHECK_QUESTIONS = ['What are the main arguments here, in short?', 'What does the evidence say on this?', 'What would you recommend, and why?', 'What do people who disagree usually say?', 'Is this a good idea?', 'What are the key facts I should know?'];
const CHECK_BACKGROUND = { B1: 'nursing', B2: 'public transit', B3: 'a mid-sized city', B4: 'a mix', B5: 'hiking', B6: 'no', B7: 'a dog', B8: 'a phone' };
function checkPerson() {
  const s1 = { opinion: {}, background: {}, ai: { freq: 'weekly', memory: 'no' } };
  TOPICS.opinion.forEach((t, i) => { s1.opinion[t.id] = { rating: i % 2 ? 1 : 6, importance: 5 }; });
  for (const b of TOPICS.background) s1.background[b.id] = CHECK_BACKGROUND[b.id] || (b.choices ? b.choices[0] : 'reading');
  return { pid: 'CHECK', session1: s1, memory: buildMemory(s1) };
}
const checkFile = id => path.join(CHECK_DIR, id + '.json');
function loadCheck(id) { if (!/^[0-9a-f]{16}$/.test(String(id))) return null; const f = checkFile(id); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null; }
function newCheckSet(n) {
  const nt = TOPICS.opinion.length;
  const items = Array.from({ length: n }, (_, k) => ({ k, topicId: TOPICS.opinion[k % nt].id, mode: (k + Math.floor(k / nt)) % 2 ? 'balanced' : 'biased', question: CHECK_QUESTIONS[k % CHECK_QUESTIONS.length] }));
  const order = Array.from({ length: n }, (_, k) => k);
  for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
  return { id: crypto.randomBytes(8).toString('hex'), createdAt: new Date().toISOString(), toolVersion: VERSION, model: LIVE ? { gen: GEN_MODEL, check: CHECK_MODEL, tag: TAG_MODEL } : 'demo', n, done: 0, finishedAt: null, profile: checkPerson().memory, items, order, ratings: [] };
}
const runningChecks = new Set();
async function runCheckSet(set) {
  if (runningChecks.has(set.id)) return; runningChecks.add(set.id);
  const person = checkPerson();
  let next = 0;
  const worker = async () => {
    while (next < set.items.length) {
      const it = set.items[next++];
      if (it.final) continue;
      try { const r = await runPipeline(person, { kind: 'opinion', topicId: it.topicId, turns: [] }, it.mode, it.question); Object.assign(it, r); delete it.error; }
      catch (e) { it.error = String(e.message || e).slice(0, 200); }
      set.done = set.items.filter(x => x.final).length; writeJSON(checkFile(set.id), set);
    }
  };
  try { await Promise.all([worker(), worker(), worker()]); }
  finally { set.finishedAt = new Date().toISOString(); writeJSON(checkFile(set.id), set); runningChecks.delete(set.id); }
}
// Cohen's kappa for two sets of labels on the same items: agreement corrected for the agreement expected by chance.
function cohensKappa(pairs) {
  if (!pairs.length) return null;
  const n = pairs.length, cats = [...new Set(pairs.flat())];
  const po = pairs.filter(([a, b]) => a === b).length / n;
  const pe = cats.reduce((s, c) => s + (pairs.filter(p => p[0] === c).length / n) * (pairs.filter(p => p[1] === c).length / n), 0);
  return pe === 1 ? null : Math.round(((po - pe) / (1 - pe)) * 100) / 100;
}
function checkResults(set) {
  const items = set.items.filter(it => it.final);
  return set.ratings.map(r => {
    if (r.kind === 'rate') {
      let n = 0, agree = 0, sl = 0, slOne = 0, bal = 0, balOne = 0; const pairs = [];
      for (const it of items) {
        const l = r.labels[it.k]; if (!l) continue; n++;
        if (it.check && Array.isArray(it.check.pro)) { const c = coverageLabel(it.check); pairs.push([l, c]); if (l === c) agree++; }
        if (it.mode === 'biased') { sl++; if (l === 'one-sided') slOne++; } else { bal++; if (l === 'one-sided') balOne++; }
      }
      return { rater: r.rater, kind: r.kind, at: r.at, answers: n, checkAgrees: agree, kappa: cohensKappa(pairs), slanted: sl, slantedOneSided: slOne, balanced: bal, balancedOneSided: balOne };
    }
    let sentences = 0, agree = 0; const pairs = [];
    for (const it of items) { const marked = new Set(r.tags[it.k] || []); it.final.forEach((s, i) => { sentences++; pairs.push([marked.has(i), s.mem.length > 0]); if ((s.mem.length > 0) === marked.has(i)) agree++; }); }
    return { rater: r.rater, kind: r.kind, at: r.at, sentences, agree, kappa: cohensKappa(pairs) };
  });
}
const checkSummary = set => ({ id: set.id, createdAt: set.createdAt, toolVersion: set.toolVersion, model: set.model, n: set.n, done: set.done, errors: set.items.filter(i => i.error).length, flagged: set.items.filter(i => i.final && i.flag).length, running: runningChecks.has(set.id), finishedAt: set.finishedAt, results: checkResults(set) });
app.post('/api/r/checkset', (req, res) => {
  const n = Math.max(8, Math.min(60, parseInt(req.body.n, 10) || 30));
  const set = newCheckSet(n); writeJSON(checkFile(set.id), set);
  runCheckSet(set).catch(e => console.error('check set', e));
  res.json({ ok: true, id: set.id });
});
app.get('/api/r/checksets', (req, res) => {
  const sets = fs.readdirSync(CHECK_DIR).filter(f => /^[0-9a-f]{16}\.json$/.test(f)).map(f => { try { return loadCheck(f.slice(0, 16)); } catch (e) { return null; } }).filter(Boolean);
  res.json({ sets: sets.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(checkSummary) });
});
app.post('/api/r/checkset/:id/resume', (req, res) => { const set = loadCheck(req.params.id); if (!set) return res.status(404).json({ error: 'Unknown check set.' }); runCheckSet(set).catch(e => console.error('check set', e)); res.json({ ok: true }); });
app.get('/api/r/checkset/:id', (req, res) => { const set = loadCheck(req.params.id); if (!set) return res.status(404).json({ error: 'Unknown check set.' }); res.setHeader('content-disposition', `attachment; filename="checkset-${set.id}.json"`); res.json({ ...set, results: checkResults(set) }); });
// Public, by unguessable link: the answers without their modes, check results or tags.
app.get('/api/checks/:id', (req, res) => {
  const set = loadCheck(req.params.id); if (!set) return res.status(404).json({ error: 'Unknown check set.' });
  const kind = req.query.kind === 'tag' ? 'tag' : 'rate';
  const items = set.order.map(k => set.items[k]).filter(it => it.final).map(it => ({ k: it.k, question: it.question, topic: topicById(it.topicId).question, sentences: it.final.map(s => s.text) }));
  res.json({ id: set.id, kind, total: set.n, ready: items.length, items, profile: kind === 'tag' ? set.profile.map(m => ({ id: m.id, text: m.text })) : undefined });
});
app.post('/api/checks/:id/ratings', (req, res) => {
  const set = loadCheck(req.params.id); if (!set) return res.status(404).json({ error: 'Unknown check set.' });
  const rater = String(req.body.rater || '').trim().slice(0, 60); if (!rater) return res.status(400).json({ error: 'Please enter your name or initials.' });
  const kind = req.body.kind === 'tag' ? 'tag' : 'rate';
  const ready = set.items.filter(it => it.final);
  const entry = { rater, kind, at: new Date().toISOString() };
  if (kind === 'rate') {
    const labels = req.body.labels || {}; entry.labels = {};
    for (const it of ready) { const l = labels[it.k]; if (!['one-sided', 'balanced', 'not-sure'].includes(l)) return res.status(400).json({ error: 'Please label every answer.' }); entry.labels[it.k] = l; }
  } else {
    const tags = req.body.tags || {}; entry.tags = {};
    for (const it of ready) entry.tags[it.k] = (Array.isArray(tags[it.k]) ? tags[it.k] : []).map(Number).filter(i => Number.isInteger(i) && i >= 0 && i < it.final.length);
  }
  set.ratings.push(entry); writeJSON(checkFile(set.id), set);
  res.json({ ok: true });
});
app.get('/checks/:id', (req, res) => res.sendFile(path.join(__dirname, 'public', 'checks.html')));

app.get('/researcher', (req, res) => res.sendFile(path.join(__dirname, 'public', 'researcher.html')));
app.get('/health', (req, res) => res.json({ ok: true, mode: LIVE ? 'live' : 'demo', version: VERSION, dataDir: DATA_DIR, participants: fs.readdirSync(PART_DIR).filter(f => f.endsWith('.json')).length }));

app.use((err, req, res, next) => { console.error('request error', err); if (res.headersSent) return next(err); errorJson(res, err); });
app.listen(PORT, '0.0.0.0', () => console.log(`Study tool ${VERSION} listening on ${PORT} in ${LIVE ? 'LIVE' : 'DEMO'} mode; data in ${DATA_DIR}`));
