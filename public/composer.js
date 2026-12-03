import { tr } from './i18n.js';
import { $, esc, icon, api, notify } from './ui.js';
import { findFiles } from './files.js';

export function createComposerMenu(state, workspace, changed) {
  const input = $('#promptInput'), menu = $('#suggestMenu');
  let items = [], index = 0, revision = 0, timer, loading = false;

  function close() {
    clearTimeout(timer);
    ++revision;
    items = [];
    loading = false;
    menu.hidden = true;
    input.removeAttribute('aria-activedescendant');
  }
  function token() {
    if (input.selectionStart !== input.selectionEnd) return null;
    const left = input.value.slice(0, input.selectionStart);
    const slash = left.match(/^\/([\w-]*)$/);
    if (slash) return { kind: 'recipe', query: slash[1], start: 0 };
    const at = left.match(/(?:^|\s)(@(?:"([^"\n]*)|([^\s@"]*)))$/u);
    return at && { kind: 'file', query: at[2] ?? at[3], start: left.length - at[1].length, quoted: at[2] !== undefined };
  }
  function insert(value, start, end) {
    const before = input.value.slice(0, start), after = input.value.slice(end);
    const prefix = before && !/\s$/.test(before) ? ' ' : '';
    const suffix = /^\s/.test(after) ? '' : ' ';
    input.setRangeText(prefix + value + suffix, start, end, 'end');
    close();
    changed();
    input.focus();
  }
  function attach(file) {
    const t = token();
    const plain = /^[\p{L}\p{N}._/+\-]+$/u.test(file) && /[./]/.test(file) && !file.endsWith('.');
    const ref = '@' + (plain ? file : JSON.stringify(file));
    let start = input.selectionStart, end = input.selectionEnd;
    if (t?.kind === 'file') {
      start = t.start;
      const tail = t.quoted ? /^(?:[^"\\\n]|\\.)*"/ : /^[\p{L}\p{N}._/+\-]*/u;
      end += input.value.slice(end).match(tail)?.[0].length || 0;
    }
    insert(ref, start, end);
  }
  function move(next, scroll = false) {
    if (!items.length) return;
    index = (next + items.length) % items.length;
    const buttons = menu.querySelectorAll('[role=option]');
    buttons.forEach((btn, i) => btn.setAttribute('aria-selected', String(i === index)));
    input.setAttribute('aria-activedescendant', buttons[index].id);
    if (scroll) buttons[index].scrollIntoView({ block: 'nearest' });
  }
  function draw(title, choices, status = '') {
    items = choices;
    menu.hidden = false;
    menu.setAttribute('aria-label', title);
    menu.innerHTML = '<div class="suggest-heading" role="presentation">' + esc(title) + '</div>' +
      choices.map((item, i) => `<button type="button" role="option" id="suggest-${i}" data-index="${i}" tabindex="-1">
        ${icon(item.glyph)}<span><strong class="ellipsis">${esc(item.label)}</strong>${item.detail ? '<small class="ellipsis">' + esc(item.detail) + '</small>' : ''}</span></button>`).join('') +
      (status ? '<p class="suggest-status">' + esc(status) + '</p>' : '');
    input.removeAttribute('aria-activedescendant');
    move(0);
  }

  const dialog = $('#recipeDialog'), picker = $('#recipePicker'), form = $('#recipeForm');
  function paintEditor() {
    $('#recipeTitle').textContent = tr(picker.value ? 'Edit recipe' : 'New recipe');
    $('#deleteRecipeBtn').textContent = tr(picker.value && $('#deleteRecipeBtn').value === picker.value ? 'Confirm delete' : 'Delete');
    if (picker.options[0]) picker.options[0].text = '+ ' + tr('New recipe');
  }
  function editRecipe() {
    const recipe = state.recipes.find(r => r.id === picker.value && !r.builtin);
    $('#recipeName').value = recipe?.name || '';
    $('#recipePrompt').value = recipe?.prompt || '';
    $('#deleteRecipeBtn').hidden = !recipe;
    $('#deleteRecipeBtn').value = '';
    paintEditor();
    $('#recipeError').textContent = '';
  }
  function openEditor() {
    close();
    const custom = state.recipes.filter(r => !r.builtin);
    picker.innerHTML = '<option value="">+ ' + tr('New recipe') + '</option>' + custom.map(r => `<option value="${esc(r.id)}">/${esc(r.name)}</option>`).join('');
    $('#recipePickerLabel').hidden = !custom.length;
    editRecipe();
    dialog.showModal();
    $('#recipeName').focus();
  }
  picker.onchange = editRecipe;
  async function save(remove) {
    const id = picker.value;
    const buttons = [...form.querySelectorAll('button')];
    buttons.forEach(btn => btn.disabled = true);
    try {
      if (remove) {
        await api('/api/recipes/' + id, 'DELETE');
        state.recipes = state.recipes.filter(r => r.id !== id);
      } else {
        const { recipe } = await api('/api/recipes', 'POST', {
          ...(id && { id }), name: $('#recipeName').value.trim(), prompt: $('#recipePrompt').value,
        });
        state.recipes = [...state.recipes.filter(r => r.id !== recipe.id), recipe];
      }
      dialog.close();
      notify(remove ? tr('Recipe deleted') : tr('Recipe saved'));
    } catch (err) { $('#recipeError').textContent = err.message; }
    finally { buttons.forEach(btn => btn.disabled = false); }
  }
  form.onsubmit = e => { e.preventDefault(); void save(false); };
  $('#deleteRecipeBtn').onclick = e => {
    const button = e.currentTarget;
    if (button.value === picker.value) return void save(true);
    button.value = picker.value;
    button.textContent = tr('Confirm delete');
  };

  function update() {
    close();
    const t = token();
    if (!t) return;
    if (t.kind === 'recipe') {
      const end = input.selectionEnd + input.value.slice(input.selectionEnd).match(/^[\w-]*/)[0].length;
      const choices = state.recipes.filter(r => r.name.includes(t.query.toLowerCase())).map(r => ({
        glyph: r.builtin ? 'terminal' : 'book', label: '/' + r.name, detail: r.builtin ? tr(r.prompt) : r.prompt,
        run: () => insert('/' + r.name, 0, end),
      }));
      choices.push({ glyph: 'plus', label: tr('New recipe'), run: openEditor });
      draw(tr('Slash commands'), choices);
      return;
    }
    const ws = workspace(), request = revision;
    if (!ws) return;
    loading = true;
    draw(tr('Workspace files'), [], tr('Finding files…'));
    timer = setTimeout(async () => {
      try {
        const { files } = await findFiles(ws, t.query);
        if (request !== revision || ws !== workspace()) return;
        draw(tr('Workspace files'), files.slice(0, 12).map(file => ({
          glyph: 'file', label: file, run: () => { if (workspace() === ws) attach(file); else update(); },
        })), files.length ? '' : tr('No matching files'));
      } catch (err) { if (request === revision) draw(tr('Workspace files'), [], err.message); }
      finally { if (request === revision) loading = false; }
    }, 90);
  }
  function keydown(e) {
    if (menu.hidden || e.isComposing || e.keyCode === 229 || e.shiftKey) return false;
    if (e.key === 'Escape') close();
    else if (loading && e.key === 'Enter') { e.preventDefault(); return true; }
    else if (items.length && ['ArrowDown', 'ArrowUp'].includes(e.key)) move(index + (e.key === 'ArrowDown' ? 1 : -1), true);
    else if (items.length && ['Enter', 'Tab'].includes(e.key)) items[index].run();
    else return false;
    e.preventDefault();
    return true;
  }
  menu.onmousedown = e => e.preventDefault();
  menu.onclick = e => {
    const btn = e.target.closest('[data-index]');
    if (btn) items[Number(btn.dataset.index)]?.run();
  };
  return { localize() { if (dialog.open) paintEditor(); if (!menu.hidden) update(); }, close, update, keydown, attach, openEditor, recipesChanged() {
    if (!menu.hidden && token()?.kind === 'recipe') update();
  } };
}
