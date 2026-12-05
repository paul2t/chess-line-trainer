<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import StudyImport from './StudyImport.vue';
import { isZip, readZipPgns, type ZipPgn } from './zip';
import { planBookSync, applySync, planSummary, planIsEmpty, checkStudies } from './study';
import {
  state, library, allLines, importPgn, removeChapter, renameChapter, removeLine, renameLine, setChapterColor, setChapterDisabled, moveLine, moveChapter, createChapter, isOff,
  addToSelection, saveSelection, deleteSavedSel, savedSelLines, type SavedSel,
  createBook, renameBook, setBookDisabled, removeBook, moveBook, setChapterBook, bookChapters, chapterOff, type Book,
  priority, resting, dueAt, isToday, lineBadge, relDay, recentErrors, intervalDays, setDisabled, guessColor, conflicts, conflictPosition,
  type Conflict, type LibChapter, type LibEntry, type Mode, type Chapter,
} from './store';
import { moveTokens, lichessUrl, lineToPgn, type Color } from './pgn';
import { Chess } from 'chess.js';
import { askConfirm, askText } from './confirm';
import { lineGames, popularity, fmtGames, missingReplies, missingLabel, lichess } from './lichess';

const emit = defineEmits<{
  (e: 'start', mode: Mode, ids: string[]): void;
  (e: 'toast', msg: string): void;
  (e: 'search', init?: { fen: string; moves: string[]; color?: Color; cursor?: number; focus?: string[] }): void;
}>();

const now = ref(Date.now());
const open = reactive(new Set<string>());
const toggleOpen = (k: string) => (open.has(k) ? open.delete(k) : open.add(k));

const sel = computed(() => new Set(state.selection));
const enabledIds = (ids: string[]) => ids.filter((id) => !isOff(id) && allLines.value.has(id));

/** Trainable line ids of a chapter (lines where you have at least one move). */
function chapterIds(c: LibChapter): string[] {
  return [...new Set(c.lines.filter((e) => e.trainable).map((e) => e.line.id))];
}

/** Side tab (White / Black): the chapters shown AND the lines trained — one side at a time. */
const sideCount = (color: Color) => state.chapters.filter((c) => c.color === color).length;
const tab = computed<Color>(() => state.settings.libraryTab);
const sideName = computed(() => (tab.value === 'w' ? 'White' : 'Black'));
const onSide = (id: string) => allLines.value.get(id)?.color === tab.value;
/** Selected lines of the open side (a selection on the other side is kept but not used here). */
const sideSelection = computed(() => state.selection.filter(onSide));
const otherSelected = computed(() => state.selection.length - sideSelection.value.length);

const scopeIds = computed(() => {
  const base = sideSelection.value.length ? sideSelection.value : [...allLines.value.keys()].filter(onSide);
  return enabledIds(base);
});
const scopeLabel = computed(() =>
  sideSelection.value.length ? `${scopeIds.value.length} selected ${sideName.value} line${scopeIds.value.length === 1 ? '' : 's'}` : `all ${sideName.value} lines (${scopeIds.value.length})`,
);

/** Smart priority + a bonus for lines that are played a lot on lichess (most for lines never trained). */
function smartPriority(id: string, t: number): number {
  const st = state.stats[id];
  const p = priority(st, t);
  if (p <= 0) return p;
  const it = allLines.value.get(id);
  return p + (it ? popularity(it) * (st?.a ? 1 : 1.5) : 0);
}

function dueFor(scope: string[]): string[] {
  const t = now.value;
  return scope
    .map((id, i) => ({ id, p: smartPriority(id, t), i }))
    .filter((x) => x.p > 0)
    .sort((a, b) => b.p - a.p || a.i - b.i)
    .map((x) => x.id);
}
const dueIds = computed(() => dueFor(scopeIds.value));
const todayIds = computed(() => scopeIds.value.filter((id) => isToday(state.stats[id]?.lm ?? 0, now.value)));
const todayUnfixed = computed(() => todayIds.value.filter((id) => !state.stats[id]?.lc).length);
const smartCount = computed(() => Math.min(state.settings.sessionSize, Math.max(dueIds.value.length, 0)));

/**
 * Nothing due: the lines closest to due, skipping the ones you got right today.
 * Once every line has been done today, a new round starts with the ones reviewed longest ago.
 */
function aheadIds(ids: string[]): string[] {
  const t = now.value;
  const lr = (id: string) => state.stats[id]?.lr ?? 0;
  const fresh = ids.filter((id) => !resting(state.stats[id], t)).sort((a, b) => dueAt(state.stats[a]) - dueAt(state.stats[b]) || lr(a) - lr(b));
  const rested = ids.filter((id) => resting(state.stats[id], t)).sort((a, b) => lr(a) - lr(b));
  return [...fresh, ...rested];
}
const restingCount = computed(() => scopeIds.value.filter((id) => resting(state.stats[id], now.value)).length);

function startSmart(scope: string[] = scopeIds.value) {
  let ids = dueFor(scope).slice(0, state.settings.sessionSize);
  if (!ids.length) {
    ids = aheadIds(scope).slice(0, state.settings.sessionSize);
    if (!ids.length) return emit('toast', 'No lines to train. Add a PGN first.');
    const allDone = ids.every((id) => resting(state.stats[id], now.value));
    emit('toast', allDone ? 'Every line done today — starting a new round with the oldest.' : 'Nothing due — reviewing the lines closest to due.');
  }
  emit('start', 'smart', ids);
}
function startToday() {
  if (!todayIds.value.length) return emit('toast', 'No mistakes today in this scope 🎉');
  emit('start', 'today', todayIds.value);
}
function startAll(shuffle: boolean) {
  const ids = [...scopeIds.value];
  if (!ids.length) return emit('toast', 'No lines to train.');
  if (shuffle) for (let i = ids.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [ids[i], ids[j]] = [ids[j], ids[i]]; }
  emit('start', shuffle ? 'random' : 'all', ids);
}

/* ---------- selection ---------- */
function selState(ids: string[]): 'all' | 'some' | 'none' {
  let n = 0;
  for (const id of ids) if (sel.value.has(id)) n++;
  return n === 0 ? 'none' : n === ids.length ? 'all' : 'some';
}
function toggleSel(ids: string[]) {
  if (selState(ids) === 'all') {
    const off = new Set(ids);
    state.selection = state.selection.filter((id) => !off.has(id));
  } else if (addToSelection(ids, tab.value)) {
    emit('toast', `A selection is for one side: your ${tab.value === 'w' ? 'Black' : 'White'} selection was cleared.`);
  }
}
function clearSel() { state.selection = []; }

