// Agent Walkthrough
//
//   vscode://agent-walkthrough.walkthrough/show?file=<abs path>&authority=…   one layout
//   vscode://agent-walkthrough.walkthrough/tour?file=<abs path>&authority=…   a story of steps
//   vscode://agent-walkthrough.walkthrough/go?file=<abs path>&step=<n>[&by=agent]  jump to a step
//   vscode://agent-walkthrough.walkthrough/refresh                             reload the Walkthroughs bar
//
// A running tour is live: when its tour.json changes (an agent working on it), the
// story and the current step update in place; with a live status the window follows
// tour.current until you navigate yourself.
//
// The Walkthroughs bar lists every <toursDir>/<slug>/tour.json (agents drop them
// there); click a step to jump to it.
//
// Every step splits the editor and opens its panes (files, highlighted ranges,
// diffs). The story of the step shows in the "Walkthrough" panel, with ◀ ▶ and a
// note field; notes are written next to the tour file as <name>.notes.json.
// Spec format: README.md.
const vscode = require('vscode');
const path = require('path');

const state = {
  tour: null, // { authority, title, root, steps: [...] }
  tourUri: null,
  index: 0,
  notes: {}, // step key → text (keyed by id/title, so notes stay on their step when a live tour inserts steps)
  decorations: [],
  view: null,
  panels: [], // diagram webview panels of the current step
  extUri: null,
  context: null,
  startedAt: 0,
  mtime: 0,       // of the running tour.json: polled, so an agent's rewrite shows up live
  follow: false,  // jump along with tour.current (the step the agent is working on)
  changed: new Set(), // steps rewritten since they were last shown
  updatedAt: null,
};
const LIVE = new Set(['planning', 'plan', 'in-progress', 'wip', 'live']);

// A step's identity: its "id", else act + title. Indexes shift when an agent inserts steps.
function stepKey(step, i) {
  return step?.id ?? (step?.title ? `${step.act ?? ''}·${step.title}` : `#${i}`);
}
const keyAt = (i) => stepKey(state.tour?.steps[i], i);

// Every write of the notes file goes through here, one at a time, so a note and a
// line comment saved at the same moment never overwrite each other.
let notesQueue = Promise.resolve();
function queued(fn) {
  const p = notesQueue.then(fn);
  notesQueue = p.catch(() => {});
  return p;
}

// ---------- layout ----------

function toUri(authority, file, root) {
  const abs = root && !file.startsWith('/') ? path.posix.join(root, file) : file;
  return authority ? vscode.Uri.from({ scheme: 'vscode-remote', authority, path: abs }) : vscode.Uri.file(abs);
}

function rangesOf(pane) {
  const line = (n) => Math.max(0, n - 1);
  const pairs = pane.ranges ?? (pane.start ? [[pane.start, pane.end ?? pane.start]] : []);
  return pairs.map(([s, e]) => new vscode.Range(line(s), 0, line(e ?? s), Number.MAX_SAFE_INTEGER));
}

// ---------- diagrams (Mermaid) ----------

function mermaidScript(webview, nonce) {
  const src = webview.asWebviewUri(vscode.Uri.joinPath(state.extUri, 'media', 'mermaid.min.js'));
  return `<script nonce="${nonce}" src="${src}"></script>
<script nonce="${nonce}">
  const dark = document.body.classList.contains('vscode-dark') || document.body.classList.contains('vscode-high-contrast');
  mermaid.initialize({ startOnLoad: false, theme: dark ? 'dark' : 'default', securityLevel: 'strict',
    sequence: { showSequenceNumbers: true, mirrorActors: false }, fontFamily: getComputedStyle(document.body).fontFamily });
  for (const code of document.querySelectorAll('code.language-mermaid')) {
    const div = document.createElement('div'); div.className = 'mermaid'; div.textContent = code.textContent;
    code.closest('pre').replaceWith(div);
  }
  mermaid.run({ querySelector: '.mermaid' }).then(() => window.dispatchEvent(new Event('mermaid-done')));
</script>`;
}

async function diagramSource(ctx, pane) {
  if (pane.diagram) return pane.diagram;
  const uri = toUri(ctx.authority, pane.diagramFile, ctx.root);
  return Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
}

async function openDiagramPane(ctx, pane, column) {
  const reveal = () => panel.reveal(column, true);
  const panel = vscode.window.createWebviewPanel(
    'walkthrough.diagram',
    pane.title ?? 'Diagram',
    { viewColumn: column, preserveFocus: true },
    { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(state.extUri, 'media')] },
  );
  state.panels.push(panel);
  panel.onDidDispose(() => (state.panels = state.panels.filter((p) => p !== panel)));
  const nonce = Math.random().toString(36).slice(2);
  const w = panel.webview;
  const csp = `default-src 'none'; style-src 'unsafe-inline' ${w.cspSource}; script-src 'nonce-${nonce}' ${w.cspSource}; img-src ${w.cspSource} data:; font-src ${w.cspSource};`;
  const source = await diagramSource(ctx, pane);
  setDiagramHtml(w, csp, nonce, source, pane);
  return reveal;
}

function setDiagramHtml(w, csp, nonce, source, pane) {
  w.html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
  html, body { height: 100%; margin: 0; overflow: hidden; background: var(--vscode-editor-background); color: var(--vscode-foreground); font-family: var(--vscode-font-family); }
  #stage { position: absolute; inset: 0; cursor: grab; }
  #stage.dragging { cursor: grabbing; }
  #content { transform-origin: 0 0; position: absolute; padding: 16px; }
  #tools { position: absolute; top: 8px; right: 8px; display: flex; gap: 4px; z-index: 1; }
  #tools button { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: 0; padding: 2px 8px; cursor: pointer; }
  #caption { position: absolute; left: 12px; bottom: 8px; opacity: .65; font-size: .9em; }
</style></head><body>
<div id="tools"><button id="zin">+</button><button id="zout">−</button><button id="fit">fit</button></div>
<div id="stage"><div id="content"><pre><code class="language-mermaid">${escapeHtml(source)}</code></pre></div></div>
<div id="caption">${escapeHtml(pane.caption ?? 'scroll = pan · ctrl/⌘ + scroll = zoom · drag = pan')}</div>
${mermaidScript(w, nonce)}
<script nonce="${nonce}">
  const stage = document.getElementById('stage'), content = document.getElementById('content');
  let s = 1, x = 0, y = 0, moved = false;   // moved: the user zoomed or panned, stop auto-fitting
  const apply = () => content.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + s + ')';
  const fit = () => {
    const svg = content.querySelector('svg'); if (!svg) return;
    svg.style.maxWidth = 'none';
    // mermaid sets width="100%": in this absolutely positioned box that is a 300px default,
    // so give the svg its natural size (the viewBox) before measuring
    const vb = svg.viewBox && svg.viewBox.baseVal;
    if (vb && vb.width && svg.getAttribute('width') === '100%') { svg.setAttribute('width', vb.width); svg.setAttribute('height', vb.height); }
    const r = svg.getBoundingClientRect(), W = stage.clientWidth, H = stage.clientHeight;
    s = Math.min((W - 32) / (r.width / s), (H - 32) / (r.height / s), 2); x = 0; y = 0; apply();
  };
  const zoom = (f, cx = stage.clientWidth / 2, cy = stage.clientHeight / 2) => { moved = true; x = cx - (cx - x) * f; y = cy - (cy - y) * f; s *= f; apply(); };
  window.addEventListener('mermaid-done', fit);
  // the pane often gets its final size after the diagram rendered: keep fitting until the user takes over
  new ResizeObserver(() => { if (!moved) fit(); }).observe(stage);
  document.getElementById('fit').onclick = () => { moved = false; fit(); };
  document.getElementById('zin').onclick = () => zoom(1.25);
  document.getElementById('zout').onclick = () => zoom(0.8);
  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) zoom(Math.exp(-e.deltaY / 300), e.clientX, e.clientY);
    else { moved = true; x -= e.deltaX; y -= e.deltaY; apply(); }
  }, { passive: false });
  let drag = null;
  stage.addEventListener('mousedown', (e) => { drag = [e.clientX - x, e.clientY - y]; stage.classList.add('dragging'); });
  window.addEventListener('mouseup', () => { drag = null; stage.classList.remove('dragging'); });
  window.addEventListener('mousemove', (e) => { if (drag) { moved = true; x = e.clientX - drag[0]; y = e.clientY - drag[1]; apply(); } });
