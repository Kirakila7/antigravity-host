import { $, esc, icon, notify } from './ui.js';
import { getLanguage, tr } from './i18n.js';
import { MAX_ATTACHMENTS, readSnippet } from './snippets.js';

export function createComposerContext(draftKey, changed) {
  const form = $('#composerForm'), input = $('#promptInput'), picker = $('#snippetPicker'), chips = $('#snippetChips');
  const voice = $('#voiceBtn'), Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const drafts = new Map(), reading = new Set();
  const files = (key = draftKey()) => drafts.get(key) || [];
  let recognition, dragDepth = 0;

  function paint() {
    const attached = files();
    chips.hidden = !attached.length;
    chips.innerHTML = attached.map((file, i) => `<span>${icon('file')}<code class="ellipsis">${esc(file.name)}</code>
      <button type="button" data-remove="${i}" aria-label="${esc(tr('Remove {name}', { name: file.name }))}">${icon('close')}</button></span>`).join('');
    voice.hidden = !Recognition;
    voice.title = tr(recognition ? 'Stop dictation' : 'Start dictation');
    voice.setAttribute('aria-label', voice.title);
    voice.setAttribute('aria-pressed', String(Boolean(recognition)));
  }
  async function add(selection) {
    const key = draftKey();
    if (reading.has(key) || !selection.length) return;
    if (selection.length > MAX_ATTACHMENTS ||
        new Set([...files(key), ...selection].map(f => f.name)).size > MAX_ATTACHMENTS) {
      notify(tr('Attach up to six files per turn.'));
      return;
    }
    reading.add(key);
    changed();
    try {
      const snippets = await Promise.all(selection.map(async file => {
        try { return await readSnippet(file); }
        catch (err) { throw new Error(file.name + ' · ' + tr(err.message)); }
      }));
      const combined = new Map(files(key).map(f => [f.name, f]));
      for (const file of snippets) combined.set(file.name, file);
      drafts.set(key, [...combined.values()]);
    } catch (err) { notify(err.message); }
    finally { reading.delete(key); if (key === draftKey()) { paint(); changed(); } }
  }
  $('#snippetBtn').onclick = () => picker.click();
  picker.onchange = () => { void add([...picker.files]); picker.value = ''; };
  chips.onclick = e => {
    const btn = e.target.closest('[data-remove]');
    if (!btn) return;
    const next = files().filter((_, i) => i !== Number(btn.dataset.remove));
    if (next.length) drafts.set(draftKey(), next); else drafts.delete(draftKey());
    paint(); changed(); input.focus();
  };
  const fileDrag = e => e.dataTransfer?.types.includes('Files');
  form.ondragenter = e => { if (fileDrag(e)) { e.preventDefault(); dragDepth++; form.classList.add('dropping'); } };
  form.ondragover = e => { if (fileDrag(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } };
  form.ondragleave = () => { if (--dragDepth <= 0) { dragDepth = 0; form.classList.remove('dropping'); } };
  form.ondrop = e => {
    if (!fileDrag(e)) return;
    e.preventDefault();
    dragDepth = 0; form.classList.remove('dropping');
    void add([...e.dataTransfer.files]);
  };

  function cancelVoice() {
    const current = recognition;
    recognition = null;
    current?.abort();
    paint();
  }
  voice.onclick = () => {
    if (recognition) { recognition.stop(); return; }
    if (!Recognition) return;
    const key = draftKey(), instance = new Recognition();
    recognition = instance;
    instance.lang = getLanguage() === 'zh' ? 'zh-CN' : 'en-US';
    instance.continuous = true;
    instance.interimResults = false;
    instance.onresult = e => {
      if (recognition !== instance || key !== draftKey()) return;
      for (let i = e.resultIndex; i < e.results.length; i++) {
        if (!e.results[i].isFinal) continue;
        const text = e.results[i][0].transcript.trim();
        if (!text) continue;
        const before = input.value.slice(0, input.selectionStart);
        const gap = getLanguage() === 'en' && /\S$/.test(before) ? ' ' : '';
        input.setRangeText(gap + text, input.selectionStart, input.selectionEnd, 'end');
      }
      changed();
    };
    function ended() { if (recognition === instance) { recognition = null; paint(); } }
    instance.onend = ended;
    instance.onerror = e => {
      if (recognition !== instance) return;
      if (e.error !== 'aborted') notify(e.error === 'not-allowed' || e.error === 'service-not-allowed'
        ? tr('Allow microphone access to dictate.') : e.error === 'no-speech' ? tr('No speech detected. Try again.')
        : tr('Dictation unavailable ({error}).', { error: e.error }));
      ended();
    };
    try { instance.start(); paint(); input.focus(); }
    catch (err) { ended(); notify(tr('Dictation unavailable ({error}).', { error: err.message })); }
  };
  window.addEventListener('pagehide', cancelVoice);
  paint();
  return {
    files, paint, cancelVoice, isReading: () => reading.has(draftKey()),
    move(from, to) { if (drafts.has(from)) { drafts.set(to, drafts.get(from)); drafts.delete(from); paint(); } },
    sent(key, sent) {
      const rest = files(key).filter(file => !sent.includes(file));
      if (rest.length) drafts.set(key, rest); else drafts.delete(key);
      paint();
    },
  };
}