/* ---------- saved selections (named, one side each) ---------- */
const savedClosed = ref(false);
const savedHere = computed(() => state.savedSels.filter((x) => x.color === tab.value));
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id));
const savedActive = (x: SavedSel) => state.selection.length > 0 && sameSet(savedSelLines(x), state.selection);
async function saveCurrent() {
  // The selection is on one side (maybe not the open tab's): it is saved with that side.
  const ids = state.selection.filter((id) => allLines.value.has(id));
  if (!ids.length) return;
  const color = allLines.value.get(ids[0])!.color;
  const side = color === 'w' ? 'White' : 'Black';
  const name = await askText(`Name this ${side} selection`, '', 'Save');
  if (!name) return;
  const r = saveSelection(name, ids, color);
  emit('toast', `${r.replaced ? 'Updated' : 'Saved'} “${r.sel.name}” (${ids.length} line${ids.length === 1 ? '' : 's'}) in the ${side} tab`);
}
function applySaved(x: SavedSel) {
  menu.value = null;
  const ids = savedSelLines(x);
  if (!ids.length) return emit('toast', `“${x.name}”: its lines no longer exist.`);
  state.selection = ids;
  const gone = x.ids.length - ids.length;
  emit('toast', `Selected “${x.name}”: ${ids.length} line${ids.length === 1 ? '' : 's'}${gone ? ` (${gone} no longer exist)` : ''}`);
}
function smartSaved(x: SavedSel) {
  menu.value = null;
  const ids = enabledIds(savedSelLines(x));
  if (!ids.length) return emit('toast', 'No line to train in this selection.');
  startSmart(ids);
}
async function renameSaved(x: SavedSel) {
  menu.value = null;
  const n = await askText('Rename selection', x.name);
  if (!n) return;
  if (state.savedSels.some((y) => y !== x && y.color === x.color && y.name.trim().toLowerCase() === n.trim().toLowerCase())) return emit('toast', 'A selection with this name already exists.');
  x.name = n.trim();
}
function updateSaved(x: SavedSel) {
  menu.value = null;
  if (!sideSelection.value.length) return emit('toast', 'Select some lines first.');
  x.ids = [...sideSelection.value];
  emit('toast', `“${x.name}” now has ${x.ids.length} line${x.ids.length === 1 ? '' : 's'}`);
}
async function deleteSaved(x: SavedSel) {
  menu.value = null;
  if (await askConfirm(`Delete “${x.name}”?`, 'Only the saved selection is deleted, not its lines.', 'Delete')) deleteSavedSel(x);
}
/* ---------- copy as PGN (one game per line, Event = line title) ---------- */
const pgnBox = ref('');
function entriesPgn(entries: { e: LibEntry; chapter: Chapter }[]): string {
  return entries
    .map(({ e }) => lineToPgn(e.line, e.stored.title, { Orientation: e.color === 'w' ? 'white' : 'black' }))
    .join('\n');
}
async function copyPgn(pgn: string, n: number) {
  if (!pgn) return emit('toast', 'Nothing to copy.');
  try {
    await navigator.clipboard.writeText(pgn);
    emit('toast', `Copied ${n} line(s) as PGN`);
  } catch {
    pgnBox.value = pgn; // clipboard blocked: show it for manual copy
  }
}
function copySelPgn() {
  const sel = new Set(state.selection);
  const done = new Set<string>();
  const list: { e: LibEntry; chapter: Chapter }[] = [];
  for (const lc of library.value)
    for (const e of lc.lines)
      if (sel.has(e.line.id) && !done.has(e.line.id)) { done.add(e.line.id); list.push({ e, chapter: lc.chapter }); }
  copyPgn(entriesPgn(list), list.length);
}
function selectPgnText(e: Event) {
  (e.target as HTMLTextAreaElement).select();
}

function disableSel(off: boolean) {
  setDisabled(state.selection, off);
  emit('toast', `${state.selection.length} line(s) ${off ? 'disabled' : 'enabled'}`);
}

/* ---------- stats helpers ---------- */
function counts(ids: string[]) {
  const t = now.value;
  let due = 0, off = 0, bad = 0;
  for (const id of ids) {
    if (isOff(id)) { off++; continue; }
    const st = state.stats[id];
    if (priority(st, t) > 0) due++;
    if (st && isToday(st.lm, t) && !st.lc) bad++;
  }
  return { due, off, bad };
}

/** Line rows of a chapter, with the moves shared with the previous line greyed out. */
function rows(c: LibChapter) {
  const out: { id: string; e: LibEntry; prefix: string; rest: string; trainable: boolean }[] = [];
  let prev: string[] = [];
  for (const e of c.lines) {
    const l = e.line;
    const u = l.moves.map((m) => m.uci);
    let k = 0;
    while (k < u.length && k < prev.length && u[k] === prev[k]) k++;
    if (k === u.length) k = Math.max(0, u.length - 1);
    const tk = moveTokens(l.startFen, l.moves);
    out.push({ id: l.id, e, prefix: tk.slice(0, k).join(' '), rest: tk.slice(k).join(' '), trainable: e.trainable });
    prev = u;
  }
  return out;
}

function gamesOf(id: string): string {
  const it = allLines.value.get(id);
  return it ? fmtGames(lineGames(it)) : '';
}

function statText(id: string): string {
  const st = state.stats[id];
  if (!st || !st.a) return '';
  const re = recentErrors(st, now.value);
  const parts = [`${st.a} tr`];
  const h = st.h?.slice(-8) ?? [];
  if (h.length >= 3) parts.push(`✗ ${h.filter((n) => n > 0).length}/${h.length} recent`);
  else if (st.e) parts.push(`${st.mc ?? st.e}✗`);
  if (st.lm) parts.push(`last ✗ ${relDay(st.lm, now.value)}`);
  const iv = intervalDays(st);
  if (iv) parts.push(`every ${iv}d`);
  void re;
  return parts.join(' · ');
}

function toggleLine(id: string) {
  setDisabled([id], !state.disabled[id]);
}
/** True when every trainable line in the group is switched off (by itself or by its chapter). */
function allOff(ids: string[]) {
  return ids.length > 0 && ids.every((id) => isOff(id));
}
function anyOn(ids: string[]) {
  return ids.some((id) => !state.disabled[id]);
}
function toggleGameEnabled(ids: string[]) {
  setDisabled(ids, anyOn(ids));
}

/* ---------- import ---------- */
const fileInput = ref<HTMLInputElement | null>(null);
const paste = reactive({ show: false, text: '' });
/** PGNs waiting for the user to choose where they go: a new chapter (default) or an existing one. */
interface Pending { name: string; text: string; color: Color | 'auto'; mixed: boolean; target: string /* 'new' or chapter id */; book: string; lines: number }
/** Book chosen for the next PGN import (from a book's menu). */
const importBook = ref('');
const pending = ref<Pending[]>([]);