</script></body></html>`;
}

async function openPane(ctx, pane, column) {
  if (pane.diagram || pane.diagramFile) return openDiagramPane(ctx, pane, column);
  const right = toUri(ctx.authority, pane.file, ctx.root);
  const ranges = rangesOf(pane);
  const options = { viewColumn: column, preview: false, preserveFocus: true };
  if (ranges[0]) options.selection = new vscode.Range(ranges[0].start, ranges[0].start);

  let reveal;
  if (pane.base) {
    const left = toUri(ctx.authority, pane.base, ctx.root);
    const title = pane.title ?? `${path.posix.basename(pane.file)} (${pane.baseLabel ?? 'base'} ↔ branch)`;
    reveal = () => vscode.commands.executeCommand('vscode.diff', left, right, title, options);
  } else {
    reveal = () => vscode.window.showTextDocument(right, options);
  }
  await reveal();
  if (!ranges.length) return reveal;

  const editor = vscode.window.visibleTextEditors.find(
    (e) => e.viewColumn === column && e.document.uri.toString() === right.toString(),
  );
  if (!editor) return reveal;
  const deco = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('editor.rangeHighlightBackground'),
    borderWidth: '0 0 0 3px',
    borderStyle: 'solid',
    borderColor: new vscode.ThemeColor('focusBorder'),
    overviewRulerColor: new vscode.ThemeColor('focusBorder'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  editor.setDecorations(deco, ranges);
  editor.revealRange(ranges[0], vscode.TextEditorRevealType.AtTop);
  state.decorations.push(deco);
  return reveal;
}

async function showLayout(ctx, spec) {
  state.decorations.forEach((d) => d.dispose());
  state.decorations = [];
  state.panels.forEach((p) => p.dispose());
  state.panels = [];
  const panes = spec.panes ?? [];
  if (!panes.length) return; // story only: keep what is open
  if (spec.closeOthers !== false) await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  // pane.group (1-based) stacks panes as tabs in one editor group; default: one group per pane
  const columns = panes.map((p, i) => p.group ?? i + 1);
  const groupCount = Math.max(1, ...columns);
  const layout = spec.layout ?? { orientation: 0, groups: Array.from({ length: groupCount }, () => ({})) };
  await vscode.commands.executeCommand('vscode.setEditorLayout', layout);
  const front = new Map(); // column → reveal fn of the tab to bring to the front
  for (let i = 0; i < panes.length; i++) {
    const reveal = await openPane(ctx, panes[i], columns[i]);
    if (!front.has(columns[i]) || panes[i].active) front.set(columns[i], reveal);
  }
  for (const reveal of front.values()) if (reveal) await reveal();
  await vscode.commands.executeCommand('workbench.action.focusFirstEditorGroup');
}

// ---------- tour ----------

const status = {
  prev: vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1000),
  label: vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 999),
  next: vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 998),
};
status.prev.text = '$(arrow-left)';
status.prev.command = 'walkthrough.prev';
status.next.text = '$(arrow-right)';
status.next.command = 'walkthrough.next';
status.switch = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 996);
status.switch.text = '$(arrow-swap) Walkthroughs';
status.switch.tooltip = 'Switch to another walkthrough, in its own window (Ctrl+Alt+T)';
status.switch.command = 'walkthrough.switch';
status.live = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 997);
status.live.command = 'walkthrough.toggleFollow';
function showLive() {
  const live = LIVE.has(state.tour?.status);
  if (!live) return status.live.hide();
  status.live.text = state.follow ? '$(broadcast) live' : '$(debug-pause) live (paused)';
  status.live.tooltip = state.follow ? 'Following the agent: click to stay where you are' : 'Click to follow the agent again';
  status.live.show();
}
status.label.command = 'walkthrough.story.focus';

function notesUri() {
  if (!state.tourUri) return null;
  return state.tourUri.with({ path: state.tourUri.path.replace(/(\.json)?$/, '.notes.json') });
}

function notesFrom(saved, steps) {
  const notes = {};
  for (const s of saved.steps ?? []) if (s.note) notes[s.key ?? stepKey(steps[s.index], s.index)] = s.note;
  return notes;
}

async function loadNotes() {
  state.notes = {};
  state.lastStep = 0;
  if (!notesUri()) return;
  const saved = await readNotesDoc();
  state.notes = notesFrom(saved, state.tour.steps);
  state.lastStep = saved.lastStep ?? 0;
}

// Merge with the file (the agent and other windows read and write it too) and only
// overwrite the note that changed here. A note whose step left the tour is kept.
function saveNotes(changed) {
  if (!notesUri() || !state.tour) return Promise.resolve();
  return queued(async () => {
    const saved = await readNotesDoc();
    for (const [k, note] of Object.entries(notesFrom(saved, state.tour.steps))) if (k !== changed) state.notes[k] = note;
    const steps = state.tour.steps;
    const indexOf = new Map(steps.map((s, i) => [stepKey(s, i), i]));
    const doc = {
      ...saved,
      tour: state.tour.title,
      savedAt: new Date().toISOString(),
      lastStep: state.index,
      steps: Object.entries(state.notes)
        .filter(([, note]) => note && note.trim())
        .map(([key, note]) => ({ index: indexOf.get(key) ?? null, key, title: steps[indexOf.get(key)]?.title ?? key, note }))
        .sort((a, b) => (a.index ?? 1e9) - (b.index ?? 1e9)),
    };
    await vscode.workspace.fs.writeFile(notesUri(), Buffer.from(JSON.stringify(doc, null, 2) + '\n'));
  });
}

async function goTo(index, { manual = false } = {}) {
  if (!state.tour) return;
  if (manual && state.follow && index !== state.tour.current) state.follow = false; // you took the wheel
  const steps = state.tour.steps;
  state.index = Math.min(Math.max(index, 0), steps.length - 1);
  const step = steps[state.index];
  status.label.text = `$(book) ${state.index + 1}/${steps.length} ${step.title}`;
  status.prev.show();
  status.label.show();
  status.next.show();
  state.changed.delete(state.index);
  showLive();
  await renderStory();
  await showLayout(state.tour, step);
  commentDecorations();
  saveNotes().catch(() => {});
  tours.refreshSoon();
}

async function startTour(tour, tourUri, step) {
  if (!Array.isArray(tour.steps) || !tour.steps.length) throw new Error('tour has no steps');
  const same = state.tour && tourUri && state.tourUri?.toString() === tourUri.toString();
  if (same && step === undefined && Date.now() - state.startedAt < 8000) return; // window autostart + URL
  state.tour = tour;
  state.tourUri = tourUri;
  state.startedAt = Date.now();
  state.changed = new Set();
  state.follow = LIVE.has(tour.status);
  log(`start ${tourUri?.path} step=${step} follow=${state.follow}`);
  state.mtime = tourUri ? (await vscode.workspace.fs.stat(tourUri)).mtime : 0;
  if (state.follow && Number.isInteger(tour.current) && step === undefined) step = tour.current;   // an explicit step wins
  await loadNotes();
  state.review = tourUri ? await readNotesDoc() : {};
  if (tourUri) {
    learnToursDir(tourUri);
    const opened = state.context.globalState.get('opened', {});
    opened[tourUri.toString()] = tour.updatedAt ?? 'yes';
    await state.context.globalState.update('opened', opened);
  }
  await vscode.commands.executeCommand('setContext', 'walkthrough.active', true);
  // room for the code: the explorer (primary side bar) starts closed; one click reopens it
  if (!state.sidebarClosed) { state.sidebarClosed = true; await vscode.commands.executeCommand('workbench.action.closeSidebar'); }
  await vscode.commands.executeCommand('walkthrough.story.focus');
  await goTo(step ?? state.lastStep ?? tour.start ?? 0);
}

// Diagnostics next to the tours (<toursDir>/.ext.log), so an agent can read what happened.
// One write at a time: two concurrent read-append-writes would drop a line.
let logQueue = Promise.resolve();
function log(msg) {
  const dir = state.tourUri ? state.tourUri.with({ path: path.posix.dirname(path.posix.dirname(state.tourUri.path)) }) : toursDirUri();
  if (!dir) return logQueue;
  const uri = dir.with({ path: path.posix.join(dir.path, '.ext.log') });
  const line = `${new Date().toISOString()} ${msg}\n`;
  logQueue = logQueue.then(async () => {
    let old = '';
    try { old = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8').slice(-20000); } catch { /* new */ }
    await vscode.workspace.fs.writeFile(uri, Buffer.from(old + line));
  }).catch(() => { /* never in the way */ });
  return logQueue;
}

// Live: an agent rewrites tour.json while you watch. Keep your place, re-open the
// current step only when it changed, mark the other rewritten steps, and follow
// tour.current while following is on.
async function pollTour() {
  if (!state.tour || !state.tourUri || state.polling) return;
  if (Date.now() < (state.typingUntil ?? 0)) return; // the user is typing a note: re-rendering would eat it
  state.polling = true;
  try {
    const { mtime } = await vscode.workspace.fs.stat(state.tourUri);
    if (mtime === state.mtime) return;
    log(`change ${path.posix.basename(path.posix.dirname(state.tourUri.path))} mtime ${state.mtime}→${mtime}`);
    let next;
    try { next = await readTour(state.tourUri); } catch (err) { return log(`unreadable tour, retrying: ${err.message}`); }   // half written: next poll
    if (!Array.isArray(next.steps) || !next.steps.length) return;
    state.mtime = mtime;   // only once it parsed: a half-written file is read again
    const old = state.tour;
    // steps are matched by identity (id, else act + title), so an inserted step does not
    // mark everything after it as changed or move you to another step
    const oldByKey = new Map(old.steps.map((st, i) => [stepKey(st, i), JSON.stringify(st)]));
    const changedNow = new Set();
    next.steps.forEach((st, i) => { if (oldByKey.get(stepKey(st, i)) !== JSON.stringify(st)) changedNow.add(i); });
    const shift = (set) => new Set([...set].map((i) => next.steps.findIndex((st, j) => stepKey(st, j) === stepKey(old.steps[i], i))).filter((i) => i >= 0));
    state.changed = new Set([...shift(state.changed), ...changedNow]);
    const hereKey = stepKey(old.steps[state.index], state.index);
    const here = next.steps.findIndex((st, i) => stepKey(st, i) === hereKey);
    const wasLive = LIVE.has(old.status);
    state.tour = next;
    state.updatedAt = new Date();
    if (!wasLive && LIVE.has(next.status)) state.follow = true;
    if (!LIVE.has(next.status)) state.follow = false;
    const target = state.follow && Number.isInteger(next.current) ? next.current : here >= 0 ? here : Math.min(state.index, next.steps.length - 1);
    log(`follow=${state.follow} current=${next.current} index=${state.index} → ${target} changed=[${[...state.changed]}]`);
    if (target !== state.index || changedNow.has(target)) await goTo(target);
    else { showLive(); await renderStory(); status.label.text = `$(book) ${state.index + 1}/${next.steps.length} ${next.steps[state.index].title}`; }
    tours.refreshSoon();
  } catch (err) {
    if (err.code === 'FileNotFound') {   // cleaned up or moved: stop following a tour that is gone
      log(`tour removed: ${state.tourUri.path}`);
      vscode.window.showInformationMessage('Walkthrough: this tour was removed.');
      await endTour();
    } else log(`poll error: ${err.message}`);
  } finally { state.polling = false; }
}

async function readTour(uri) {
  const tour = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8'));
  tour.authority = uri.scheme === 'vscode-remote' ? uri.authority : undefined;   // the files live where the tour lives
  return tour;
}

// ---------- human review: line comments, verdict, confirmation ----------
// Stored in the notes file next to the tour; the human-review skill turns them into a
// GitHub review. A comment on a base copy (…/base/…) is on the LEFT side of the diff.

async function readNotesDoc() {
  try { return JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(notesUri())).toString('utf8')); } catch { return {}; }
}

async function updateNotesDoc(fn) {
  const doc = await queued(async () => {
    const d = await readNotesDoc();
    fn(d);
    d.savedAt = new Date().toISOString();
    d.lastStep = state.index;
    await vscode.workspace.fs.writeFile(notesUri(), Buffer.from(JSON.stringify(d, null, 2) + '\n'));
    return d;
  });
  state.review = doc;
  commentDecorations();
  await renderStory();
}

async function commentOnSelection() {
  const editor = vscode.window.activeTextEditor;
  if (!state.tour || !editor) return vscode.window.showInformationMessage('Start a walkthrough and put the cursor in a file first.');
  const sel = editor.selection;
  const start = sel.start.line + 1;
  const end = sel.end.line + (sel.end.character === 0 && sel.end.line > sel.start.line ? 0 : 1);
  const file = editor.document.uri.path;
  const tourDir = path.posix.dirname(state.tourUri.path);
  const base = file.startsWith(`${tourDir}/base/`);
  const text = await vscode.window.showInputBox({
    title: `Comment on ${path.posix.basename(file)}:${start}${end > start ? `-${end}` : ''}${base ? ' (old version)' : ''}`,
    prompt: 'Your remark (any language: the agent writes the posted review, you confirm it first)',
    ignoreFocusOut: true,
  });
  if (!text) return;
  await updateNotesDoc((doc) => {
    doc.comments = doc.comments ?? [];
    doc.comments.push({ id: Date.now().toString(36), step: state.index, file: base ? file.slice(tourDir.length + 6) : file, side: base ? 'LEFT' : 'RIGHT', start, end, text });
  });
}

async function deleteComment(id) {
  await updateNotesDoc((doc) => { doc.comments = (doc.comments ?? []).filter((c) => c.id !== id); });
}

async function finishReview() {
  if (!state.tour?.review) return vscode.window.showInformationMessage('This walkthrough is not a review.');
  const pick = await vscode.window.showQuickPick(
    [
      { label: '$(check) Approve', event: 'APPROVE' },
      { label: '$(request-changes) Request changes', event: 'REQUEST_CHANGES' },
      { label: '$(comment) Comment only', event: 'COMMENT' },
    ],
    { title: 'Finish the review', ignoreFocusOut: true },
  );
  if (!pick) return;
  const summary = await vscode.window.showInputBox({ title: 'Overall remark (optional)', ignoreFocusOut: true });
  if (summary === undefined) return;
  await updateNotesDoc((doc) => { doc.verdict = { event: pick.event, summary, at: new Date().toISOString() }; delete doc.confirmed; delete doc.confirmedDraft; delete doc.confirmedTarget; });
  vscode.window.showInformationMessage('Review finished: the agent now prepares the GitHub review for you to confirm.');
}

// What you confirm is bound to the exact draft and to the PR and commit it is for;
// review.py refuses to post when any of them differs (or the PR got new commits).
async function confirmReview() {
  const r = state.tour?.review;
  const draft = r?.draft;
  if (!draft) return vscode.window.showInformationMessage('No draft to post yet.');
  const n = draft.comments?.length ?? 0;
  const target = { repo: r.repo, number: r.number, headSha: r.headSha };
  const body = String(draft.body ?? '').trim();
  const ok = await vscode.window.showWarningMessage(
    `Post this review on ${r.repo}#${r.number} under your name?`,
    {
      modal: true,
      detail: [
        `Verdict: ${draft.event}`,
        `Commit: ${String(r.headSha ?? '?').slice(0, 12)}`,
        `${n} line comment${n === 1 ? '' : 's'}, each shown in the Review draft step.`,
        body ? `Body:\n${body.length > 600 ? `${body.slice(0, 600)}…` : body}` : 'No body.',
      ].join('\n'),
    },
    'Post review',
  );
  if (ok !== 'Post review') return;
  // re-read: refuse if the agent changed the draft or its target while the dialog was open
  const fresh = (await readTour(state.tourUri)).review;
  if (JSON.stringify(fresh?.draft) !== JSON.stringify(draft) || JSON.stringify({ repo: fresh?.repo, number: fresh?.number, headSha: fresh?.headSha }) !== JSON.stringify(target)) {
    return vscode.window.showWarningMessage('The agent changed the draft just now: look at it again before you confirm.');
  }
  await updateNotesDoc((doc) => { doc.confirmed = draft.id; doc.confirmedDraft = draft; doc.confirmedTarget = target; });
  vscode.window.showInformationMessage('Confirmed: the agent posts the review.');
}

