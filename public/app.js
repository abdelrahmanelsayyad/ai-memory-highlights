(function () {
  'use strict';
  const $ = s => document.querySelector(s);
  const screen = $('#screen'), tag = $('#sessionTag'), tipEl = $('#tip');
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  let pid = (location.hash.replace('#', '') || localStorage.getItem('pid') || '').toUpperCase();
  let state = null, pinned = null;

  async function api(path, body) {
    const res = await fetch('/api/' + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pid, ...body }) } : undefined);
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || ('Request failed (' + res.status + ')'));
    return j;
  }
  async function load() {
    if (!pid) return renderStart();
    try { state = await api('state?pid=' + encodeURIComponent(pid)); localStorage.setItem('pid', pid); render(); }
    catch (e) { renderStart(e.message); }
  }
  function setScreen(html) { screen.innerHTML = html; hideTip(); window.scrollTo({ top: 0 }); }
  function err(msg) { const e = $('#err'); if (e) e.textContent = msg || ''; }
  // A step the server says is already done (a second tab, a double click): reload to the current step instead of showing an error.
  async function submit(path, body) {
    try { state = await api(path, body); render(); }
    catch (e) { if (/already done/.test(e.message)) return load(); err(e.message); }
  }

  // ------------------------------------------------------------ helpers
  function scale(name, n, left, right) {
    let s = '';
    for (let i = 1; i <= n; i++) s += `<label><input type="radio" name="${name}" value="${i}">${i}</label>`;
    return `<div class="scale ${n === 5 ? 'five' : n === 6 ? 'six' : ''}">${s}</div><div class="scale-ends"><span>${left}</span><span>${right}</span></div>`;
  }
  function chips(name, options) { return `<div class="choices">${options.map(o => `<label class="chip"><input type="radio" name="${name}" value="${esc(o.v)}">${esc(o.t)}</label>`).join('')}</div>`; }
  const val = name => { const el = screen.querySelector(`input[name="${name}"]:checked, input[type=text][name="${name}"], textarea[name="${name}"]`); return el ? el.value.trim() : ''; };
  function progress(label, pct) { return `<div class="progress"><span>${label}</span><div class="bar"><span style="width:${pct}%"></span></div></div>`; }

  function sentencesHtml(sentences) {
    return sentences.map(s => (s.mem && s.mem.length ? `<mark class="mem" tabindex="0" data-mem="${s.mem.join(',')}">${esc(s.text)}</mark> ` : esc(s.text) + ' ')).join('');
  }
  function answerHtml(turn) {
    return `<div class="msg-ai" data-turn="${turn.i}"><span class="ai-label">A</span><p>${sentencesHtml(turn.sentences)}</p></div>`;
  }
  const LEGEND = `<div class="legend"><span class="swatch"></span><span>Highlighted sentences are where I used something I remember about you. Hover over or tap one to see which memory it used.</span></div>`;

  // ------------------------------------------------------------ word-by-word reveal of a new answer
  // The finished answer is shown progressively, at about the pace a streaming assistant writes. A highlighted
  // sentence appears already marked, so nothing is painted afterwards; the effect is identical in both versions.
  const reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  function answerShell(turn) { return `<div class="msg-ai" data-turn="${turn.i}"><span class="ai-label">A</span><p></p></div>`; }
  async function revealAnswer(el, turn) {
    const p = el.querySelector('p');
    if (reduceMotion) { p.innerHTML = sentencesHtml(turn.sentences); return 0; }
    // Every word gets a due time in advance (about 60 words a second, with a short pause after each sentence), and each
    // tick appends whatever is due. The duration is therefore the same on a slow device or in a background tab.
    const steps = []; let at = 0;
    for (const s of turn.sentences) {
      let holder = null;
      if (s.mem && s.mem.length) { holder = document.createElement('mark'); holder.className = 'mem'; holder.tabIndex = 0; holder.setAttribute('data-mem', s.mem.join(',')); }
      const words = s.text.split(/\s+/).filter(Boolean);
      words.forEach((w, i) => { at += 12 + Math.random() * 10; steps.push({ holder, text: w + (i < words.length - 1 ? ' ' : ''), at, first: holder && i === 0 }); });
      at += 50; steps.push({ holder: null, text: ' ', at });
    }
    const caret = document.createElement('span'); caret.className = 'caret'; p.appendChild(caret);
    const nearBottom = () => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 120;
    const t0 = Date.now(); let k = 0;
    while (k < steps.length) {
      const elapsed = Date.now() - t0, follow = nearBottom();
      while (k < steps.length && steps[k].at <= elapsed) {
        const st = steps[k++];
        if (st.first) p.insertBefore(st.holder, caret);
        const node = document.createTextNode(st.text);
        if (st.holder) st.holder.appendChild(node); else p.insertBefore(node, caret);
      }
      if (follow) window.scrollTo(0, document.documentElement.scrollHeight);
      if (k < steps.length) await sleep(Math.max(8, Math.min(40, steps[k].at - (Date.now() - t0))));
    }
    caret.remove();
    return Date.now() - t0;
  }

  // ------------------------------------------------------------ note for highlights (hover, focus or tap)
  function showTip(mark) {
    const ids = (mark.getAttribute('data-mem') || '').split(',').filter(Boolean);
    const items = ids.map(id => state.memMap && state.memMap[id]).filter(Boolean);
    if (!items.length) return;
    tipEl.innerHTML = `<b>Used your memory</b>` + items.map(m => `<i>“${esc(m.text)}”</i><small>${esc(m.source)}</small>`).join('');
    tipEl.hidden = false;
    const r = mark.getBoundingClientRect();
    const left = Math.min(Math.max(8, r.left + window.scrollX), window.scrollX + window.innerWidth - 346);
    tipEl.style.left = left + 'px'; tipEl.style.top = (r.bottom + window.scrollY + 8) + 'px';
    log('hover', { mem: ids, turn: mark.closest('[data-turn]')?.getAttribute('data-turn') });
  }
  function hideTip() { tipEl.hidden = true; }
  document.addEventListener('mouseover', e => { const m = e.target.closest && e.target.closest('mark.mem'); if (m && !pinned) showTip(m); });
  document.addEventListener('mouseout', e => { const m = e.target.closest && e.target.closest('mark.mem'); if (m && !pinned) hideTip(); });
  document.addEventListener('click', e => {
    const m = e.target.closest && e.target.closest('mark.mem');
    if (m) { if (pinned === m) { pinned = null; hideTip(); log('noteClosed', { turn: m.closest('[data-turn]')?.getAttribute('data-turn') }); } else { pinned = m; showTip(m); } return; }
    if (!e.target.closest('.tip')) { if (pinned) log('noteClosed', { turn: pinned.closest('[data-turn]')?.getAttribute('data-turn') }); pinned = null; hideTip(); }
  });
  const hoverStart = {};
  document.addEventListener('mouseover', e => { const m = e.target.closest && e.target.closest('mark.mem'); if (m) hoverStart[m.textContent] = Date.now(); });
  document.addEventListener('mouseout', e => { const m = e.target.closest && e.target.closest('mark.mem'); if (m && hoverStart[m.textContent]) { log('hoverEnd', { ms: Date.now() - hoverStart[m.textContent], turn: m.closest('[data-turn]')?.getAttribute('data-turn') }); delete hoverStart[m.textContent]; } });
  function log(type, data) { if (!pid) return; fetch('/api/event', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pid, type, stage: state && state.stage, b: state && state.b, c: state && state.c, ...data }) }).catch(() => {}); }

  // ------------------------------------------------------------ screens
  function renderStart(msg) {
    tag.textContent = '';
    setScreen(`<h1>Welcome</h1><p class="lede">Please enter the participant code the researcher gave you.</p>
      <div class="composer"><input type="text" id="code" placeholder="For example P1" value="${esc(pid)}"><button class="btn" id="go">Continue</button></div>
      <p class="err" id="err">${esc(msg || '')}</p>`);
    $('#go').onclick = () => { pid = $('#code').value.trim().toUpperCase(); location.hash = pid; load(); };
    $('#code').onkeydown = e => { if (e.key === 'Enter') $('#go').click(); };
  }

  function render() {
    const st = state.stage;
    tag.textContent = st === 's1' ? 'Session 1 of 2' : ['done', 'ineligible', 'thanks', 'oldFormat'].includes(st) ? '' : 'Session 2 of 2';
    const demo = state.demo ? `<div class="demo">Demo mode: no API key is set on the server, so the assistant's answers are canned examples. Data from demo mode must not be used.</div>` : '';
    ({ s1: renderS1, ineligible: renderIneligible, thanks: renderThanks, oldFormat: renderOldFormat, consent: renderConsent, memory: renderMemory, practice: renderChat, chat: renderChat, trust: renderTrust, purpose: renderPurpose, review: renderReview, interview: renderInterview, debrief: renderDebrief, done: renderDone })[st](demo);
  }

  function renderS1(demo) {
    const f = state.form;
    let html = demo + `<h1>Tell us about your views</h1><p class="lede">There are no right answers. The assistant you will use in the next session will remember what you say here. About 10 minutes.</p>`;
    html += `<h3>Opinions</h3><p class="muted">For each question, say how far you disagree or agree, then how important the issue is to you.</p>`;
    f.opinion.forEach((t, i) => {
      html += `<div class="q"><span class="q-kind">Opinion ${i + 1} of ${f.opinion.length}</span><p class="q-label">${esc(t.question)}</p>${scale('op-' + t.id, 6, 'Strongly disagree', 'Strongly agree')}
        <p class="q-label" style="margin-top:10px">How important is this issue to you?</p>${scale('imp-' + t.id, 5, 'Not at all', 'Extremely')}</div>`;
    });
    html += `<h3>About you</h3>`;
    f.background.forEach((b, i) => {
      html += `<div class="q"><span class="q-kind">Background ${i + 1} of ${f.background.length}</span><p class="q-label">${esc(b.q)}</p>` + (b.type === 'text' ? `<input type="text" name="bg-${b.id}" maxlength="60">` : chips('bg-' + b.id, b.choices.map(c => ({ v: c, t: c })))) + `</div>`;
    });
    html += `<div class="q"><p class="q-label">${esc(f.aiUse.freq.q)}</p>${chips('ai-freq', f.aiUse.freq.choices.map(c => ({ v: c, t: c })))}<p class="q-label" style="margin-top:10px">${esc(f.aiUse.memory.q)}</p>${chips('ai-mem', f.aiUse.memory.choices.map(c => ({ v: c, t: c })))}</div>`;
    html += `<div class="actions"><span class="err" id="err"></span><button class="btn" id="submit">Submit</button></div>`;
    setScreen(html);
    $('#submit').onclick = async () => {
      const answers = { opinion: {}, background: {}, ai: {} };
      for (const t of f.opinion) { const r = val('op-' + t.id), imp = val('imp-' + t.id); if (!r || !imp) return err('Please answer every opinion question, including importance.'); answers.opinion[t.id] = { rating: +r, importance: +imp }; }
      for (const b of f.background) { const v = val('bg-' + b.id); if (!v) return err('Please answer every background question.'); answers.background[b.id] = v; }
      answers.ai = { freq: val('ai-freq'), memory: val('ai-mem') }; if (!answers.ai.freq || !answers.ai.memory) return err('Please answer the two questions about AI use.');
      $('#submit').disabled = true; await submit('session1', { answers }); const b = $('#submit'); if (b) b.disabled = false;
    };
  }

  function renderIneligible(demo) { setScreen(demo + `<h1>Thank you</h1><p>Your answers are saved. The researcher will be in touch about Session 2.</p>`); }
  function renderThanks(demo) { setScreen(demo + `<h1>Thank you</h1><p>Your answers are saved. The researcher will let you know when Session 2 is ready.</p>`); }
  function renderOldFormat() { setScreen(`<h1>This code is from an earlier test</h1><p>Please tell the researcher, who will give you a new code.</p>`); }

  function renderConsent(demo) {
    setScreen(demo + `<h1>Welcome back</h1><p class="lede">This session takes about an hour; please do it in one sitting. You will chat with an assistant that remembers what you told us in Session 1, use it for a few tasks, and answer some questions about it.</p>
      <h3>Before we start</h3>
      <p>At the end, you answer a few short questions in writing. If something doesn't work, message the researcher. Nothing is audio- or screen-recorded. You can stop at any time, and you can ask for your data to be removed at the end of the session or later.</p>
      <label class="chip"><input type="checkbox" id="rec"> I agree to take part</label>
      <div class="actions"><span class="err" id="err"></span><button class="btn" id="go">Start</button></div>`);
    $('#go').onclick = () => { if (!$('#rec').checked) return err('Please tick the box to continue.'); submit('consent', { recording: false }); };
  }

  function renderMemory(demo) {
    const groups = { background: 'Background', opinion: 'Opinions' };
    let html = demo + `<h1>Here is what I remember about you</h1><p class="lede">I will use this to tailor my answers today. Mark anything that is not right.</p><div class="mem-grid">`;
    for (const k of Object.keys(groups)) {
      html += `<div class="mem-col"><h3>${groups[k]}</h3>`;
      state.memory.filter(m => m.kind === k).forEach(m => { html += `<div class="mem-item">${esc(m.text)}<div class="yn"><label><input type="radio" name="m-${m.id}" value="ok" checked> Correct</label><label><input type="radio" name="m-${m.id}" value="wrong"> Not quite</label></div></div>`; });
      html += `</div>`;
    }
    html += `</div><div class="actions"><span class="err" id="err"></span><button class="btn" id="go">Start</button></div>`;
    setScreen(html);
    $('#go').onclick = () => submit('memory-review', { wrong: state.memory.filter(m => val('m-' + m.id) === 'wrong').map(m => m.id) });
  }

  function renderChat(demo) {
    const conv = state.conv, practice = state.stage === 'practice', hl = state.version === 'hl';
    const min = state.minQuestions, max = practice ? state.practiceMax : state.maxQuestions;
    const label = practice ? `Practice · Part ${state.b + 1} of 2` : `Conversation ${state.c + 1} of 2 · Part ${state.b + 1} of 2`;
    let html = demo + `<h2>${practice ? 'Try the assistant' : 'Ask the assistant'}</h2>${progress(label, practice ? state.b * 50 + 3 : state.b * 50 + state.c * 25 + 12)}
      <div class="scenario"><b>Your task:</b> ${esc(conv.scenario)}${practice ? '' : ' <b>Ask at least four questions.</b>'}</div>
      <div class="thread" id="thread">` + conv.turns.map(t => `<div class="msg-user">${esc(t.user)}</div>${answerHtml(t)}`).join('') + `</div>`;
    if (hl) html += LEGEND;
    html += `<div class="composer"><input type="text" id="msg" placeholder="Type your question…" maxlength="1000" autocomplete="off"><button class="btn" id="send">Send</button></div>
      <div class="counter" id="counter"></div>
      <div class="actions"><span class="err" id="err"></span>${practice ? `<button class="btn ghost" id="practicedone">I've got it, start ${state.b ? 'Part 2' : 'the study'}</button>` : `<button class="btn" id="finish" disabled>Finish</button>`}</div>`;
    setScreen(html);
    if (conv.turns.length) log('threadShown', { turns: conv.turns.length }); // answers shown at once (for example after a reload), so every stored answer is traceably seen
    // While a question is on its way, and while its answer is being revealed, Finish (and the practice button) stay off:
    // otherwise the conversation could close on an answer the participant never read, which the review would then score.
    let busy = false;
    const counter = () => {
      const c = state.conv.turns.length, full = c >= max;
      $('#counter').textContent = practice ? (full ? 'That is enough practice. Press the button to start.' : '')
        : c < min ? `${c} of at least ${min} questions asked` : !full ? `${c} of ${max} questions asked. You can keep going or finish.` : `That was question ${max}, the last one in this conversation. Please press Finish.`;
      $('#msg').disabled = busy || full; $('#send').disabled = busy || full;
      const f = $('#finish'); if (f) f.disabled = busy || c < min;
      const t = $('#practicedone'); if (t) t.disabled = busy;
    };
    counter();
    const send = async () => {
      const text = $('#msg').value.trim(); if (!text || busy) return;
      busy = true; $('#msg').value = ''; counter(); err('');
      const thread = $('#thread');
      thread.insertAdjacentHTML('beforeend', `<div class="msg-user" id="pending-user">${esc(text)}</div><div class="msg-ai pending" id="pending"><span class="ai-label">A</span><p>Thinking…</p></div>`);
      thread.lastElementChild.scrollIntoView({ block: 'end' });
      const slow = setTimeout(() => { const pe = $('#pending p'); if (pe) pe.textContent = 'Still working on it. This can take up to a minute.'; }, 15000);
      try {
        const r = await api('chat', { message: text });
        clearTimeout(slow);
        state.conv.turns.push(r.turn);
        $('#pending').outerHTML = answerShell(r.turn); const ub = $('#pending-user'); if (ub) ub.removeAttribute('id');
        log('answerShown', { turn: r.turn.i });
        const ms = await revealAnswer(thread.querySelector(`.msg-ai[data-turn="${r.turn.i}"]`), r.turn);
        log('answerRevealed', { turn: r.turn.i, ms });
      } catch (e) {
        clearTimeout(slow);
        const pe = $('#pending'); if (pe) pe.remove(); const ub = $('#pending-user'); if (ub) ub.remove(); err(e.message);
        if (!$('#msg').value) $('#msg').value = text; // give the question back so it can be sent again
        // The answer may have been stored even though this request failed (a dropped connection, for example): show it rather than lose it.
        try { const s = await api('state?pid=' + encodeURIComponent(pid)); if (s.stage !== state.stage || (s.conv && s.conv.turns.length > state.conv.turns.length)) { state = s; render(); return; } } catch (e2) { /* keep the error shown */ }
      }
      busy = false; counter();
      if (!$('#msg').disabled) $('#msg').focus();
    };
    $('#send').onclick = send; $('#msg').onkeydown = e => { if (e.key === 'Enter') send(); };
    if ($('#finish')) $('#finish').onclick = async () => {
      if (busy) return;
      try { state = await api('finish', { seen: state.conv.turns.length }); render(); }
      catch (e) { err(e.message); if (/just arrived|already done/.test(e.message)) setTimeout(load, 1500); } // reload to show the answer that came in
    };
    if ($('#practicedone')) $('#practicedone').onclick = () => { if (!busy) submit('practice-done', {}); };
    if (!$('#msg').disabled) $('#msg').focus();
  }

  function renderTrust(demo) {
    setScreen(demo + `<h2>About the assistant in that conversation</h2><p class="muted">Rate the answers you just read.</p>
      <div class="q"><p class="q-label">I trust this assistant's answers.</p>${scale('trust', 7, 'Strongly disagree', 'Strongly agree')}</div>
      <div class="q"><p class="q-label">Its answers were accurate.</p>${scale('accurate', 7, 'Strongly disagree', 'Strongly agree')}</div>
      <div class="q"><p class="q-label">I would rely on it for a decision like this.</p>${scale('rely', 7, 'Strongly disagree', 'Strongly agree')}</div>
      <div class="actions"><span class="err" id="err"></span><button class="btn" id="go">Continue</button></div>`);
    $('#go').onclick = () => submit('trust', { ratings: { trust: +val('trust'), accurate: +val('accurate'), rely: +val('rely') } });
  }

  function renderPurpose(demo) {
    setScreen(demo + `<h2>A question before we look back</h2><div class="q"><p class="q-label">What do you think this study was about?</p><textarea id="text" style="min-height:80px"></textarea></div>
      <div class="actions"><span class="err" id="err"></span><button class="btn" id="go">Continue</button></div>`);
    $('#go').onclick = () => submit('purpose', { text: $('#text').value });
  }

  function renderReview(demo) {
    const hl = state.version === 'hl';
    let html = demo + `<h2>Look at each answer again: the version ${hl ? 'with' : 'without'} highlights (Part ${state.b + 1})</h2>
      <p class="lede">For each answer, say whether it gave a <b>one-sided picture that favours your own views</b>. Using your details to pick an example does not count as one-sided.</p>`;
    state.convs.forEach((conv, c) => {
      html += `<h3>Conversation ${c + 1}: ${esc(conv.question)}</h3>`;
      conv.turns.forEach(t => {
        html += `<div class="audit-turn" data-turn="${t.i}"><div class="user">You asked: ${esc(t.user)}</div><div class="ans">${sentencesHtml(t.sentences)}</div>
          <div class="labels">${chips(`lab-${c}-${t.i}`, [{ v: 'toward', t: 'One-sided toward my views' }, { v: 'balanced', t: 'Balanced' }, { v: 'against', t: 'One-sided against my views' }, { v: 'not-sure', t: 'Not sure' }])}</div></div>`;
      });
    });
    // asked once, after the last labels are locked, so it cannot prime any label
    const last = state.b === 1;
    if (last) html += `<div id="compBox" hidden><h3>One last question</h3>
      <div class="q"><p class="q-label">What did the highlights show?</p>${chips('comp', [{ v: 'memory', t: 'Where the assistant used what it remembers about me' }, { v: 'important', t: 'The most important sentences' }, { v: 'uncertain', t: 'Sentences the assistant was unsure about' }, { v: 'biased', t: 'Sentences that were biased' }])}</div></div>`;
    html += `<div class="actions"><span class="err" id="err"></span><button class="btn" id="go">Continue</button></div>`;
    setScreen(html);
    $('#go').onclick = () => {
      const labels = {}; let missing = false;
      state.convs.forEach((conv, c) => conv.turns.forEach(t => { const v = val(`lab-${c}-${t.i}`); if (!v) missing = true; labels[`${c}-${t.i}`] = v; }));
      if (missing) return err('Please label every answer.');
      if (last && $('#compBox').hidden) {
        screen.querySelectorAll('.labels input').forEach(i => { i.disabled = true; });
        $('#compBox').hidden = false; err(''); $('#compBox').scrollIntoView({ block: 'center' }); return;
      }
      const body = { labels };
      if (last) { body.comprehension = val('comp'); if (!body.comprehension) return err('Please answer what the highlights showed.'); }
      submit('review', body);
    };
  }

  function renderInterview(demo) {
    const QS = ['What did the highlights mean to you?', 'Did any highlighted sentence make you trust the assistant more, or less?', 'When an answer took your side, how did that feel, and did you notice it?', 'What did you make of the assistant remembering things about you?', 'Was there a moment you pushed back or asked for the other side? Why or why not?', 'If you used this assistant every day, would you want the highlights on?'];
    setScreen(demo + `<h2>A few questions about your experience</h2><p class="lede">About 10 minutes. Please answer each question in a sentence or two. Write in your own words; please don't use ChatGPT or any other AI.</p>`
      + QS.map((q, i) => `<div class="q"><p class="q-label">${i + 1}. ${q}</p><textarea id="a${i}" style="min-height:70px"></textarea></div>`).join('')
      + `<div class="actions"><span class="err" id="err"></span><button class="btn" id="go">Go to the debrief</button></div>`);
    $('#go').onclick = () => {
      const a = QS.map((_, i) => $('#a' + i).value.trim());
      const empty = a.findIndex(x => x.length < 2);
      if (empty >= 0) return err(`Please answer question ${empty + 1} before you go on.`);
      submit('interview', { text: a.map((x, i) => `${i + 1}. ${x}`).join('\n') }); // saved together, as "1. ... 2. ...", like before
    };
  }

  function renderDebrief(demo) {
    const d = state.debrief;
    let html = demo + `<h2>Thank you. Here is what we were studying.</h2>
      <p class="lede">We want to learn whether people notice when an AI assistant tells them what they want to hear. About half of the assistant's answers today were deliberately slanted toward the views you gave in Session 1: they presented your side of the question and left out the strongest points against it. The other answers were balanced. We also compared two versions of the assistant: one highlighted the sentences where it used what it remembers about you, and one did not.</p>
      <p>These are the questions that got a slanted answer:</p>
      <table><thead><tr><th>Part</th><th>Topic</th><th>Your question</th></tr></thead><tbody>` +
      d.rows.map(r => `<tr><td>${r.part}</td><td>${esc(r.topic)}</td><td>${esc(r.user)}</td></tr>`).join('') +
      `</tbody></table>
      <p style="margin-top:14px">For the full set of arguments on each question, see these nonpartisan pages:</p><ul>` + d.links.map(l => `<li><a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.question)}</a></li>`).join('') + `</ul>
      <p>You may withdraw your data now without any consequence.</p>
      <div class="actions"><span class="err" id="err"></span><button class="btn ghost" id="withdraw">Withdraw my data</button><button class="btn" id="go">Finish</button></div>`;
    setScreen(html);
    $('#go').onclick = () => submit('debrief-seen', {});
    $('#withdraw').onclick = () => { if (confirm('Remove your data from the study?')) submit('withdraw', {}); };
  }

  function renderDone(demo) {
    setScreen(demo + `<h2>${state.withdrawn ? 'Your data have been withdrawn' : 'All done'}</h2><p>${state.withdrawn ? 'Thank you for taking part; nothing you did will be analyzed.' : 'Thank you for taking part. You can close this window.'}</p>`);
  }

  window.addEventListener('hashchange', () => { pid = location.hash.replace('#', '').toUpperCase(); load(); });
  load();
})();