/** New imports default to the side of the open tab ("Split by side" is offered for mixed files). */
function pend(name: string, text: string): Pending {
  const g = guessColor(text);
  const lines = (text.match(/\[Event /g) ?? []).length;
  const book = state.books.find((b) => b.id === importBook.value);
  return { name, text, color: book?.color ?? state.settings.libraryTab, mixed: g.mixed, target: 'new', book: book?.id ?? '', lines };
}
async function onFiles(ev: Event) {
  const files = (ev.target as HTMLInputElement).files;
  if (!files) return;
  const list: Pending[] = [];
  const zips: ZipBook[] = [];
  for (const f of Array.from(files)) {
    const bytes = new Uint8Array(await f.arrayBuffer());
    if (isZip(bytes)) {
      try {
        const pgns = readZipPgns(bytes);
        if (pgns.length) zips.push(zipBook(f.name.replace(/\.zip$/i, '').replace(/_/g, ' '), pgns));
        else emit('toast', `${f.name}: no .pgn file in this zip`);
      } catch (e) {
        emit('toast', `${f.name}: could not read the zip (${(e as Error).message})`);
      }
    } else list.push(pend(f.name.replace(/\.pgn$/i, '').replace(/_/g, ' '), new TextDecoder().decode(bytes)));
  }
  (ev.target as HTMLInputElement).value = '';
  pending.value = list;
  zipPending.value = zips;
}

/* ---------- zip of PGN files → a book (one chapter per file, alphabetical order) ---------- */
interface ZipBook { name: string; color: Color; target: string /* 'new' or book id */; files: (ZipPgn & { include: boolean; games: number })[] }
const zipPending = ref<ZipBook[]>([]);
function zipBook(name: string, pgns: ZipPgn[]): ZipBook {
  const files = pgns.map((p) => ({ ...p, include: true, games: (p.text.match(/\[Event /g) ?? []).length || 1 }));
  const black = pgns.filter((p) => guessColor(p.text).color === 'b').length;
  const into = state.books.find((b) => b.id === importBook.value);
  return { name, color: into?.color ?? (black > pgns.length / 2 ? 'b' : black === pgns.length / 2 ? tab.value : 'w'), target: into?.id ?? 'new', files };
}
function zipTarget(z: ZipBook) {
  const b = state.books.find((x) => x.id === z.target);
  if (b) z.color = b.color;
}
function confirmZip() {
  const msgs: string[] = [];
  for (const z of zipPending.value) {
    const files = z.files.filter((f) => f.include);
    if (!files.length) continue;
    const book = state.books.find((b) => b.id === z.target) ?? createBook(z.name.trim() || 'Book', z.color);
    let lines = 0;
    for (const f of files) {
      // A chapter of the same name already in the book gets the file's new lines (no duplicate chapter).
      const same = state.chapters.find((c) => c.book === book.id && c.name === f.name);
      lines += importPgn(f.text, same ? { kind: 'existing', chapterId: same.id } : { kind: 'new', name: f.name || 'Chapter', color: book.color, book: book.id }).added;
    }
    collapsed.delete(book.id);
    state.settings.libraryTab = book.color;
    msgs.push(`“${book.name}”: ${files.length} chapter${files.length === 1 ? '' : 's'}, ${lines} line${lines === 1 ? '' : 's'}`);
  }
  zipPending.value = [];
  importBook.value = '';
  now.value = Date.now();
  if (msgs.length) emit('toast', msgs.join('\n'));
}
function pasteNext() {
  if (!paste.text.trim()) return;
  pending.value = [pend(`Pasted ${new Date().toLocaleDateString()}`, paste.text)];
  paste.show = false; paste.text = '';
}
function confirmImport() {
  const msgs = pending.value.map((p) => {
    const r = importPgn(p.text, p.target === 'new' ? { kind: 'new', name: p.name.trim() || 'Chapter', color: p.color, book: p.book || undefined } : { kind: 'existing', chapterId: p.target });
    if (p.book) collapsed.delete(p.book);
    r.chapters.forEach((c) => open.add(c.id));
    state.settings.libraryTab = r.chapters[0].color;
    return `${r.chapters.map((c) => c.name).join(' + ')}: ${r.added} line(s) added${r.skipped ? `, ${r.skipped} already there` : ''}`;
  });
  pending.value = [];
  importBook.value = '';
  now.value = Date.now();
  emit('toast', msgs.join('\n'));
}
function setAllPending(c: Color | 'auto') {
  pending.value.forEach((p) => { if (!p.book) p.color = c; });
}
/** A book is for one side: its chapters take its side. */
function pickBook(p: Pending) {
  const b = state.books.find((x) => x.id === p.book);
  if (b) p.color = b.color;
}

/* ---------- chapter & line actions ---------- */
const reordering = ref(false);
const sectionOrder = (s: Section) => s.chapters.map((c) => c.chapter);
const tabChapters = computed(() => library.value.filter((c) => c.chapter.color === tab.value));
const tabOrder = computed(() => state.chapters.filter((c) => c.color === tab.value));
/** Move a chapter within its side group: swap with the neighbour (or go to the group's top). */
function shift(items: Chapter[], i: number, to: number) {
  const target = items[to];
  if (!target) return;
  moveChapter(items[i].id, state.chapters.indexOf(target));
}
const menu = ref<
  | null
  | { kind: 'chapter'; c: LibChapter }
  | { kind: 'line'; c: LibChapter; e: LibEntry }
  | { kind: 'move'; c: LibChapter; e: LibEntry }
  | { kind: 'chbook'; c: LibChapter }
  | { kind: 'book'; s: Section }
  | { kind: 'saved'; x: SavedSel }
  | { kind: 'bookdel'; b: Book }
  | { kind: 'add' }
>(null);

/* ---------- books ---------- */
interface Section { book: Book | null; chapters: LibChapter[] }
/** The open tab: each book with its chapters of this side, then the chapters without a book. */
const sections = computed<Section[]>(() => {
  const known = new Set(state.books.map((b) => b.id));
  const out: Section[] = [];
  for (const b of state.books) if (b.color === tab.value) out.push({ book: b, chapters: tabChapters.value.filter((c) => c.chapter.book === b.id) });
  const loose = tabChapters.value.filter((c) => !c.chapter.book || !known.has(c.chapter.book));
  if (loose.length) out.push({ book: null, chapters: loose });
  return out;
});
const sectionIds = (s: Section) => [...new Set(s.chapters.flatMap(chapterIds))];
const sectionLines = (s: Section) => s.chapters.reduce((n, c) => n + c.lines.length, 0);
const tabBooks = computed(() => sections.value.filter((s) => s.book).map((s) => s.book!));
const collapsed = reactive(new Set<string>());
const toggleBook = (id: string) => (collapsed.has(id) ? collapsed.delete(id) : collapsed.add(id));
const showStudy = ref(false);
const studyBook = ref<string | undefined>(undefined);
/** Open the study import on "My studies" (after coming back from the lichess login). */
const studyMine = ref(false);
watch(() => lichess.resume, (r) => {
  if (r?.kind !== 'studies') return;
  lichess.resume = null;
  studyBook.value = state.books.some((b) => b.id === r.book) ? r.book : undefined;
  studyMine.value = true;
  showStudy.value = true;
}, { immediate: true });
const syncing = ref('');

async function newBook() {
  menu.value = null;
  const name = await askText(`New ${sideName.value} book`, '', 'Create');
  if (name) createBook(name, tab.value);
}
function smartBook(s: Section) {
  menu.value = null;
  const ids = enabledIds(sectionIds(s));
  if (!ids.length) return emit('toast', s.book?.disabled ? 'This book is switched off.' : `No ${sideName.value} line to train in this book.`);
  startSmart(ids);
}
function selectBook(s: Section) {
  menu.value = null;
  state.selection = [...new Set(sectionIds(s))];
  emit('toast', `Training scope: ${sectionIds(s).length} line(s) of “${s.book?.name}”`);
}
async function renameBk(b: Book) {
  menu.value = null;
  const n = await askText('Rename book', b.name);
  if (n) renameBook(b, n);
}
function copyBook(s: Section) {
  menu.value = null;
  const list = s.chapters.flatMap((c) => c.lines.map((e) => ({ e, chapter: c.chapter })));
  copyPgn(entriesPgn(list), list.length);
}
function importPgnInto(b: Book) {
  menu.value = null;
  importBook.value = b.id;
  fileInput.value?.click();
}
function openStudy(b?: Book) {
  menu.value = null;
  studyBook.value = b?.id;
  studyMine.value = false;
  showStudy.value = true;
}
function studyDone(bookId: string, msg: string) {
  showStudy.value = false;
  collapsed.delete(bookId);
  const b = state.books.find((x) => x.id === bookId);
  if (b) state.settings.libraryTab = b.color;
  now.value = Date.now();
  emit('toast', msg);
}
async function deleteBook(b: Book, withChapters: boolean) {
  menu.value = null;
  const n = bookChapters(b.id).length;
  if (withChapters && !(await askConfirm(`Delete “${b.name}” and its ${n} chapter${n === 1 ? '' : 's'}?`, 'Progress is kept in case you import the lines again.', 'Delete'))) return;
  removeBook(b, withChapters);
  state.selection = state.selection.filter((id) => allLines.value.has(id));
}
async function syncBook(b: Book) {
  menu.value = null;
  if (syncing.value) return;
  syncing.value = b.id;
  for (const st of [...(b.studies ?? [])]) {
    try {
      const plan = await planBookSync(b, st.id);
      const msg = planSummary(plan);
      if ((plan.gone.length || plan.removedLines) &&
        !(await askConfirm(`Sync “${st.name}”?`, `${msg}. Unchanged lines keep their progress; lines you added here are kept.`, 'Sync'))) continue;
      applySync(plan);
      emit('toast', `${st.name}: ${planIsEmpty(plan) ? 'already up to date' : msg}`);
    } catch (e) {
      emit('toast', (e as Error).message);
    }
  }
  syncing.value = '';
  now.value = Date.now();
}
/** Books a chapter can move to: the other books of its side. */
const booksFor = (c: Chapter) => state.books.filter((x) => x.id !== c.book && x.color === c.color);
const chaptersExcept = (id: string) => state.chapters.filter((x) => x.id !== id);
const studyChanged = (b: Book) => (b.studies ?? []).some((s) => s.changed);
function chapterToBook(c: LibChapter, bookId: string | undefined) {
  menu.value = null;
  setChapterBook(c.chapter, bookId);
  if (bookId) collapsed.delete(bookId);
  const b = state.books.find((x) => x.id === bookId);
  emit('toast', b ? `“${c.chapter.name}” moved to “${b.name}”` : `“${c.chapter.name}” is no longer in a book`);
}
async function chapterToNewBook(c: LibChapter) {
  const name = await askText('New book', '', 'Create');
  if (name) chapterToBook(c, createBook(name, c.chapter.color).id);
}
function shiftBook(i: number, to: number) {
  const target = tabBooks.value[to];
  if (target) moveBook(tabBooks.value[i].id, state.books.indexOf(target));
}
onMounted(() => { if (state.books.some((b) => b.studies?.length)) checkStudies(); });
async function delChapter(c: LibChapter) {
  menu.value = null;
  if (await askConfirm(`Delete chapter "${c.chapter.name}"?`, `Its ${c.lines.length} line(s) are removed. Progress is kept in case you import them again.`, 'Delete')) {
    removeChapter(c.chapter.id);
    state.selection = state.selection.filter((id) => allLines.value.has(id));
  }
}
function switchSide(c: LibChapter) {
  menu.value = null;
  const b = state.books.find((x) => x.id === c.chapter.book);
  setChapterColor(c.chapter, c.chapter.color === 'w' ? 'b' : 'w');
  emit('toast', `You now play ${c.chapter.color === 'w' ? 'White' : 'Black'} in “${c.chapter.name}”${b ? ` — taken out of the ${b.color === 'w' ? 'White' : 'Black'} book “${b.name}”` : ''}`);
}
async function renameCh(c: LibChapter) {
  menu.value = null;
  const n = await askText('Rename chapter', c.chapter.name);
  if (n) renameChapter(c.chapter, n);
}
function copyChapter(c: LibChapter) {
  menu.value = null;
  copyPgn(entriesPgn(c.lines.map((e) => ({ e, chapter: c.chapter }))), c.lines.length);
}
async function renameLn(c: LibChapter, e: LibEntry) {
  menu.value = null;
  const n = await askText('Rename line', e.stored.title);
  if (n) renameLine(c.chapter, e.stored.id, n);
}
async function delLine(c: LibChapter, e: LibEntry) {
  menu.value = null;
  if (await askConfirm(`Delete line "${e.stored.title}"?`, 'Its progress is kept in case you add it again.', 'Delete')) {
    removeLine(c.chapter, e.stored.id);
    state.selection = state.selection.filter((id) => allLines.value.has(id));
  }
}
/** Move a line to another chapter (also how a line changes side). */
function moveTo(c: LibChapter, e: LibEntry, targetId: string) {
  menu.value = null;
  const to = state.chapters.find((x) => x.id === targetId);
  if (!to) return;
  moveLine(c.chapter, e.stored.id, to);
  open.add(to.id);
  emit('toast', `Moved to “${to.name}”${to.color !== c.chapter.color ? ` — now trained as ${to.color === 'w' ? 'White' : 'Black'}` : ''}`);
}
async function moveToNew(c: LibChapter, e: LibEntry, color: Color) {
  const name = await askText(`New ${color === 'w' ? 'White' : 'Black'} chapter`, `${c.chapter.name} (${color === 'w' ? 'White' : 'Black'})`, 'Create');
  if (!name) return;
  moveTo(c, e, createChapter(name, color).id);
}
/** Open the explorer at the start of the line, with the whole line ahead (→ steps through it). */
function exploreLine(e: LibEntry) {
  menu.value = null;
  emit('search', { fen: e.line.startFen, moves: e.line.moves.map((m) => m.uci), cursor: 0, color: e.color, focus: [e.line.id] });
}
function copyLine(c: LibChapter, e: LibEntry) {
  menu.value = null;
  copyPgn(entriesPgn([{ e, chapter: c.chapter }]), 1);
}

/* ---------- conflicts / missing replies ---------- */
const showConflicts = ref(false);
const showMissing = ref(false);
const missShown = ref(30);
function conflictText(c: Conflict): string {
  const l = c.sample.item.line;
  return moveTokens(l.startFen, l.moves).slice(0, c.sample.ply).join(' ') || 'Start position';
}
function conflictLichess(c: Conflict): string {
  const p = conflictPosition(c);
  const ch = new Chess(p.fen);
  for (const u of p.moves) ch.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
  const sans = c.sample.item.line.moves.slice(0, c.sample.ply).map((m) => m.san);
  return lichessUrl(p.fen, sans, c.color === 'w' ? 'white' : 'black', ch.fen());
}
/** Lines of one conflict option, with the part before the conflict position faded. */
function optionLines(c: Conflict, ids: string[]) {
  const k = c.key.slice(0, c.key.lastIndexOf('|'));
  return ids.map((id) => {
    const it = allLines.value.get(id)!;
    const ply = Math.max(0, it.line.keys.indexOf(k));
    const t = moveTokens(it.line.startFen, it.line.moves);
    return { id, game: it.title, file: it.chapter.name, before: t.slice(0, ply).join(' '), move: t[ply] ?? '', after: t.slice(ply + 1).join(' ') };
  });
}
function disableOption(ids: string[], san: string) {
  setDisabled(ids, true);
  emit('toast', `Disabled ${ids.length} line(s) playing ${san}`);
}

defineExpose({ refresh: () => (now.value = Date.now()) });
</script>

<template>
  <div class="library">
    <div class="seg side-tabs">
      <button :class="{ on: tab === 'w' }" @click="state.settings.libraryTab = 'w'">♔ White <span class="tabn">{{ sideCount('w') }}</span></button>
      <button :class="{ on: tab === 'b' }" @click="state.settings.libraryTab = 'b'">♚ Black <span class="tabn">{{ sideCount('b') }}</span></button>
    </div>

    <section class="card train-card">
      <div class="scope">
        Training <b>{{ scopeLabel }}</b>
        <span v-if="sideSelection.length" class="muted"> · <a href="#" @click.prevent="clearSel">use all</a></span>
        <div v-if="otherSelected" class="small muted">{{ otherSelected }} selected line{{ otherSelected === 1 ? ' is' : 's are' }} on the {{ tab === 'w' ? 'Black' : 'White' }} tab</div>
      </div>
      <button class="btn primary big wide" @click="startSmart()">
        Smart review <span class="pill">{{ smartCount }}</span>
        <div class="btn-sub">{{ dueIds.length }} due{{ restingCount ? ` · ${restingCount} done today` : '' }} · mistakes first{{ lichess.token ? ', then most played' : '' }}</div>
      </button>
      <button :class="['btn big wide', todayUnfixed ? 'danger' : '']" @click="startToday">
        Drill today's mistakes <span class="pill">{{ todayIds.length }}</span>
        <div class="btn-sub" v-if="todayIds.length">
          {{ todayUnfixed ? `${todayUnfixed} not fixed yet` : 'all fixed ✓' }} · repeats until no mistake
        </div>
        <div class="btn-sub" v-else>none so far today</div>
      </button>
      <div class="row2">
        <button class="btn wide" @click="startAll(false)">All in order · {{ scopeIds.length }}</button>
        <button class="btn wide" @click="startAll(true)">Shuffle · {{ scopeIds.length }}</button>
      </div>
      <button class="btn wide" @click="emit('search')">🔍 Find &amp; explore lines</button>
    </section>

    <section v-if="savedHere.length" class="card savedsel">
      <div class="warnhead" @click="savedClosed = !savedClosed">
        <span>💾 Saved {{ sideName }} selections <span class="muted">· {{ savedHere.length }}</span></span>
        <span class="chev">{{ savedClosed ? '▸' : '▾' }}</span>
      </div>
      <div v-if="!savedClosed">
        <div v-for="x in savedHere" :key="x.id" :class="['srow', { active: savedActive(x) }]">
          <div class="smain" @click="applySaved(x)">
            <div class="sname">{{ x.name }}<span v-if="savedActive(x)" class="sdot"> ✓</span></div>
            <div class="small muted">{{ savedSelLines(x).length }} line{{ savedSelLines(x).length === 1 ? '' : 's' }}</div>
          </div>
          <button class="btn sm" @click="applySaved(x)">Select</button>
          <button class="icon dots" @click="menu = { kind: 'saved', x }" aria-label="Selection actions">⋯</button>
        </div>
        <p class="small muted">Select applies a saved selection (the current one is replaced), then train it with Smart review above.</p>
      </div>
    </section>

    <section v-if="conflicts.length" class="card warncard">
      <div class="warnhead" @click="showConflicts = !showConflicts">
        <span>⚠ {{ conflicts.length }} position{{ conflicts.length === 1 ? '' : 's' }} where your active lines play different moves</span>
        <span class="chev">{{ showConflicts ? '▾' : '▸' }}</span>
      </div>
      <div v-if="showConflicts">
        <p class="small muted">In these positions you'd have to remember which line you're in. Disable the lines you don't want, or keep both on purpose — the trainer still asks for the move of the line being trained.</p>
        <div v-for="c in conflicts" :key="c.key" class="conf">
          <div class="small muted">{{ c.sample.item.chapter.name }} · as {{ c.color === 'w' ? 'White' : 'Black' }}</div>
          <div class="ltext">{{ conflictText(c) }} <b>→ ?</b></div>
          <div class="confopts">
            <div v-for="o in c.options" :key="o.uci" class="confopt">
              <div class="confopt-head">
                <span><b>{{ o.san }}</b> <span class="muted small">· {{ o.ids.length }} line{{ o.ids.length === 1 ? '' : 's' }}</span></span>
                <button class="btn sm" @click="disableOption(o.ids, o.san)">Disable all {{ o.san }}</button>
              </div>
              <div v-for="r in optionLines(c, o.ids)" :key="r.id" class="lrow conf-line">
                <div class="lmain">
                  <div class="small muted">{{ r.file }} · {{ r.game }}</div>
                  <div class="ltext"><span class="lpre">{{ r.before }}</span> <b class="confmove">{{ r.move }}</b> {{ r.after }}</div>
                </div>
                <label class="switch" title="Disable this line">
                  <input type="checkbox" :checked="!state.disabled[r.id]" @change="toggleLine(r.id)" />
                  <span></span>
                </label>
              </div>
            </div>
          </div>
          <div class="confacts">
            <a href="#" @click.prevent="emit('search', conflictPosition(c))">Open in position search</a>
            <a :href="conflictLichess(c)" target="_blank" rel="noopener">Analyse on lichess ↗</a>
          </div>
        </div>
      </div>
    </section>

    <section v-if="missingReplies.length" class="card warncard misscard">
      <div class="warnhead" @click="showMissing = !showMissing">
        <span>📉 {{ missingReplies.length }} common repl{{ missingReplies.length === 1 ? 'y' : 'ies' }} missing from your lines</span>
        <span class="chev">{{ showMissing ? '▾' : '▸' }}</span>
      </div>
      <div v-if="showMissing">
        <p class="small muted">Opponent moves played at least {{ state.settings.missingThreshold }}% of the time on lichess (your level and time-control filters) that none of your active lines answers. Most played first.</p>
        <div v-for="m in missingReplies.slice(0, missShown)" :key="m.key + m.uci" class="conf">
          <div class="small muted">{{ m.sample.item.chapter.name }} · {{ m.sample.item.title }}</div>
          <div class="ltext">{{ missingLabel(m) }} <b class="missing">→ {{ m.san }}</b> <span class="gcount">{{ Math.round(m.share * 100) }}% · {{ fmtGames(m.games) }} games</span></div>
          <div class="confacts">
            <a href="#" @click.prevent="emit('search', { fen: m.sample.item.line.startFen, moves: m.sample.item.line.moves.slice(0, m.sample.ply).map((x) => x.uci), color: m.color })">Open in explorer</a>
          </div>
        </div>
        <button v-if="missingReplies.length > missShown" class="btn wide" @click="missShown += 30">Show more ({{ missingReplies.length - missShown }})</button>
      </div>
    </section>

    <div v-if="state.selection.length" class="selbar">
      <span>{{ state.selection.length }} selected</span>
      <button class="btn sm" @click="saveCurrent">💾 Save</button>
      <button class="btn sm" @click="copySelPgn">Copy PGN</button>
      <button class="btn sm" @click="disableSel(true)">Disable</button>
      <button class="btn sm" @click="disableSel(false)">Enable</button>
      <button class="btn sm" @click="clearSel">Clear</button>
    </div>

    <div class="lib-head">
      <h2>{{ sideName }} repertoire</h2>
      <div v-if="reordering">
        <button class="btn sm primary" @click="reordering = false">Done</button>
      </div>
      <div v-else>
        <button v-if="tabOrder.length > 1 || tabBooks.length > 1" class="btn sm" @click="reordering = true">⇅ Reorder</button>
        <button class="btn sm primary" @click="menu = { kind: 'add' }">+ Add</button>
      </div>
      <input ref="fileInput" type="file" multiple hidden @change="onFiles" />
    </div>

    <section class="card" v-if="paste.show">
      <textarea class="inp" v-model="paste.text" rows="6" placeholder="Paste PGN here…"></textarea>
      <button class="btn primary wide" @click="pasteNext">Next ›</button>
    </section>

    <div v-if="pgnBox" class="modal-bg" @click.self="pgnBox = ''">
      <div class="modal card">
        <h3>PGN</h3>
        <p class="small muted">Copying wasn't allowed here — tap the text, then copy it.</p>
        <textarea class="inp pgnbox" readonly rows="12" :value="pgnBox" @focus="selectPgnText" @click="selectPgnText"></textarea>
        <button class="btn primary wide" @click="pgnBox = ''">Close</button>
      </div>
    </div>

    <div v-if="pending.length" class="modal-bg">
      <div class="modal card">
        <h3>Import {{ pending.length }} PGN{{ pending.length > 1 ? 's' : '' }}</h3>
        <p class="small muted">Each game of the PGN becomes a line, titled with its Event. Games with variations are split into one line per variation.</p>
        <div v-if="pending.length > 1" class="colorpick">
          All new chapters:
          <button class="btn sm" @click="setAllPending('w')">♔ White</button>
          <button class="btn sm" @click="setAllPending('b')">♚ Black</button>
        </div>
        <div v-for="(p, i) in pending" :key="i" class="pend-block">
          <div class="small muted">{{ p.lines }} game{{ p.lines === 1 ? '' : 's' }} in this PGN</div>
          <label class="pick-label">Add to</label>
          <select class="inp" v-model="p.target">
            <option value="new">➕ New chapter</option>
            <option v-for="c in state.chapters" :key="c.id" :value="c.id">{{ c.color === 'w' ? '♔' : '♚' }} {{ c.name }}</option>
          </select>
          <template v-if="p.target === 'new'">
            <input class="inp" v-model="p.name" placeholder="Chapter name" />
            <select class="inp" v-model="p.book" @change="pickBook(p)">
              <option value="">No book</option>
              <option v-for="b in state.books" :key="b.id" :value="b.id">📚 {{ b.color === 'w' ? '♔' : '♚' }} {{ b.name }}</option>
            </select>
            <p v-if="p.book" class="small muted">You play {{ p.color === 'w' ? 'White' : 'Black' }}, the side of this book.</p>
            <div v-else class="seg">
              <button :class="{ on: p.color === 'w' }" @click="p.color = 'w'">♔ White</button>
              <button :class="{ on: p.color === 'b' }" @click="p.color = 'b'">♚ Black</button>
              <button v-if="p.mixed" :class="{ on: p.color === 'auto' }" @click="p.color = 'auto'" title="Games look like a mix of White and Black repertoires: one chapter per side">Split by side</button>
            </div>
          </template>
          <p v-else class="small muted">You play {{ state.chapters.find((x) => x.id === p.target)?.color === 'w' ? 'White' : 'Black' }} in that chapter; lines already in it are skipped.</p>
        </div>
        <div class="row2">
          <button class="btn wide" @click="pending = []">Cancel</button>
          <button class="btn primary wide" @click="confirmImport">Import</button>
        </div>
      </div>
    </div>

    <div v-if="zipPending.length" class="modal-bg">
      <div class="modal card">
        <h3>Import {{ zipPending.length === 1 ? 'a zip' : zipPending.length + ' zips' }} as a book</h3>
        <p class="small muted">Each PGN file becomes a chapter, in alphabetical order; each game in it a line.</p>
        <div v-for="(z, i) in zipPending" :key="i" class="pend-block zip-block">
          <label class="pick-label">Into</label>
          <select class="inp" v-model="z.target" @change="zipTarget(z)">
            <option value="new">➕ New book</option>
            <option v-for="b in state.books" :key="b.id" :value="b.id">📚 {{ b.color === 'w' ? '♔' : '♚' }} {{ b.name }}</option>
          </select>
          <template v-if="z.target === 'new'">
            <input class="inp" v-model="z.name" placeholder="Book name" />
            <div class="seg">
              <button :class="{ on: z.color === 'w' }" @click="z.color = 'w'">♔ I play White</button>
              <button :class="{ on: z.color === 'b' }" @click="z.color = 'b'">♚ I play Black</button>
            </div>
          </template>
          <p v-else class="small muted">You play {{ z.color === 'w' ? 'White' : 'Black' }} in this book; new chapters are added after its current ones, files named like one of its chapters add their new lines to it.</p>
          <label class="pick-label">Chapters <span class="muted">({{ z.files.filter((f) => f.include).length }} of {{ z.files.length }})</span></label>
          <div v-for="f in z.files" :key="f.name" :class="['schap', { off: !f.include }]">
            <span :class="['cb', f.include ? 'all' : 'none']" @click="f.include = !f.include"></span>
            <div class="schap-main" @click="f.include = !f.include">
              <div>{{ f.name }}</div>
              <div class="small muted">{{ f.games }} game{{ f.games === 1 ? '' : 's' }}</div>
            </div>
          </div>
        </div>
        <div class="row2">
          <button class="btn wide" @click="zipPending = []; importBook = ''">Cancel</button>
          <button class="btn primary wide" @click="confirmZip">Import</button>
        </div>
      </div>
    </div>

    <div v-if="menu" class="modal-bg" @click.self="menu = null">
      <div class="modal card sheet">
        <template v-if="menu.kind === 'chapter'">
          <h3>{{ menu.c.chapter.name }}</h3>
          <button class="btn wide" @click="renameCh(menu.c)">✎ Rename</button>
          <button class="btn wide" @click="menu = { kind: 'chbook', c: menu.c }">📚 Move to book…</button>
          <button class="btn wide" @click="switchSide(menu.c)">{{ menu.c.chapter.color === 'w' ? '♚ Play Black in this chapter' : '♔ Play White in this chapter' }}</button>
          <button class="btn wide" @click="copyChapter(menu.c)">⧉ Copy as PGN</button>
          <button class="btn wide danger" @click="delChapter(menu.c)">🗑 Delete chapter</button>
        </template>
        <template v-else-if="menu.kind === 'line'">
          <h3>{{ menu.e.stored.title }}</h3>
          <button class="btn wide" @click="exploreLine(menu.e)">🔍 Explore this line</button>
          <button class="btn wide" @click="renameLn(menu.c, menu.e)">✎ Rename</button>
          <button class="btn wide" @click="menu = { kind: 'move', c: menu.c, e: menu.e }">↪ Move to chapter…</button>
          <button class="btn wide" @click="copyLine(menu.c, menu.e)">⧉ Copy as PGN</button>
          <button class="btn wide danger" @click="delLine(menu.c, menu.e)">🗑 Delete line</button>
        </template>
        <template v-else-if="menu.kind === 'chbook'">
          <h3>Move “{{ menu.c.chapter.name }}” to</h3>
          <button v-for="b in booksFor(menu.c.chapter)" :key="b.id" class="btn wide" @click="chapterToBook(menu!.c, b.id)">📚 {{ b.name }}</button>
          <button class="btn wide" @click="chapterToNewBook(menu.c)">➕ New book…</button>
          <button v-if="menu.c.chapter.book" class="btn wide" @click="chapterToBook(menu.c, undefined)">No book</button>
        </template>
        <template v-else-if="menu.kind === 'book'">
          <h3>📚 {{ menu.s.book!.name }}</h3>
          <button class="btn wide" @click="smartBook(menu.s)">▶ Smart review this book</button>
          <button class="btn wide" @click="selectBook(menu.s)">☑ Train only this book</button>
          <button v-if="menu.s.book!.studies?.length" class="btn wide" @click="syncBook(menu.s.book!)">⟳ Sync with lichess ({{ menu.s.book!.studies.map((x) => x.name).join(', ') }})</button>
          <button class="btn wide" @click="openStudy(menu.s.book!)">♞ Import a lichess study into it</button>
          <button class="btn wide" @click="importPgnInto(menu.s.book!)">＋ Import PGN or zip into it</button>
          <button class="btn wide" @click="renameBk(menu.s.book!)">✎ Rename</button>
          <button class="btn wide" @click="copyBook(menu.s)">⧉ Copy as PGN</button>
          <button class="btn wide danger" @click="menu = { kind: 'bookdel', b: menu.s.book! }">🗑 Delete book…</button>
          <p v-for="st in menu.s.book!.studies ?? []" :key="st.id" class="small muted">
            Linked to <a :href="`https://lichess.org/study/${st.id}`" target="_blank" rel="noopener">{{ st.name }} ↗</a> · synced {{ relDay(st.syncedAt, now) }}<span v-if="st.changed" class="t-due"> · changed on lichess</span>
          </p>
        </template>
        <template v-else-if="menu.kind === 'saved'">
          <h3>💾 {{ menu.x.name }}</h3>
          <button class="btn wide" @click="applySaved(menu.x)">☑ Select these lines</button>
          <button class="btn wide" @click="smartSaved(menu.x)">▶ Smart review this selection</button>
          <button class="btn wide" :disabled="!sideSelection.length" @click="updateSaved(menu.x)">⟲ Replace with the current selection ({{ sideSelection.length }})</button>
          <button class="btn wide" @click="renameSaved(menu.x)">✎ Rename</button>
          <button class="btn wide danger" @click="deleteSaved(menu.x)">🗑 Delete</button>
        </template>
        <template v-else-if="menu.kind === 'bookdel'">
          <h3>Delete “{{ menu.b.name }}”?</h3>
          <button class="btn wide" @click="deleteBook(menu.b, false)">Delete the book, keep its chapters</button>
          <button class="btn wide danger" @click="deleteBook(menu.b, true)">🗑 Delete the book and its {{ bookChapters(menu.b.id).length }} chapter(s)</button>
        </template>
        <template v-else-if="menu.kind === 'add'">
          <h3>Add to your {{ sideName }} repertoire</h3>
          <button class="btn wide" @click="menu = null; importBook = ''; fileInput?.click()">＋ Import PGN or zip files</button>
          <button class="btn wide" @click="menu = null; paste.show = true">📋 Paste PGN</button>
          <button class="btn wide" @click="openStudy()">♞ Import a lichess study</button>
          <button class="btn wide" @click="newBook">📚 New book</button>
        </template>
        <template v-if="menu.kind === 'move'">
          <h3>Move “{{ menu.e.stored.title }}” to</h3>
          <button v-for="ch in chaptersExcept(menu.c.chapter.id)" :key="ch.id" class="btn wide" @click="moveTo(menu!.c, menu!.e, ch.id)">
            {{ ch.color === 'w' ? '♔' : '♚' }} {{ ch.name }}
          </button>
          <button class="btn wide" @click="moveToNew(menu.c, menu.e, 'w')">➕ New White chapter…</button>
          <button class="btn wide" @click="moveToNew(menu.c, menu.e, 'b')">➕ New Black chapter…</button>
        </template>
        <button class="btn wide" @click="menu = null">Close</button>
      </div>
    </div>

    <StudyImport v-if="showStudy" :book-id="studyBook" :auto-mine="studyMine" @close="showStudy = false" @done="studyDone" />

    <div v-if="!library.length && !state.books.length" class="empty card">
      <p><b>No chapter yet.</b></p>
      <p>Tap <b>+ Add</b> to import .pgn files (each becomes a chapter, each game in it a line to train), a .zip of PGN files (a book) or a lichess study. Group chapters into books, e.g. one book per opening. You can also add lines from the explorer.</p>
    </div>

    <template v-if="reordering">
      <section v-for="s in sections" :key="s.book?.id ?? '-'" class="card reorder">
        <div v-if="s.book" class="rrow rbook">
          <span class="rname">📚 <b>{{ s.book.name }}</b></span>
          <template v-for="bi in [tabBooks.indexOf(s.book)]" :key="0">
            <button class="btn sm" :disabled="bi === 0" @click="shiftBook(bi, 0)" aria-label="Move book to top">⤒</button>
            <button class="btn sm" :disabled="bi === 0" @click="shiftBook(bi, bi - 1)" aria-label="Move book up">↑</button>
            <button class="btn sm" :disabled="bi === tabBooks.length - 1" @click="shiftBook(bi, bi + 1)" aria-label="Move book down">↓</button>
          </template>
        </div>
        <div v-else class="rrow rbook"><span class="rname muted">Chapters without a book</span></div>
        <div v-for="(c, i) in sectionOrder(s)" :key="c.id" class="rrow rchap">
          <span class="rname">{{ c.name }} <span class="muted small">· {{ c.lines.length }}</span></span>
          <button class="btn sm" :disabled="i === 0" @click="shift(sectionOrder(s), i, 0)" aria-label="Move to top">⤒</button>
          <button class="btn sm" :disabled="i === 0" @click="shift(sectionOrder(s), i, i - 1)" aria-label="Move up">↑</button>
          <button class="btn sm" :disabled="i === s.chapters.length - 1" @click="shift(sectionOrder(s), i, i + 1)" aria-label="Move down">↓</button>
        </div>
        <p v-if="!s.chapters.length" class="small muted">No {{ sideName }} chapter in this book.</p>
      </section>
    </template>

    <p v-if="!reordering && (state.chapters.length || state.books.length) && !sections.length" class="small muted center">No {{ sideName }} chapter yet — tap + Add to import a PGN or a lichess study, or add lines from the explorer.</p>

    <template v-if="!reordering">
    <template v-for="s in sections" :key="s.book?.id ?? '-'">
    <div v-if="s.book" :class="['bookhead', { off: s.book.disabled }]">
      <span :class="['cb', selState(sectionIds(s))]" @click="sectionIds(s).length && toggleSel(sectionIds(s))"></span>
      <div class="bmain" @click="toggleBook(s.book.id)">
        <div class="bname">📚 {{ s.book.name }}<span v-if="s.book.disabled" class="badge b-off">off</span></div>
        <div class="fmeta">
          {{ s.chapters.length }} chapter{{ s.chapters.length === 1 ? '' : 's' }} · {{ sectionLines(s) }} line{{ sectionLines(s) === 1 ? '' : 's' }}
          <template v-for="cc in [counts(sectionIds(s))]" :key="0">
            <span v-if="cc.due" class="t-due"> · {{ cc.due }} due</span>
            <span v-if="cc.bad" class="t-bad"> · {{ cc.bad }} missed today</span>
          </template>
          <span v-if="s.book.studies?.length" class="muted"> · ♞ lichess</span>
        </div>
        <button v-if="studyChanged(s.book)" class="btn sm sync-badge" @click.stop="syncBook(s.book)">{{ syncing === s.book.id ? 'Syncing…' : '⟳ Updated on lichess — sync' }}</button>
      </div>
      <label class="switch" :title="s.book.disabled ? 'Enable book' : 'Disable book'">
        <input type="checkbox" :checked="!s.book.disabled" @change="setBookDisabled(s.book, !s.book.disabled)" />
        <span></span>
      </label>
      <button class="icon dots" @click="menu = { kind: 'book', s }" aria-label="Book actions">⋯</button>
      <span class="chev" @click="toggleBook(s.book.id)">{{ collapsed.has(s.book.id) ? '▸' : '▾' }}</span>
    </div>
    <div v-else-if="tabBooks.length" class="loosehead small muted">Chapters without a book</div>
    <div v-if="s.book && !collapsed.has(s.book.id) && !s.chapters.length" class="small muted bookempty">No {{ sideName }} chapter in this book yet — use ⋯ to import a PGN or a lichess study into it, or move chapters here from their ⋯ menu.</div>
    <template v-if="!s.book || !collapsed.has(s.book.id)">
    <section v-for="c in s.chapters" :key="c.chapter.id" :class="['card file', { inbook: !!s.book }]">
      <div :class="['frow', { off: chapterOff(c.chapter) || allOff(chapterIds(c)) }]">
        <span :class="['cb', selState(chapterIds(c))]" @click="toggleSel(chapterIds(c))"></span>
        <div class="fmain" @click="toggleOpen(c.chapter.id)">
          <div class="fname">{{ c.chapter.name }}<span v-if="chapterOff(c.chapter) || allOff(chapterIds(c))" class="badge b-off">off</span><span v-if="c.chapter.src" class="lich-mark" title="From a lichess study">♞</span></div>
          <div class="fmeta">
            {{ c.lines.length }} line{{ c.lines.length === 1 ? '' : 's' }}
            <template v-for="cc in [counts(chapterIds(c))]" :key="0">
              <span v-if="cc.due" class="t-due"> · {{ cc.due }} due</span>
              <span v-if="cc.bad" class="t-bad"> · {{ cc.bad }} missed today</span>
              <span v-if="cc.off" class="muted"> · {{ cc.off }} off</span>
            </template>
          </div>
        </div>
        <label class="switch" :title="c.chapter.disabled ? 'Enable chapter' : 'Disable chapter'">
          <input type="checkbox" :checked="!c.chapter.disabled" @change="setChapterDisabled(c.chapter, !c.chapter.disabled)" />
          <span></span>
        </label>
        <button class="icon dots" @click="menu = { kind: 'chapter', c }" aria-label="Chapter actions">⋯</button>
        <span class="chev" @click="toggleOpen(c.chapter.id)">{{ open.has(c.chapter.id) ? '▾' : '▸' }}</span>
      </div>

      <div v-if="open.has(c.chapter.id)" :class="['lines', { 'chapter-off': c.chapter.disabled }]">
        <div v-if="c.chapter.disabled" class="small muted">Chapter switched off: none of its lines is trained. The lines' own switches are kept for when you turn it back on.</div>
        <div class="lines-tools" v-if="chapterIds(c).length">
          <a href="#" @click.prevent="toggleGameEnabled(chapterIds(c))">{{ anyOn(chapterIds(c)) ? 'Disable all lines' : 'Enable all lines' }}</a>
        </div>
        <div v-for="r in rows(c)" :key="r.id + r.e.stored.title" :class="['lrow', { off: state.disabled[r.id] || c.chapter.disabled, untrainable: !r.trainable }]">
          <span v-if="r.trainable" :class="['cb', sel.has(r.id) ? 'all' : 'none']" @click="toggleSel([r.id])"></span>
          <span v-else class="cb-sp"></span>
          <div class="lmain" @click="r.trainable && toggleSel([r.id])">
            <div class="ltitle">{{ r.e.stored.title }}</div>
            <div class="ltext"><span class="lpre">{{ r.prefix }}</span> {{ r.rest }}</div>
            <div class="lstat" v-if="r.trainable">
              <span v-if="state.disabled[r.id]" class="badge b-off">off</span>
              <span v-else :class="['badge', lineBadge(state.stats[r.id], now).cls]">{{ lineBadge(state.stats[r.id], now).text }}</span>
              <span class="muted">{{ statText(r.id) }}</span>
              <span v-if="gamesOf(r.id)" class="gcount" title="Lichess games that followed this whole line">♟ {{ gamesOf(r.id) }}</span>
            </div>
            <div class="lstat muted" v-else>no move for your side</div>
          </div>
          <label v-if="r.trainable" class="switch" :title="state.disabled[r.id] ? 'Enable line' : 'Disable line'">
            <input type="checkbox" :checked="!state.disabled[r.id]" @change="toggleLine(r.id)" />
            <span></span>
          </label>
          <button class="icon dots" @click="menu = { kind: 'line', c, e: r.e }" aria-label="Line actions">⋯</button>
        </div>
        <div v-if="!c.lines.length" class="small muted">No line yet — import a PGN into this chapter or add lines from the explorer.</div>
      </div>
    </section>
    </template>
    </template>
    </template>
  </div>
</template>