const commentDeco = vscode.window.createTextEditorDecorationType({
  gutterIconSize: 'contain',
  overviewRulerColor: new vscode.ThemeColor('charts.yellow'),
  overviewRulerLane: vscode.OverviewRulerLane.Right,
  backgroundColor: new vscode.ThemeColor('diffEditor.unchangedRegionBackground'),
});

function commentDecorations() {
  const comments = state.review?.comments ?? [];
  const tourDir = state.tourUri ? path.posix.dirname(state.tourUri.path) : '';
  for (const editor of vscode.window.visibleTextEditors) {
    const file = editor.document.uri.path;
    const mine = comments.filter((c) => (c.side === 'LEFT' ? `${tourDir}/base/${c.file}` : c.file) === file);
    editor.setDecorations(commentDeco, mine.map((c) => ({
      range: new vscode.Range(c.end - 1, 0, c.end - 1, 0),
      hoverMessage: c.text,
      renderOptions: { after: { contentText: `  💬 ${c.text.length > 60 ? `${c.text.slice(0, 60)}…` : c.text}`, color: new vscode.ThemeColor('charts.yellow') } },
    })));
  }
}

// ---------- Walkthroughs bar ----------

function learnToursDir(tourUri) {
  const dir = path.posix.dirname(path.posix.dirname(tourUri.path));
  state.context.globalState.update('toursDir', { scheme: tourUri.scheme, authority: tourUri.authority, path: dir });
  watchTours();
}

// The bar refreshes when an agent drops or rewrites a tour. Learned dirs are watched too.
function watchTours() {
  const dir = toursDirUri();
  if (!dir || state.watched === dir.toString()) return;
  state.watcher?.dispose();
  state.watched = dir.toString();
  state.watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(dir, '*/tour.json'));
  state.watcher.onDidCreate(() => tours.refreshSoon());
  state.watcher.onDidChange(() => tours.refreshSoon());
  state.watcher.onDidDelete(() => tours.refreshSoon());
}

function toursDirUri() {
  const cfg = vscode.workspace.getConfiguration('walkthrough');
  const dir = cfg.get('toursDir');
  if (dir) {
    const authority = cfg.get('authority') || vscode.workspace.workspaceFolders?.[0]?.uri.authority;
    return toUri(authority || undefined, dir);
  }
  const learned = state.context.globalState.get('toursDir');
  if (learned) return vscode.Uri.from(learned);
  // a local window before any tour was opened: the default folder `wt` uses
  if (!vscode.workspace.workspaceFolders?.[0]?.uri.authority) return vscode.Uri.file(path.join(require('os').homedir(), '.cache', 'walkthrough'));
  return null;
}

const STATUS_ICON = { ready: 'eye', review: 'eye', 'in-progress': 'sync', wip: 'sync', done: 'pass', merged: 'git-merge' };

class ToursProvider {
  constructor() {
    this.emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.emitter.event;
    this.timer = null;
    this.view = null;
  }
  refresh() { this.emitter.fire(); }
  refreshSoon() { clearTimeout(this.timer); this.timer = setTimeout(() => this.refresh(), 300); }

  async loadTours() {
    const dir = toursDirUri();
    if (!dir) return [];
    let entries = [];
    try { entries = await vscode.workspace.fs.readDirectory(dir); } catch { return []; }
    const opened = state.context.globalState.get('opened', {});
    const tours = [];
    for (const [name, type] of entries) {
      if (!(type & vscode.FileType.Directory)) continue;
      const uri = vscode.Uri.joinPath(dir, name, 'tour.json');
      try {
        const [tour, stat] = await Promise.all([readTour(uri), vscode.workspace.fs.stat(uri)]);
        let notes = {}, lastStep = 0;
        try {
          const n = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(dir, name, 'tour.notes.json'))).toString('utf8'));
          notes = notesFrom(n, tour.steps);
          lastStep = n.lastStep ?? 0;
        } catch { /* none */ }
        const isNew = opened[uri.toString()] === undefined || (tour.updatedAt && opened[uri.toString()] !== tour.updatedAt);
        tours.push({ uri, tour, mtime: stat.mtime, notes, lastStep, isNew, dir: vscode.Uri.joinPath(dir, name) });
      } catch { /* not a tour */ }
    }
    return tours.sort((a, b) => (Date.parse(b.tour.updatedAt ?? '') || b.mtime) - (Date.parse(a.tour.updatedAt ?? '') || a.mtime));
  }

  async getChildren(element) {
    if (element?.kind === 'tour') {
      const { tour, notes, lastStep, uri } = element.data;
      const active = state.tourUri?.toString() === uri.toString();
      return tour.steps.map((s, i) => ({ kind: 'step', data: element.data, index: i, here: active ? i === state.index : i === lastStep, noted: !!notes[stepKey(s, i)], title: s.title }));
    }
    const tours = await this.loadTours();
    if (this.view) {
      const fresh = tours.filter((t) => t.isNew).length;
      this.view.badge = fresh ? { value: fresh, tooltip: `${fresh} new walkthrough${fresh > 1 ? 's' : ''}` } : undefined;
      this.view.message = tours.length ? undefined : toursDirUri() ? 'No walkthroughs yet. Ask an agent to prepare one.' : 'Open one walkthrough first, or set walkthrough.toursDir.';
    }
    return tours.map((t) => ({ kind: 'tour', data: t }));
  }

  getTreeItem(el) {
    if (el.kind === 'tour') {
      const { tour, notes, isNew, uri, lastStep } = el.data;
      const active = state.tourUri?.toString() === uri.toString();
      const item = new vscode.TreeItem(tour.title ?? path.posix.basename(el.data.dir.path),
        active ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
      const n = tour.steps.filter((s, i) => notes[stepKey(s, i)]).length;
      item.description = [isNew ? '● new' : null, tour.status, `${lastStep + 1}/${tour.steps.length}`, n ? `✎${n}` : null].filter(Boolean).join(' · ');
      item.tooltip = new vscode.MarkdownString(`**${tour.title ?? ''}**\n\n${tour.summary ?? ''}${tour.window ? `\n\nWindow: *${tour.window}*` : ''}`);
      item.iconPath = new vscode.ThemeIcon(active ? 'play-circle' : STATUS_ICON[tour.status] ?? 'book');
      item.contextValue = tour.window || tour.folders?.length || tour.root ? 'tour.windowed' : 'tour';
      item.id = uri.toString();
      return item;
    }
    const item = new vscode.TreeItem(`${el.index + 1}. ${el.title}`);
    item.iconPath = new vscode.ThemeIcon(el.here ? 'arrow-right' : el.noted ? 'edit' : 'circle-small');
    item.description = el.noted ? 'note' : undefined;
    item.command = { command: 'walkthrough.openTour', title: 'Open step', arguments: [el.data.uri, el.index] };
    item.id = `${el.data.uri}#${el.index}`;
    return item;
  }
}

const tours = new ToursProvider();

// A tour with a "window" plays in its own window, with its own folders (worktrees) and
// colour. Opening it from another window opens (or focuses) that window, which then
// starts the tour itself through its walkthrough.autostart setting.
async function openTour(uriLike, step) {
  const uri = uriLike instanceof vscode.Uri ? uriLike : uriLike?.data?.uri;
  if (!uri) return;
  const tour = await readTour(uri);
  const own = ownTour();
  if (own !== uri.path && workspaceFor(tour, uri)) return openTourWindow(uri, tour, step);
  await startTour(tour, uri, step);
}

async function openInWindow(el) {
  const uri = el instanceof vscode.Uri ? el : el.data.uri;
  const tour = await readTour(uri);
  if (!workspaceFor(tour, uri)) return openTour(uri);
  return openTourWindow(uri, tour);
}

// Same colours as `wt` (names → hex; else stable per window name).
const COLOR_NAMES = {
  purple: '#7c3aed', violet: '#7c3aed', green: '#15803d', orange: '#c2410c', red: '#be123c', blue: '#1d4ed8',
  teal: '#0f766e', pink: '#a21caf', magenta: '#a21caf', cyan: '#0e7490', yellow: '#a16207', amber: '#a16207',
  gray: '#475569', grey: '#475569',
};
const PALETTE = ['#7c3aed', '#0f766e', '#b45309', '#be123c', '#1d4ed8', '#4d7c0f', '#a21caf', '#0e7490'];
function windowColor(tour) {
  const c = String(tour.color ?? '');
  if (COLOR_NAMES[c.toLowerCase()]) return COLOR_NAMES[c.toLowerCase()];
  if (/^#[0-9a-f]{6}$/i.test(c)) return c;
  return PALETTE[[...Buffer.from(tour.window, 'utf8')].reduce((a, b) => a + b, 0) % PALETTE.length];
}

function folderLabel(p) {
  const m = /\/([^/]+)\/\.claude\/worktrees\/([^/]+)\/?$/.exec(p);   // <repo>/.claude/worktrees/<name>
  return m ? `${m[1]} · ${m[2]}` : path.posix.basename(p);
}

// <toursDir>/<slug>/tour.json → <workspacesDir>/<slug>.code-workspace, the same file `wt` writes
// (walkthrough.workspacesDir, default <toursDir>/.workspaces).
// Every tour that names its folders gets its own window, also without a "window" name.
function workspacesDir(uri) {
  return vscode.workspace.getConfiguration('walkthrough').get('workspacesDir') || path.posix.join(path.posix.dirname(path.posix.dirname(uri.path)), '.workspaces');
}

function workspaceFor(tour, uri) {
  const folders = tour.folders?.length ? tour.folders : tour.root ? [tour.root] : [];
  if (!folders.length) return null;
  const dir = path.posix.dirname(uri.path);
  tour.window = tour.window ?? (tour.title ?? path.posix.basename(dir)).slice(0, 40);
  return { uri: uri.with({ path: path.posix.join(workspacesDir(uri), `${path.posix.basename(dir)}.code-workspace`) }), folders };
}

async function openTourWindow(uri, tour, step) {
  const ws = workspaceFor(tour, uri);
  // a worktree that was merged and removed: say so instead of an empty folder in the window
  const missing = [];
  for (const f of ws.folders) {
    try { await vscode.workspace.fs.stat(uri.with({ path: f })); } catch { missing.push(f); }
  }
  if (missing.length === ws.folders.length) {
    return vscode.window.showWarningMessage(`Walkthrough: the folders of this tour no longer exist (${missing.map(folderLabel).join(', ')}). Ask the agent to recreate the worktree.`);
  }
  if (missing.length) vscode.window.showWarningMessage(`Walkthrough: missing folder(s), left out: ${missing.map(folderLabel).join(', ')}`);
  ws.folders = ws.folders.filter((f) => !missing.includes(f));
  let doc = {};
  try { doc = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(ws.uri)).toString('utf8')); } catch { /* (re)create it */ }
  // folders come from the tour (an agent may have added a worktree); keep wt's labels for known paths
  const labels = new Map((doc.folders ?? []).map((f) => [f.path, f.name]));
  const color = windowColor(tour);
  doc.folders = ws.folders.map((p) => ({ path: p, name: labels.get(p) ?? folderLabel(p) }));
  doc.settings = {
    'window.title': `${tour.window} · \${activeEditorShort}\${separator}\${dirty}`,
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
    'workbench.colorCustomizations': {
      'titleBar.activeBackground': color, 'titleBar.activeForeground': '#ffffff',
      'titleBar.inactiveBackground': `${color}99`, 'titleBar.inactiveForeground': '#ffffffcc',
      'statusBar.background': color, 'statusBar.foreground': '#ffffff',
    },
    ...(doc.settings ?? {}),
    'walkthrough.toursDir': path.posix.dirname(path.posix.dirname(uri.path)),
    'walkthrough.workspacesDir': workspacesDir(uri),
    'walkthrough.autostart': uri.path,
  };
  await vscode.workspace.fs.createDirectory(ws.uri.with({ path: path.posix.dirname(ws.uri.path) }));
  await vscode.workspace.fs.writeFile(ws.uri, Buffer.from(JSON.stringify(doc, null, 2) + '\n'));
  // the clicked step: the new window resumes at lastStep (a live tour follows "current")
  if (step !== undefined) {
    const notes = uri.with({ path: uri.path.replace(/\.json$/, '.notes.json') });
    await queued(async () => {
      let n = {};
      try { n = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(notes)).toString('utf8')); } catch { /* none yet */ }
      n.lastStep = step;
      await vscode.workspace.fs.writeFile(notes, Buffer.from(JSON.stringify(n, null, 2) + '\n'));
    });
  }
  log(`open window ${ws.uri.path} step=${step}`);
  await vscode.commands.executeCommand('vscode.openFolder', ws.uri, { forceNewWindow: true });
}

// Quick switch: every tour, newest first; opens it in its own window.
async function switchTour() {
  const all = await tours.loadTours();
  if (!all.length) return vscode.window.showInformationMessage('No walkthroughs yet.');
  const own = ownTour();
  const pick = await vscode.window.showQuickPick(all.map((t) => ({
    label: `${t.uri.path === own ? '$(play-circle) ' : ''}${t.tour.title ?? path.posix.basename(t.dir.path)}`,
    description: [t.tour.status, `${t.tour.steps.length} steps`, new Date(Date.parse(t.tour.updatedAt ?? '') || t.mtime).toLocaleString().slice(0, 17)].filter(Boolean).join(' · '),
    detail: t.tour.window ? `window: ${t.tour.window} · ${(t.tour.folders ?? [t.tour.root]).filter(Boolean).map(folderLabel).join(', ')}` : 'plays in this window',
    uri: t.uri,
  })), { title: 'Switch walkthrough', matchOnDescription: true, matchOnDetail: true });
  if (pick) await openTour(pick.uri);
}

async function autostart() {
  const file = ownTour();
  if (!file) return;
  const authority = vscode.workspace.workspaceFile?.authority || vscode.workspace.workspaceFolders?.[0]?.uri.authority;
  try {
    // an untrusted (Restricted Mode) window plays its tour only from an approved tours folder
    if (!vscode.workspace.isTrusted) await approveTourFile(authority || undefined, file, { prompt: false });
    await openTour(toUri(authority || undefined, file));
  } catch (err) {
    log(`autostart ${file}: ${err.message}`);
    vscode.window.showWarningMessage(`Walkthrough autostart: ${err.message}`);
  }
}

async function endTour() {
  state.tour = null;
  state.tourUri = null;
  state.decorations.forEach((d) => d.dispose());
  state.decorations = [];
  Object.values(status).forEach((s) => s !== status.switch && s.hide());
  await vscode.commands.executeCommand('setContext', 'walkthrough.active', false);
  await renderStory();
}

// ---------- story panel ----------

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// markdown.api.render belongs to the built-in Markdown extension: right after a window
// (re)loads it may not be activated yet, so activate it first and never fail on it.
async function renderMarkdown(md) {
  try {
    await vscode.extensions.getExtension('vscode.markdown-language-features')?.activate();
    return await vscode.commands.executeCommand('markdown.api.render', md);
  } catch (err) {
    log(`markdown render failed: ${err.message}`);
    return `<pre style="white-space: pre-wrap">${escapeHtml(md)}</pre>`;
  }
}

function reviewPanel() {
  if (!state.tour?.review) return '';
  const r = state.tour.review, doc = state.review ?? {};
  const comments = (doc.comments ?? []).map((c) =>
    `<li><a href="open:${escapeHtml(c.side === 'LEFT' ? path.posix.join(path.posix.dirname(state.tourUri.path), 'base', c.file) : c.file)}#L${Number(c.start)}-L${Number(c.end)}">${escapeHtml(path.posix.basename(c.file))}:${Number(c.start)}</a> ${escapeHtml(c.text)} <button class="x" data-del="${escapeHtml(c.id)}" title="Delete">×</button></li>`).join('');
  const verdict = doc.verdict ? `<p>Verdict: <b>${escapeHtml(doc.verdict.event)}</b>${doc.verdict.summary ? ` · ${escapeHtml(doc.verdict.summary)}` : ''}</p>` : '';
  const confirmed = r.draft && doc.confirmed === r.draft.id;
  let actions = '';
  if (r.posted) actions = `<p>Posted: <a href="${/^https:\/\/github\.com\//.test(r.posted) ? escapeHtml(r.posted) : '#'}">${escapeHtml(r.posted)}</a></p>`;
  else if (confirmed) actions = '<p class="muted">Confirmed, the agent is posting…</p>';
  else {
    if (r.draft) actions += `<p class="muted">Draft ready: check the Review draft step.</p><button data-cmd="confirm">Post review on GitHub</button> `;
    actions += `<button data-cmd="finish" class="${r.draft ? 'secondary' : ''}">${doc.verdict ? 'Change verdict…' : 'Finish review…'}</button>`;
  }
  return `<div class="review"><h3>Review ${escapeHtml(r.repo)}#${escapeHtml(r.number)}</h3>
    <p class="muted">Select lines → <kbd>Ctrl+Alt+C</kbd> (or right-click → Comment) to comment.</p>
    <ul>${comments || '<li class="muted">No line comments yet.</li>'}</ul>
    ${verdict}${actions}</div>`;
}

async function renderStory() {
  const view = state.view;
  if (!view) return;
  const nonce = Math.random().toString(36).slice(2);
  const csp = `default-src 'none'; style-src 'unsafe-inline' ${view.webview.cspSource}; script-src 'nonce-${nonce}' ${view.webview.cspSource}; img-src ${view.webview.cspSource} data:; font-src ${view.webview.cspSource};`;

  let body;
  if (!state.tour) {
    body = `<p class="muted">No walkthrough running here. <button data-cmd="switch">⇄ Open a walkthrough</button></p>`;
  } else {
    const steps = state.tour.steps;
    const step = steps[state.index];
    const story = await renderMarkdown(step.story ?? '');
    const list = steps
      .map(
        (s, i) =>
          `<li class="${i === state.index ? 'current' : ''}${state.notes[keyAt(i)] ? ' noted' : ''}${state.changed.has(i) ? ' changed' : ''}${i === state.tour.current ? ' agent' : ''}" data-go="${i}">${escapeHtml(s.title)}</li>`,
      )
      .join('');
    body = `
      <header>
        <button data-cmd="prev" ${state.index === 0 ? 'disabled' : ''} title="Previous (Ctrl+Alt+←)">◀</button>
        <span class="pos">${state.index + 1} / ${steps.length}</span>
        <button data-cmd="next" ${state.index === steps.length - 1 ? 'disabled' : ''} title="Next (Ctrl+Alt+→)">▶</button>
        <h1>${escapeHtml(step.title)}</h1>
        <button data-cmd="switch" class="secondary" title="Another walkthrough, in its own window (Ctrl+Alt+T)">⇄ Other tour</button>
        <span class="tour">${LIVE.has(state.tour.status) ? `<span class="live">● ${escapeHtml(state.tour.status)}</span> ` : ''}${escapeHtml(state.tour.title ?? '')}${state.updatedAt ? ` <span class="muted">· updated ${state.updatedAt.toLocaleTimeString().slice(0, 5)}</span>` : ''}</span>
      </header>
      <main>
        <article>${story}</article>
        <aside>
          <ol>${list}</ol>
          ${reviewPanel()}
          <label for="note">Note on this step</label>
          <textarea id="note" placeholder="Question, doubt, change request… (saved automatically)">${escapeHtml(state.notes[keyAt(state.index)] ?? '')}</textarea>
          <span id="saved" class="muted"></span>
        </aside>
      </main>`;
  }

  view.webview.html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 0 12px 12px; }
  header { display: flex; align-items: center; gap: 8px; position: sticky; top: 0; background: var(--vscode-panel-background, var(--vscode-editor-background)); padding: 8px 0; border-bottom: 1px solid var(--vscode-panel-border); }
  header h1 { font-size: 1.15em; margin: 0 0 0 8px; }
  header .tour { margin-left: auto; opacity: .6; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: 0; padding: 3px 10px; border-radius: 2px; cursor: pointer; }
  button:disabled { opacity: .35; cursor: default; }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  .pos { font-variant-numeric: tabular-nums; opacity: .8; }
  main { display: grid; grid-template-columns: minmax(0, 1fr) 260px; gap: 20px; }
  article { line-height: 1.5; max-width: 80ch; }
  article code { font-family: var(--vscode-editor-font-family); background: var(--vscode-textCodeBlock-background); padding: 0 3px; border-radius: 3px; }
  article pre code { display: block; padding: 8px; overflow-x: auto; }
  article a { color: var(--vscode-textLink-foreground); }
  aside ol { padding-left: 20px; margin: 10px 0; }
  aside li { cursor: pointer; padding: 1px 0; opacity: .75; }
  aside li.current { opacity: 1; font-weight: 600; }
  aside li.noted::after { content: ' ✎'; color: var(--vscode-textLink-foreground); }
  aside li.changed::before { content: '● '; color: var(--vscode-charts-orange); }
  aside li.agent { color: var(--vscode-charts-green); }
  aside li.agent::after { content: ' ◀ agent'; font-size: .85em; opacity: .8; }
  .live { color: var(--vscode-charts-green); }
  .review { margin-top: 14px; border-top: 1px solid var(--vscode-panel-border); }
  .review h3 { font-size: 1em; margin: 10px 0 4px; }
  .review ul { padding-left: 16px; margin: 6px 0; }
  .review li { margin: 3px 0; }
  .review button.x { background: none; color: var(--vscode-errorForeground); padding: 0 4px; }
  kbd { border: 1px solid var(--vscode-panel-border); border-radius: 3px; padding: 0 3px; }
  aside label { display: block; margin-top: 12px; opacity: .8; }
  textarea { width: 100%; box-sizing: border-box; min-height: 90px; margin-top: 4px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, transparent); font-family: inherit; }
  .muted { opacity: .6; }
  .mermaid { margin: 10px 0; overflow-x: auto; }
  .mermaid svg { max-width: 100%; height: auto; }
</style></head><body>${body}
${state.tour ? mermaidScript(view.webview, nonce) : ''}
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  document.addEventListener('click', (e) => {
    // the story is the tour's own text: only its open: links act, never buttons it might contain
    const inStory = e.target.closest('article');
    const a = e.target.closest('a[href]');
    if (inStory) {
      if (a && a.getAttribute('href').startsWith('open:')) { e.preventDefault(); vscode.postMessage({ type: 'open', target: a.getAttribute('href').slice(5) }); }
      return;
    }
    const del = e.target.closest('[data-del]'); if (del) return vscode.postMessage({ type: 'delete', id: del.dataset.del });
    const b = e.target.closest('[data-cmd]'); if (b) return vscode.postMessage({ type: b.dataset.cmd });
    const li = e.target.closest('[data-go]'); if (li) return vscode.postMessage({ type: 'go', index: +li.dataset.go });
    if (a && a.getAttribute('href').startsWith('open:')) { e.preventDefault(); vscode.postMessage({ type: 'open', target: a.getAttribute('href').slice(5) }); }
  });
  const note = document.getElementById('note');
  let t = null;
  const flush = () => { if (t === null) return; clearTimeout(t); t = null; vscode.postMessage({ type: 'note', text: note.value }); document.getElementById('saved').textContent = 'saved'; };
  if (note) {
    note.addEventListener('input', () => {
      vscode.postMessage({ type: 'typing' });   // holds back live updates while you type
      clearTimeout(t);
      t = setTimeout(flush, 500);
    });
    note.addEventListener('focus', () => vscode.setState({ ...(vscode.getState() ?? {}), noteFocus: true }));
    note.addEventListener('blur', () => { flush(); vscode.setState({ ...(vscode.getState() ?? {}), noteFocus: false }); });
    if (vscode.getState()?.noteFocus) { note.focus(); note.setSelectionRange(note.value.length, note.value.length); }   // a live re-render keeps your cursor
  }
  document.addEventListener('keydown', (e) => {
    if (e.target === note) return;
    if (e.key === 'ArrowRight') vscode.postMessage({ type: 'next' });
    if (e.key === 'ArrowLeft') vscode.postMessage({ type: 'prev' });
  });
</script></body></html>`;
}

// open:path#L10-L20 from a story link: show it in the first editor group
async function openLink(target) {
  if (!state.tour) return;
  const [file, frag] = target.split('#');
  const m = /^L(\d+)(?:-L?(\d+))?$/.exec(frag ?? '');
  const pane = { file, ...(m ? { start: +m[1], end: m[2] ? +m[2] : +m[1] } : {}) };
  await openPane(state.tour, pane, vscode.ViewColumn.One);
}

class StoryProvider {
  resolveWebviewView(view) {
    state.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(state.extUri, 'media')] };
    view.onDidDispose(() => (state.view = null));
    view.webview.onDidReceiveMessage(async (msg) => {
      if (msg.type === 'next') await goTo(state.index + 1, { manual: true });
      if (msg.type === 'prev') await goTo(state.index - 1, { manual: true });
      if (msg.type === 'go') await goTo(msg.index, { manual: true });
      if (msg.type === 'open') await openLink(msg.target);
      if (msg.type === 'delete') await deleteComment(msg.id);
      if (msg.type === 'finish') await finishReview();
      if (msg.type === 'confirm') await confirmReview();
      if (msg.type === 'switch') await switchTour();
      if (msg.type === 'typing') state.typingUntil = Date.now() + 2500;
      if (msg.type === 'note') {
        const key = keyAt(state.index);
        state.notes[key] = msg.text;
        await saveNotes(key);
      }
    });
    renderStory();
  }
}

// ---------- entry points ----------

// A vscode:// link can come from any web page or app, so a tour only opens from a tours
// folder you approved: the configured walkthrough.toursDir, or one you allowed once here.
// A tour file is <toursDir>/<slug>/tour.json (or another .json in that slug folder).
function dirKey(authority, dir) { return `${authority || ''}|${dir}`; }

// The window's own tour (the workspace file `wt` wrote). Read straight from the workspace
// file so it is known in Restricted Mode too; it is only trusted after approveTourFile.
function ownTour() {
  const i = vscode.workspace.getConfiguration('walkthrough').inspect('autostart');
  return i?.workspaceValue ?? i?.workspaceFolderValue ?? i?.globalValue;
}

// The default tours folder, ~/.cache/walkthrough, is where only your own tools write.
const DEFAULT_TOURS = /^(\/Users\/[^/]+|\/home\/[^/]+|\/root)\/\.cache\/walkthrough$/;

async function approveTourFile(authority, file, { prompt = true } = {}) {
  const norm = path.posix.normalize(file);
  if (!file.startsWith('/') || norm !== file || !file.endsWith('.json')) throw new Error(`not an absolute, normalised .json path: ${file}`);
  const dir = path.posix.dirname(path.posix.dirname(file));
  const cfg = vscode.workspace.getConfiguration('walkthrough');   // in Restricted Mode: user settings only
  const configured = cfg.get('toursDir');
  const here = cfg.get('authority') || vscode.workspace.workspaceFolders?.[0]?.uri.authority || '';   // where this window's files are
  if (DEFAULT_TOURS.test(dir)) return;
  if (configured && path.posix.normalize(configured) === dir && (authority || '') === here) return;
  const approved = state.context.globalState.get('approvedTourDirs', []);
  if (approved.includes(dirKey(authority, dir))) return;
  if (!prompt) throw new Error(`tours from ${dir} are not allowed yet: open one with \`wt open\` and allow the folder`);
  const ok = await vscode.window.showWarningMessage(
    `Open walkthroughs from ${dir}${authority ? ` on ${authority}` : ''}?`,
    { modal: true, detail: `A link asked VS Code to open ${file}. Allow this only if an agent of yours writes its tours there; you are asked once per folder.` },
    'Allow');
  if (ok !== 'Allow') throw new Error(`tours from ${dir} are not allowed`);
  await state.context.globalState.update('approvedTourDirs', [...approved, dirKey(authority, dir)]);
}

async function readJson(uri) {
  const params = new URLSearchParams(uri.query);
  const file = params.get('file');
  if (!file) throw new Error('URI needs ?file=<path>[&authority=…]');
  const authority = params.get('authority') || undefined;
  await approveTourFile(authority, file);
  const fileUri = toUri(authority, file);
  return { json: JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(fileUri)).toString('utf8')), fileUri };
}

function activate(context) {
  state.extUri = context.extensionUri;
  state.context = context;
  tours.view = vscode.window.createTreeView('walkthrough.tours', { treeDataProvider: tours, showCollapseAll: true });
  context.subscriptions.push(tours.view);
  watchTours();
  context.subscriptions.push({ dispose: () => state.watcher?.dispose() });
  tours.view.onDidChangeVisibility((e) => e.visible && tours.refreshSoon());
  status.switch.show();
  autostart();
  checkForUpdates(context);
  const poll = setInterval(pollTour, 1500);
  context.subscriptions.push({ dispose: () => clearInterval(poll) });
  context.subscriptions.push(
    ...Object.values(status),
    vscode.window.registerWebviewViewProvider('walkthrough.story', new StoryProvider(), {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('walkthrough.next', () => goTo(state.index + 1, { manual: true })),
    vscode.commands.registerCommand('walkthrough.prev', () => goTo(state.index - 1, { manual: true })),
    vscode.commands.registerCommand('walkthrough.comment', commentOnSelection),
    vscode.commands.registerCommand('walkthrough.finishReview', finishReview),
    vscode.commands.registerCommand('walkthrough.confirmReview', confirmReview),
    vscode.window.onDidChangeVisibleTextEditors(() => commentDecorations()),
    vscode.commands.registerCommand('walkthrough.toggleFollow', () => {
      state.follow = !state.follow;
      if (state.follow && Number.isInteger(state.tour?.current)) return goTo(state.tour.current);
      showLive();
    }),
    vscode.commands.registerCommand('walkthrough.reshow', () => goTo(state.index)),
    vscode.commands.registerCommand('walkthrough.end', endTour),
    vscode.commands.registerCommand('walkthrough.refresh', () => tours.refresh()),
    vscode.commands.registerCommand('walkthrough.openTour', (u, step) => openTour(u, step)),
    vscode.commands.registerCommand('walkthrough.openInWindow', openInWindow),
    vscode.commands.registerCommand('walkthrough.switch', switchTour),
    vscode.commands.registerCommand('walkthrough.checkForUpdates', () => checkForUpdates(context, { manual: true })),
    vscode.commands.registerCommand('walkthrough.revealTours', () => vscode.commands.executeCommand('walkthrough.tours.focus')),
    vscode.window.registerUriHandler({
      async handleUri(uri) {
        try {
          if (uri.path === '/refresh') return tours.refresh();
          const { json, fileUri } = await readJson(uri);
          const params = new URLSearchParams(uri.query);
          json.authority = params.get('authority') || undefined;   // where the files are is decided by the link you approved, not by the tour
          // a tour with its own window plays only there (VS Code may hand the URL to
          // whichever window was last active); other tours play in any window without one
          const own = ownTour();
          const elsewhere = fileUri && !(own && own === fileUri.path) && (own || json.window);
          if (uri.path === '/go') {   // `wt go`: this tour, this step
            if (elsewhere) return log(`ignored /go for ${fileUri.path}: this window is ${own || 'not its window'}`);
            const step = Number(params.get('step') ?? 0);
            const byAgent = params.get('by') === 'agent';   // the agent takes you along: following stays as it was
            if (state.tourUri?.toString() === fileUri?.toString()) return goTo(step, { manual: !byAgent });
            return startTour(json, fileUri, step);
          }
          if (uri.path === '/show') await showLayout(json, json);
          else if (uri.path === '/tour') {
            if (elsewhere) return log(`ignored /tour for ${fileUri.path}: this window is ${own || 'not its window'}`);
            await startTour(json, fileUri);
          }
          else throw new Error(`unknown path ${uri.path}`);
        } catch (err) {
          log(`link ${uri.path}: ${err.message}`);
          vscode.window.showErrorMessage(`Walkthrough: ${err.message}`);
        }
      },
    }),
  );
}

// ---------- updates (GitHub releases, no marketplace needed) ----------

function newer(a, b) {   // is version a newer than b ("1.2.3")
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}

async function checkForUpdates(context, { manual = false } = {}) {
  if (!manual && !vscode.workspace.getConfiguration('walkthrough').get('checkForUpdates', true)) return;
  const last = context.globalState.get('updateCheckedAt', 0);
  if (!manual && Date.now() - last < 24 * 3600 * 1000) return;
  await context.globalState.update('updateCheckedAt', Date.now());
  const pkg = context.extension.packageJSON;
  let installing = false;   // offline at startup stays silent; a failed install you asked for does not
  const repo = String(pkg.repository?.url || pkg.repository || '').match(/github\.com\/([^/]+\/[^/.]+)/)?.[1];
  if (!repo) return;
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, { headers: { Accept: 'application/vnd.github+json' } });
    if (!res.ok) return manual && vscode.window.showInformationMessage(`Walkthrough: no release found (${res.status}).`);
    const rel = await res.json();
    const latest = String(rel.tag_name || '').replace(/^v/, '');
    if (!/^\d+\.\d+\.\d+$/.test(latest) || !newer(latest, pkg.version)) {
      return manual && vscode.window.showInformationMessage(`Walkthrough ${pkg.version} is the latest version.`);
    }
    const name = `walkthrough-${latest}.vsix`;
    const asset = (rel.assets || []).find((x) => x.name === name);
    const pick = await vscode.window.showInformationMessage(
      `Walkthrough ${latest} is available (you have ${pkg.version}).`, ...(asset ? ['Install'] : []), 'Release notes');
    if (pick === 'Release notes') return vscode.env.openExternal(vscode.Uri.parse(rel.html_url));
    if (pick !== 'Install') return;
    installing = true;
    // install only what GitHub lists for this release: exact name, sha256 digest, sane size
    const digest = /^sha256:([0-9a-f]{64})$/.exec(asset.digest || '')?.[1];
    if (!digest || !(asset.size > 0 && asset.size < 20e6)) throw new Error('the release asset has no sha256 digest; install it from the release page');
    const dl = await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(60000) });
    if (!dl.ok) throw new Error(`download failed (${dl.status})`);
    const bytes = Buffer.from(await dl.arrayBuffer());
    if (require('crypto').createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('download does not match the release checksum');
    const file = vscode.Uri.joinPath(context.globalStorageUri, name);
    await vscode.workspace.fs.createDirectory(context.globalStorageUri);
    await vscode.workspace.fs.writeFile(file, bytes);
    await vscode.commands.executeCommand('workbench.extensions.installExtension', file);
    const again = await vscode.window.showInformationMessage(`Walkthrough ${latest} installed.`, 'Reload window');
    if (again) vscode.commands.executeCommand('workbench.action.reloadWindow');
  } catch (err) {
    if (manual || installing) vscode.window.showErrorMessage(`Walkthrough: update failed: ${err.message}`);
  }
}

module.exports = { activate, deactivate() {} };
