import { CONFIG } from './config.js';
import { parseCSV, toCSV } from './lib/csv.js';
import { FIELDS, guessMapping, findHeaderRow, applyMapping } from './lib/mapping.js';
import { guessDayFirst } from './lib/dates.js';
import { computeRecaps } from './lib/stats.js';
import { encodePayload, memberPayload } from './lib/codec.js';
import { verifyUnlock, ed25519Supported, normalizeStudioName, cleanCode } from './lib/unlock.js';
import { safeUrl } from './lib/cards.js';
import { pickSampleMembers } from './lib/samples.js';
import { purchaseCovers } from './lib/purchase.js';
import { makeStudioImage } from './share.js';

const $ = (id) => document.getElementById(id);
const state = { header: [], rows: [], mapping: {}, result: null, unlocked: false, unlockCode: '', account: null, selected: null, shown: null, fileName: '' };
// The embedded payment form: its Stripe instance, the session being paid or checked, and the last one paid.
// opening: the form is on its way. completed: Stripe said the form finished, so Buy never comes back.
const pay = { checkout: null, session: '', paid: '', completed: '', opening: false };
const paying = () => pay.opening || !!pay.session;

document.querySelectorAll('[data-product-name]').forEach((e) => { e.textContent = CONFIG.productName; });

// ---------- Guided steps ----------
// One step shows at a time. A step is reachable once enable() opens it; Next goes to the following
// step when that one is open, and Back always works, except while the payment form is open.
// Each step gets a browser history entry, so the browser's back button moves between steps.
const STEPS = [1, 2, 3, 4, 5];
const STEP_NAMES = { 1: 'Upload', 2: 'Check the columns', 3: 'Make it yours', 4: 'Review who gets what', 5: 'Unlock and download' };
// trail[i] is the step shown at this page's history entry i; load tells this page's entries from a reload's.
const wiz = { current: 1, furthest: 1, ready: false, i: 0, trail: [1], load: Math.random().toString(36).slice(2) };
const stepOpen = (n) => n === 1 || $('step' + n).getAttribute('aria-disabled') !== 'true';
const entry = (n) => ({ step: n, i: wiz.i, load: wiz.load });

function paintWizard() {
  if (!wiz.ready) return;
  // If the step showing was closed (a new file, a broken column), fall back to the last open one before it.
  const was = wiz.current;
  while (wiz.current > 1 && !stepOpen(wiz.current)) wiz.current -= 1;
  const cur = wiz.current;
  wiz.furthest = Math.max(wiz.furthest, cur);
  while (wiz.furthest > cur && !stepOpen(wiz.furthest)) wiz.furthest -= 1;
  if (cur !== was) {
    wiz.trail[wiz.i] = cur;
    history.replaceState(entry(cur), '', '#step' + cur);
  }
  const locked = paying();
  const lostFocus = $('step' + was).contains(document.activeElement);
  STEPS.forEach((n) => { $('step' + n).hidden = n !== cur; });
  if (cur !== was && lostFocus) $('step' + cur).querySelector('h2').focus({ preventScroll: true });
  document.querySelectorAll('#wizard button').forEach((btn) => {
    const n = Number(btn.dataset.step);
    btn.disabled = n !== cur && (!stepOpen(n) || locked);
    // Steps behind the furthest one reached keep their check mark, even after jumping back.
    const reach = Math.max(cur, wiz.furthest);
    btn.classList.toggle('done', n !== cur && n < reach && stepOpen(n));
    btn.classList.toggle('seen', n !== cur && n === reach && stepOpen(n));
    btn.parentElement.classList.toggle('cur', n === cur);
    btn.parentElement.classList.toggle('done-line', n <= reach && stepOpen(n));
    if (n === cur) btn.setAttribute('aria-current', 'step'); else btn.removeAttribute('aria-current');
  });
  $('wizBack').hidden = cur === 1;
  $('wizBack').disabled = locked;
  const next = cur + 1;
  // Step 1 moves on by itself once a file loads, so Next only shows there after that.
  $('wizNext').hidden = cur === 5 || (cur === 1 && !stepOpen(2));
  $('wizNext').disabled = cur === 5 || !stepOpen(next);
  $('wizNext').firstChild.textContent = 'Next';
  $('wizNext').querySelector('.nx').textContent = cur === 5 ? '' : `: ${STEP_NAMES[next]}`;
  $('wizHint').textContent = locked && cur === 5
    ? (pay.checkout || pay.opening ? 'Finish or close the payment form to go back.' : 'Checking your payment. This takes a moment.')
    : cur === 2 && !stepOpen(3) && $('mapMsg').className === 'err' ? 'Fix the problem above to go on.' : '';
  // On step 1 before a file loads there is nothing to go back or on to, so the bar stays out of the way.
  $('wizNav').hidden = $('wizBack').hidden && $('wizNext').hidden && !$('wizHint').textContent;
  // The phone preview only has something to show from step 3 on.
  const solo = cur < 3;
  $('previewCol').hidden = solo;
  $('wizPeek').hidden = solo;
  $('flow').classList.toggle('solo', solo);
}

function show(n, focus) {
  const changed = n !== wiz.current;
  wiz.current = n;
  paintWizard();
  if (changed && focus) {
    window.scrollTo(0, 0);
    $('step' + n).querySelector('h2').focus({ preventScroll: true });
  }
}

function goStep(n, { focus = true } = {}) {
  if (!STEPS.includes(n) || !stepOpen(n) || (paying() && n !== wiz.current) || n === wiz.current) return;
  if (n < wiz.current) {
    // Going back: return to that step's own history entry if it has one, so browser back and forward stay in order.
    const j = wiz.trail.lastIndexOf(n, wiz.i);
    if (j >= 0 && j < wiz.i) { history.go(j - wiz.i); return; }
    wiz.trail[wiz.i] = n;
    history.replaceState(entry(n), '', '#step' + n);
  } else {
    wiz.i += 1;
    wiz.trail.length = wiz.i;
    wiz.trail.push(n);
    history.pushState(entry(n), '', '#step' + n);
  }
  show(n, focus);
}

// Step 5 stays usable while a payment form is open in it, whatever happens to the steps above.
function enable(id, on) {
  if (id === 'step5' && !on && paying()) return;
  const e = $(id); e.setAttribute('aria-disabled', on ? 'false' : 'true'); e.inert = !on;
  paintWizard();
}
['step2', 'step3', 'step4', 'step5'].forEach((id) => enable(id, false));
function setMsg(id, text, cls = '') { const e = $(id); e.textContent = text; e.className = cls; }

$('wizPeek').addEventListener('click', () => {
  $('previewCol').scrollIntoView({ behavior: 'smooth', block: 'start' });
  $('backEdit').focus({ preventScroll: true });
});
$('backEdit').addEventListener('click', () => {
  window.scrollTo({ top: 0, behavior: 'smooth' });
  $('step' + wiz.current).querySelector('h2').focus({ preventScroll: true });
});
$('wizBack').addEventListener('click', () => goStep(wiz.current - 1));
$('wizNext').addEventListener('click', () => goStep(wiz.current + 1));
$('wizard').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-step]');
  if (b) goStep(Number(b.dataset.step));
});
// The browser's back button moves between steps instead of leaving the page and losing the upload.
// Each step opens at the top, so the browser shouldn't restore an old scroll position over it.
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
history.replaceState(entry(1), '', location.pathname + location.search);
window.addEventListener('popstate', (e) => {
  const st = e.state;
  if (!st || st.load !== wiz.load) {
    // An entry from before a reload: keep showing the current step.
    history.replaceState(entry(wiz.current), '', '#step' + wiz.current);
    return;
  }
  if (paying() && st.step !== wiz.current) { history.go(wiz.i - st.i); return; } // undo the move
  wiz.i = st.i;
  const n = Number(st.step);
  if (stepOpen(n)) show(n, true);
  else {
    wiz.trail[wiz.i] = wiz.current;
    history.replaceState(entry(wiz.current), '', '#step' + wiz.current);
  }
});
wiz.ready = true;
paintWizard();

// ---------- Step 1: load a file ----------
function loadText(text, name) {
  if (paying()) { setMsg('fileMsg', 'Finish or close the payment form in step 5 before loading another file.', 'err'); return; }
  const all = parseCSV(text);
  if (all.length < 2) { setMsg('fileMsg', "That file doesn't look like a CSV with visits in it.", 'err'); return; }
  const hi = findHeaderRow(all);
  state.header = all[hi];
  state.rows = all.slice(hi + 1);
  state.mapping = guessMapping(state.header);
  state.fileName = name;
  state.selected = null;
  state.shown = null;
  shownSrc = '';
  shownStamp = '';
  yearsFilled = '';
  $('sYear').textContent = '';
  setMsg('fileMsg', `${name}: ${state.rows.length.toLocaleString('en-US')} rows read.`, 'ok');
  const dateCol = state.mapping.date;
  if (dateCol != null) $('dateOrder').value = guessDayFirst(state.rows.map((r) => r[dateCol])) ? 'dm' : 'md';
  setMsg('mapMsg', '');
  $('drop').querySelector('strong').textContent = 'Drop a different CSV here';
  renderMapping();
  enable('step2', true);
  recompute();
  goStep(2);
}

$('drop').addEventListener('click', () => $('file').click());
$('drop').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('file').click(); } });
$('file').addEventListener('change', (e) => readFile(e.target.files[0]));
$('drop').addEventListener('dragover', (e) => { e.preventDefault(); $('drop').classList.add('over'); });
$('drop').addEventListener('dragleave', () => $('drop').classList.remove('over'));
$('drop').addEventListener('drop', (e) => { e.preventDefault(); $('drop').classList.remove('over'); readFile(e.dataTransfer.files[0]); });

function readFile(f) {
  if (!f) return;
  if (/\.xlsx?$/i.test(f.name)) { setMsg('fileMsg', 'That is an Excel file. Open it and save it as CSV first.', 'err'); return; }
  if (f.size > 50 * 1024 * 1024) { setMsg('fileMsg', 'That file is over 50 MB. Export one year only.', 'err'); return; }
  // Excel on Windows often saves CSV as Windows-1252, which garbles names like José as UTF-8.
  f.arrayBuffer().then((buf) => {
    let text = new TextDecoder('utf-8').decode(buf);
    if (text.includes('\ufffd')) {
      try { text = new TextDecoder('windows-1252').decode(buf); } catch { /* keep utf-8 */ }
    }
    loadText(text, f.name);
  }, () => setMsg('fileMsg', "Couldn't read that file.", 'err'));
}

$('demoBtn').addEventListener('click', async () => {
  setMsg('fileMsg', 'Loading the sample studio...');
  const res = await fetch('samples/demo-studio.csv');
  loadText(await res.text(), 'Sample studio (made-up members)');
  if (!$('sName').value) {
    $('sName').value = 'Juniper Yoga + Pilates';
    $('sHandle').value = 'juniperyoga';
    $('sNote').value = 'Thank you for showing up for yourself this year. We loved every class with you.';
    $('sOffer').value = 'Bring a friend free to any class in January';
    $('sBook').value = 'https://example.com/book';
  }
  // The sample fills fields under More options, so show them.
  if ($('sHandle').value || $('sOffer').value) document.querySelector('#step3 details.more').open = true;
  recompute();
});

// ---------- Step 2: mapping ----------
// The fields that decide who a visit belongs to and when come first; the rest only add detail.
const MAP_MAIN = ['date', 'memberId', 'fullName', 'firstName', 'lastName', 'email'];
function renderMapping() {
  const main = $('mapping');
  const more = $('mappingMore');
  main.textContent = '';
  more.textContent = '';
  const ordered = [...MAP_MAIN.map((k) => FIELDS.find((f) => f.key === k)), ...FIELDS.filter((f) => !MAP_MAIN.includes(f.key))];
  for (const f of ordered) {
    const row = document.createElement('div');
    row.className = 'maprow';
    const label = document.createElement('label');
    label.textContent = f.label + (f.required ? ' (required)' : '');
    label.htmlFor = 'map_' + f.key;
    const sel = document.createElement('select');
    sel.id = 'map_' + f.key;
    const none = document.createElement('option');
    none.value = ''; none.textContent = 'Not in my file';
    sel.appendChild(none);
    state.header.forEach((h, i) => {
      const o = document.createElement('option');
      o.value = String(i);
      const sample = (state.rows.find((r) => r[i]) || [])[i] || '';
      const short = sample.length > 24 ? sample.slice(0, 23) + '…' : sample;
      o.textContent = `${h || 'Column ' + (i + 1)}${short ? ' (e.g. ' + short + ')' : ''}`;
      sel.appendChild(o);
    });
    sel.value = state.mapping[f.key] != null ? String(state.mapping[f.key]) : '';
    const paint = () => row.classList.toggle('unset', sel.value === '');
    paint();
    sel.addEventListener('change', () => {
      if (sel.value === '') delete state.mapping[f.key];
      else state.mapping[f.key] = Number(sel.value);
      paint();
      countMore();
      recompute();
    });
    row.append(label, sel);
    if (MAP_MAIN.includes(f.key)) main.appendChild(row);
    else more.appendChild(row);
  }
  countMore();
}
function countMore() {
  const sels = [...$('mappingMore').querySelectorAll('select')];
  $('mapMoreCount').textContent = `${sels.filter((x) => x.value !== '').length} of ${sels.length} found`;
}
$('dateOrder').addEventListener('change', () => recompute());

// ---------- Step 3: studio settings ----------
function studio() {
  return {
    name: $('sName').value.trim() || 'Your Studio',
    handle: $('sHandle').value.trim().replace(/^@/, ''),
    color: $('sColor').value,
    accent: $('sAccent').value,
    bookingUrl: safeUrl($('sBook').value.trim()) || '',
    note: $('sNote').value.trim(),
    offer: $('sOffer').value.trim(),
    year: Number($('sYear').value) || (state.result && state.result.summary.year),
  };
}
$('sBook').addEventListener('change', () => {
  const v = $('sBook').value.trim();
  const ok = safeUrl(v);
  if (ok) $('sBook').value = ok;
  $('sBook').setCustomValidity(v && !ok ? 'Use a full https:// link to your booking page.' : '');
  $('sBook').reportValidity();
});
['sName', 'sHandle', 'sColor', 'sAccent', 'sBook', 'sNote', 'sOffer', 'sShort'].forEach((id) => $(id).addEventListener('input', () => { refreshPreview(); if (id === 'sName') checkUnlock(); }));
['sMin', 'sMinutes', 'sYear'].forEach((id) => $(id).addEventListener('input', () => recompute()));

// ---------- Compute ----------
let timer = null;
function recompute() {
  clearTimeout(timer);
  timer = setTimeout(doCompute, 120);
}

function doCompute() {
  $('sMinVal').textContent = $('sMin').value;
  const m = state.mapping;
  const hasMember = m.memberId != null || m.email != null || m.fullName != null || m.firstName != null;
  if (m.date == null || !hasMember) {
    setMsg('mapMsg', 'Pick the class date column and at least one of member ID, email or name.', 'err');
    ['step3', 'step4', 'step5'].forEach((s) => enable(s, false));
    return;
  }
  const visits = applyMapping(state.rows, m, state.header);
  const yearPick = Number($('sYear').value) || undefined;
  const result = computeRecaps(visits, {
    year: yearPick,
    threshold: Number($('sMin').value),
    defaultMinutes: Number($('sMinutes').value) || 50,
    dayFirst: $('dateOrder').value === 'dm',
  });
  state.result = result;
  fillYears(visits, result.summary.year);
  const { summary } = result;
  if (!summary.members) {
    setMsg('mapMsg', `No past visits in ${summary.year} could be read. Pick another year, or check the date column and date order.`, 'err');
    ['step3', 'step4', 'step5'].forEach((s) => enable(s, false));
    return;
  }
  const noEmail = m.email == null;
  setMsg('mapMsg', `Looks good: ${summary.totalClasses.toLocaleString('en-US')} visits from ${summary.members} members in ${summary.year}.`
    + (noEmail ? ' There is no email column, so the download will list members by ID and name for you to match up in your email tool.' : ''), noEmail ? 'warn' : 'ok');
  ['step3', 'step4', 'step5'].forEach((s) => enable(s, true));
  const samples = pickSampleMembers(result.members);
  const selected = result.members.find((x) => x.key === state.selected);
  const keep = selected && (state.unlocked || samples.some((s) => s.key === selected.key));
  if (!keep) state.selected = samples[0] ? samples[0].key : null;
  renderSplit();
  renderMembers();
  checkUnlock();
  refreshPreview();
}

let yearsFilled = '';
function fillYears(visits, current) {
  const ys = new Set();
  const col = state.mapping.date;
  for (const r of state.rows.slice(0, 20000)) {
    const m = String(r[col] || '').match(/(19|20)\d{2}/);
    if (m) ys.add(Number(m[0]));
  }
  const list = [...ys].sort((a, b) => b - a);
  const key = list.join(',');
  if (key === yearsFilled) return;
  yearsFilled = key;
  const sel = $('sYear');
  sel.textContent = '';
  for (const y of list.length ? list : [current]) {
    const o = document.createElement('option');
    o.value = String(y); o.textContent = String(y);
    sel.appendChild(o);
  }
  sel.value = String(current);
}

function chip(label, n, note) {
  const c = document.createElement('span');
  c.className = 'chip';
  const b = document.createElement('b');
  b.textContent = n.toLocaleString('en-US');
  c.append(b, label);
  if (note) { const i = document.createElement('small'); i.textContent = note; c.append(i); }
  return c;
}

function renderSplit() {
  const s = state.result.summary;
  const box = $('split');
  box.textContent = '';
  box.append(
    chip('get a recap', s.recaps, s.packs ? `including ${s.packs.toLocaleString('en-US')} on packs or drop-ins` : ''),
    chip('get a welcome-back note', s.welcomes),
  );
  const p = s.problems;
  const bits = [];
  if (p.skippedStatus) bits.push(`${p.skippedStatus.toLocaleString('en-US')} cancellations or no-shows left out`);
  if (p.otherYear) bits.push(`${p.otherYear.toLocaleString('en-US')} visits from other years left out`);
  if (p.badDate) bits.push(`${p.badDate.toLocaleString('en-US')} rows with a date we couldn't read`);
  if (p.noMember) bits.push(`${p.noMember.toLocaleString('en-US')} rows with no member`);
  if (p.future) bits.push(`${p.future.toLocaleString('en-US')} upcoming bookings left out`);
  $('problems').textContent = bits.length ? bits.join('. ') + '.' : '';
}

function renderMembers() {
  const q = $('search').value.trim().toLowerCase();
  const body = $('members');
  body.textContent = '';
  const free = new Set(pickSampleMembers(state.result.members).map((m) => m.key));
  const match = state.result.members.filter((m) => !q || `${m.firstName} ${m.lastName} ${m.email}`.toLowerCase().includes(q));
  // While locked, the two free members go first so they're easy to find.
  const first = state.unlocked ? [] : match.filter((m) => free.has(m.key));
  const list = [...first, ...match.filter((m) => !first.includes(m))].slice(0, 300);
  for (const m of list) {
    const tr = document.createElement('tr');
    tr.className = 'pick' + (m.key === state.selected ? ' on' : '');
    const name = document.createElement('td'); name.textContent = `${m.firstName} ${m.lastName}`.trim() || m.email;
    const visits = document.createElement('td'); visits.className = 'n'; visits.textContent = String(m.total);
    const pm = document.createElement('td'); pm.className = 'n'; pm.textContent = m.perMonth.toFixed(1);
    const gets = document.createElement('td');
    const tag = document.createElement('span');
    tag.className = 'tag ' + (m.kind === 'recap' ? 'r' : 'w');
    tag.textContent = m.kind === 'recap' ? 'Recap' : 'Welcome back';
    gets.appendChild(tag);
    if (!state.unlocked && free.has(m.key)) {
      const f = document.createElement('span');
      f.className = 'tag free'; f.textContent = 'Free';
      gets.append(' ', f);
    }
    tr.append(name, visits, pm, gets);
    tr.addEventListener('click', () => { state.selected = m.key; renderMembers(); refreshPreview(); });
    body.appendChild(tr);
  }
}
$('search').addEventListener('input', renderMembers);

function linkBase() {
  return new URL('r.html', location.href).href.split('#')[0];
}

function linkOptions() {
  // Sample links stay clean while locked. An unlocked studio is clean too.
  return { preview: false, short: $('sShort').checked, unlockCode: CONFIG.signedLinks ? state.unlockCode : '' };
}

const nameOf = (m) => (m ? (`${m.firstName} ${m.lastName}`.trim() || m.email) : '');
// The caption under the phone: whose recap is showing, and why it isn't the one picked when that one is locked.
function lockedLine(member, shown) {
  const who = nameOf(member);
  const sample = shown ? `Showing ${shown.firstName || nameOf(shown)}, a free sample. ` : '';
  return sample + (who ? `${who}'s recap unlocks in step 5.` : 'The rest unlock in step 5.');
}
function shownLine(m, open) {
  const what = m.kind === 'recap' ? 'recap' : 'welcome-back note';
  return `${m.firstName || nameOf(m)}'s ${what}${open && !state.unlocked ? ' (free)' : ''}`;
}

let previewTimer = null;
let previewSeq = 0;
let shownSrc = '';
let shownStamp = '';
function studioStamp() {
  const s = studio();
  return JSON.stringify([s.name, s.handle, s.color, s.accent, s.bookingUrl, s.note, s.offer, s.year, $('sShort').checked, state.unlockCode]);
}
function refreshPreview() {
  clearTimeout(previewTimer);
  const seq = ++previewSeq;
  previewTimer = setTimeout(async () => {
    if (seq !== previewSeq || !state.result) return;
    const samples = pickSampleMembers(state.result.members);
    const isSample = (key) => samples.some((s) => s.key === key);
    const selected = state.result.members.find((x) => x.key === state.selected);
    const open = !!selected && (state.unlocked || isSample(selected.key));
    let m = open ? selected : state.result.members.find((x) => x.key === state.shown && isSample(x.key));
    if (!m) m = samples[0];
    if (!m) return;
    // A locked row that isn't a sample only changes the caption. Rebuilding the
    // link would reload the phone even when the sample on screen is unchanged.
    const stamp = studioStamp();
    if (!open && state.shown === m.key && shownStamp === stamp) {
      $('previewName').textContent = selected ? lockedLine(selected, m) : shownLine(m, true);
      return;
    }
    const src = linkBase() + '#' + await encodePayload(memberPayload(m, studio(), linkOptions()));
    if (seq !== previewSeq) return;
    state.shown = m.key;
    shownStamp = stamp;
    if (shownSrc !== src) { shownSrc = src; $('preview').src = src; }
    $('previewName').textContent = open || !selected ? shownLine(m, true) : lockedLine(selected, m);
  }, 150);
}

// ---------- Account, checkout, and the unlock code ----------
function typedStudioName() { return $('sName').value.trim(); }

function paidForThisStudio() {
  const purchases = state.account && state.account.purchases;
  return purchaseCovers(purchases, typedStudioName(), studio().year);
}

function paintAccount() {
  paintWizard();
  const email = state.account && state.account.email;
  const paid = paidForThisStudio();
  if (email) {
    $('accountMsg').textContent = `Signed in as ${email}.`;
    $('signInRow').hidden = true;
    $('paidHint').textContent = `Paid with another email? Paste the unlock code from your receipt email.`;
  } else {
    $('accountMsg').textContent = '';
    $('signInRow').hidden = false;
    $('paidHint').textContent = 'Sign in with the email you paid with and the full list unlocks here. Or paste the unlock code from your receipt email.';
  }
  const n = state.result && state.result.summary.members;
  $('buyList').textContent = n ? `Unlock all ${n.toLocaleString('en-US')} links for ${CONFIG.price}` : `Unlock the rest for ${CONFIG.price}`;
  const name = typedStudioName();
  const year = studio().year;
  $('buyFor').textContent = normalizeStudioName(name)
    ? `This unlocks "${name}" for ${year}. Members see that name on their recaps, so check the spelling first.`
    : 'Add your studio name first: go back to step 3, Make it yours.';
  const done = paid || state.unlocked;
  // Before unlock, the main action is paying; the free links are a side option and the studio image waits.
  const full = state.unlocked;
  $('dlLinks').className = full ? '' : 'secondary';
  $('dlLinks').textContent = full ? (n ? `Download all ${n.toLocaleString('en-US')} member links (CSV)` : 'Download member links (CSV)') : 'Download the 2 free links (CSV)';
  $('dlStudio').hidden = !full;
  $('buyBox').hidden = done || paying() || !!pay.paid || !!pay.completed;
  $('paidBox').hidden = done;
}

async function refreshAccount() {
  try {
    const res = await fetch('/api/me');
    state.account = res.ok ? await res.json() : null;
  } catch {
    state.account = null;
  }
  paintAccount();
  await checkUnlock();
}

function buyerEmail() {
  return ((state.account && state.account.email) || $('buyerEmail').value || '').trim();
}

function validBuyerEmail(email) {
  return email.length > 0 && email.length <= 200 && !/\s/.test(email) && email.split('@').length === 2 && email[0] !== '@' && !email.endsWith('@');
}

// ---------- Paying inside the page ----------
// Stripe's card form opens in step 5 (embedded Checkout), so the owner never leaves this page and
// their upload, columns and settings stay loaded. While it is open, /api/checkout-status is asked
// every few seconds; once Stripe says the session is paid it returns the unlock code and the page
// unlocks itself. The webhook emails the same code as a backup.
const STRIPE_JS = 'https://js.stripe.com/endive/stripe.js'; // matches STRIPE_VERSION in server/stripe.js
const POLL_MS = 4000;
const FAST_POLL_MS = 1500; // after Stripe says the form is done
const POLL_LIMIT_MS = 45 * 60 * 1000;
const WATCH_AFTER_CLOSE_MS = 2 * 60 * 1000;
const EMAIL_FALLBACK = 'If you paid, your unlock code is on its way by email. Paste it under Already paid below.';
let pollTimer = null;
let pollStarted = 0;
let pollLimit = POLL_LIMIT_MS;
let stripeJs = null;
let statusPromise = null;
let statusStartedAt = 0;
const STATUS_TIMEOUT_MS = 15000;
let statusFails = 0;
let formDone = false;

function loadStripeJs() {
  if (window.Stripe) return Promise.resolve(window.Stripe);
  if (!stripeJs) {
    stripeJs = new Promise((resolve, reject) => {
      const tag = document.createElement('script');
      tag.src = STRIPE_JS;
      const fail = (why) => { stripeJs = null; tag.remove(); reject(new Error(why)); };
      tag.onload = () => (window.Stripe ? resolve(window.Stripe) : fail('no Stripe'));
      tag.onerror = () => fail('Stripe.js did not load');
      document.head.appendChild(tag);
    });
  }
  return stripeJs;
}

// The code is made for the name and year on the checkout, so they can't change while it is open.
// Step 2 is frozen too while paying, since remapping the date column can rebuild the year list.
// After a payment the name and year stay locked, because the code only works for them.
function lockStudio(on) {
  const keep = on || !!pay.paid;
  $('sName').disabled = keep;
  $('sYear').disabled = keep;
  $('step2').inert = on;
}

function stopPolling() {
  clearTimeout(pollTimer);
  pollTimer = null;
}

// Removes the form. With keepWatching, the session is still checked for a while (see payCancel).
function closeCheckout({ keepWatching = false } = {}) {
  if (pay.checkout) { try { pay.checkout.destroy(); } catch { /* already gone */ } }
  pay.checkout = null;
  $('payBox').hidden = true;
  if (!keepWatching) {
    stopPolling();
    pay.session = '';
    lockStudio(false);
  }
  paintAccount();
}

function stopWithEmailFallback(text = EMAIL_FALLBACK) {
  if (formDone && pay.session) pay.completed = pay.session; // keeps Buy hidden
  closeCheckout();
  setMsg('buyMsg', text, 'hint');
  $('paidBox').open = true;
}

async function applyPaid(data, id) {
  // The studio name and year were locked while paying, so they normally match already.
  if (normalizeStudioName(typedStudioName()) !== normalizeStudioName(data.studioName)) $('sName').value = data.studioName;
  if (String(studio().year) !== String(data.year)) {
    if (![...$('sYear').options].some((o) => o.value === String(data.year))) $('sYear').add(new Option(String(data.year), String(data.year)));
    $('sYear').value = String(data.year);
    doCompute();
  }
  $('code').value = data.code;
  pay.paid = id;
  try { await checkUnlock(); } finally { closeCheckout(); }
  if (state.unlocked) {
    setMsg('buyMsg', 'Paid, thank you. Everything is unlocked, so download your links below. Your receipt and unlock code are also on their way to your email, in case you come back later.', 'ok');
    $('dlLinks').scrollIntoView({ behavior: 'smooth', block: 'center' });
  } else {
    setMsg('buyMsg', `Payment received for "${data.studioName}", ${data.year}, but this page couldn't unlock with it. Your code is filled in under Already paid and is also in your email.`, 'err');
    $('paidBox').open = true;
  }
}

// One status check at a time; callers share the answer. Returns 'paid', 'open' (not paid, form still
// usable), 'processing' (finished but the money hasn't cleared), 'error' (couldn't tell) or 'stop'.
function checkPaid() {
  if (statusPromise) return statusPromise;
  const id = pay.session;
  if (!id) return Promise.resolve('stop');
  statusStartedAt = Date.now();
  statusPromise = (async () => {
    let res, data;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), STATUS_TIMEOUT_MS);
    try {
      res = await fetch('/api/checkout-status?session_id=' + encodeURIComponent(id), { cache: 'no-store', signal: abort.signal });
      data = await res.json().catch(() => ({}));
    } catch {
      statusFails += 1;
      return 'error';
    } finally {
      clearTimeout(timer);
    }
    if (id !== pay.session) return 'stop'; // a newer checkout replaced this one
    if (res.status === 403) {
      stopWithEmailFallback("This site isn't taking test payments right now, so it can't unlock from one.");
      return 'stop';
    }
    if (res.status === 400 || res.status === 404) {
      stopWithEmailFallback();
      return 'stop';
    }
    if (!res.ok) { statusFails += 1; return 'error'; }
    statusFails = 0;
    if (data.paid === true && typeof data.code === 'string') {
      await applyPaid(data, id);
      return 'paid';
    }
    return data.status === 'complete' ? 'processing' : 'open';
  })().finally(() => { statusPromise = null; });
  return statusPromise;
}

// An answer from a request sent before now, e.g. a poll that left just before the payment finished,
// may be out of date: wait for it, then ask again.
async function checkPaidNow() {
  const asked = Date.now();
  if (statusPromise && statusStartedAt < asked) {
    const r = await statusPromise;
    if (r === 'paid' || r === 'stop') return r;
  }
  return checkPaid();
}

function schedulePoll(delay = formDone ? FAST_POLL_MS : POLL_MS) {
  stopPolling();
  if (!pay.session) return;
  pollTimer = setTimeout(async () => {
    const r = await checkPaid();
    if (r === 'paid' || r === 'stop' || !pay.session) return;
    const watching = !pay.checkout; // the form was closed before the answer was clear
    if (watching && r === 'open' && !formDone) {
      closeCheckout();
      setMsg('buyMsg', 'Payment form closed. Your two samples are still here.', 'hint');
      return;
    }
    if (Date.now() - pollStarted > pollLimit || ((formDone || watching) && statusFails >= 3)) {
      stopWithEmailFallback();
      return;
    }
    schedulePoll();
  }, delay);
}

$('buyList').addEventListener('click', async () => {
  if (!state.result || paying() || pay.paid || pay.completed) return;
  const name = typedStudioName();
  const year = studio().year;
  if (!normalizeStudioName(name)) { setMsg('buyMsg', 'Add your studio name first: go back to step 3, Make it yours.', 'err'); return; }
  if (!year) { setMsg('buyMsg', 'Pick a year in step 2 first.', 'err'); return; }
  const email = (state.account && state.account.email) || '';
  $('buyList').disabled = true;
  pay.opening = true;
  lockStudio(true);
  paintWizard();
  setMsg('buyMsg', 'Opening the payment form...');
  try {
    const res = await fetch('/api/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(email ? { studioName: name, year, email } : { studioName: name, year }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || typeof data.clientSecret !== 'string' || typeof data.sessionId !== 'string' || typeof data.publishableKey !== 'string') {
      setMsg('buyMsg', res.status === 500 ? "Checkout isn't set up on this site yet."
        : res.status === 400 ? "That studio name or year can't be used for a code. Check the name in step 3 and the year in step 2."
          : "The payment form didn't open. Try again.", 'err');
      lockStudio(false);
      return;
    }
    const Stripe = await loadStripeJs();
    const stripe = Stripe(data.publishableKey);
    if (state.unlocked) throw new Error('unlocked meanwhile');
    pay.checkout = await stripe.createEmbeddedCheckoutPage({
      fetchClientSecret: async () => data.clientSecret,
      onComplete: () => {
        formDone = true;
        pay.completed = pay.session;
        setMsg('buyMsg', 'Payment received, unlocking...');
        schedulePoll(0);
      },
    });
    pay.session = data.sessionId;
    pay.opening = false;
    pollStarted = Date.now();
    pollLimit = POLL_LIMIT_MS;
    statusFails = 0;
    formDone = false;
    $('payBox').hidden = false;
    paintAccount();
    pay.checkout.mount('#checkout');
    setMsg('buyMsg', '');
    $('payBox').scrollIntoView({ behavior: 'smooth', block: 'start' });
    schedulePoll();
  } catch {
    const wasOpening = pay.opening;
    pay.opening = false;
    if (state.unlocked) setMsg('buyMsg', '');
    else setMsg('buyMsg', "The payment form didn't open. Check your connection and try again.", 'err');
    if (pay.checkout) closeCheckout();
    else if (wasOpening) { lockStudio(false); paintAccount(); }
  } finally {
    pay.opening = false;
    $('buyList').disabled = false;
    paintWizard();
  }
});

$('payCancel').addEventListener('click', async () => {
  // Wait for a real answer first, so closing right after paying still unlocks.
  const r = await checkPaidNow();
  if (r === 'paid' || r === 'stop') return;
  if (r === 'open' && !formDone) {
    closeCheckout();
    setMsg('buyMsg', 'Payment form closed. Your two samples are still here.', 'hint');
    return;
  }
  // Paid but still clearing, or the check failed: keep checking quietly, and keep Buy hidden meanwhile.
  if (r === 'processing') pay.completed = pay.session;
  closeCheckout({ keepWatching: true });
  pollStarted = Date.now();
  pollLimit = WATCH_AFTER_CLOSE_MS;
  setMsg('buyMsg', 'Checking whether your payment went through...');
  schedulePoll(FAST_POLL_MS);
});

$('signInBtn').addEventListener('click', async () => {
  const email = buyerEmail();
  if (!validBuyerEmail(email)) { setMsg('paidMsg', 'Add the email you paid with.', 'err'); return; }
  $('signInBtn').disabled = true;
  setMsg('paidMsg', 'Sending a sign-in link...');
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    if (res.ok) setMsg('paidMsg', `Check ${email} for a sign-in link. It expires in 15 minutes.`, 'ok');
    else if (res.status === 500) setMsg('paidMsg', "Sign-in isn't set up on this site yet.", 'err');
    else setMsg('paidMsg', "The sign-in email didn't send. Try again.", 'err');
  } catch {
    setMsg('paidMsg', "The sign-in email didn't send. Try again.", 'err');
  }
  $('signInBtn').disabled = false;
});

let unlockSeq = 0;
async function checkUnlock() {
  const seq = ++unlockSeq;
  const code = $('code').value.trim();
  const s = studio();
  const paid = paidForThisStudio();
  let codeOk = false, msg = '', cls = '';
  if (paid && !code) {
    msg = `Unlocked for ${s.name}, ${s.year}.`; cls = 'ok';
  } else if (!CONFIG.unlockPublicKey) {
    if (!paid && state.result) { msg = 'Unlocking isn\'t set up on this site yet, so only two sample members are ready to view and send.'; cls = 'hint'; }
  } else if (!code) {
    msg = '';
  } else if (!normalizeStudioName(typedStudioName())) {
    msg = 'Add your studio name first: go back to step 3, Make it yours.'; cls = 'err';
  } else if (!(await ed25519Supported())) {
    msg = 'This browser is too old to check unlock codes. Update it, or use a current Chrome, Safari, Edge or Firefox.'; cls = 'err';
  } else {
    codeOk = await verifyUnlock(code, s.name, s.year, CONFIG.unlockPublicKey);
    if (codeOk) { msg = `Unlocked for ${s.name}, ${s.year}.`; cls = 'ok'; }
    else if (paid) { msg = `That code doesn't match, but ${s.name} ${s.year} is already paid, so the full list is unlocked.`; cls = 'ok'; }
    else { msg = 'That code doesn\'t match this studio name and year. Check both match your code email: the name as you typed it when you paid, and the year you picked.'; cls = 'err'; }
  }
  if (seq !== unlockSeq) return; // a newer check started while this one ran
  const ok = codeOk || paid;
  const newCode = codeOk ? cleanCode(code) : '';
  if (ok !== state.unlocked || newCode !== state.unlockCode) { state.unlocked = ok; state.unlockCode = newCode; refreshPreview(); }
  setMsg('unlockMsg', msg, cls);
  // Unlocked another way (a pasted code, a sign-in) while the payment form is open: close it.
  if (state.unlocked && pay.session && !pay.paid && !pay.completed) closeCheckout();
  paintAccount();
}
$('unlockBtn').addEventListener('click', checkUnlock);
$('code').addEventListener('change', checkUnlock);

refreshAccount();

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function slug(s) { return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'studio'; }

$('dlLinks').addEventListener('click', async () => {
  if (!state.result) return;
  await checkUnlock();
  const s = studio();
  const short = $('sShort').checked;
  const base = linkBase();
  const rows = [['email', 'first_name', 'last_name', 'member_id', 'message', 'classes', 'link']];
  const list = state.unlocked ? state.result.members : pickSampleMembers(state.result.members);
  for (const m of list) {
    const link = base + '#' + (await encodePayload(memberPayload(m, s, linkOptions())));
    const id = m.key.startsWith('id:') ? m.key.slice(3) : '';
    rows.push([m.email, m.firstName, m.lastName, id, m.kind === 'recap' ? 'recap' : 'welcome_back', m.kind === 'recap' ? m.total : '', link]);
  }
  const noEmail = list.filter((m) => !m.email).length;
  // The BOM makes Excel read accented names correctly.
  download(new Blob(['\ufeff' + toCSV(rows)], { type: 'text/csv;charset=utf-8' }), `${slug(s.name)}-${s.year}-recap-links${state.unlocked ? '' : '-sample'}.csv`);
  const extra = state.unlocked ? '' : ' These are the sample links. The rest download after unlock.';
  setMsg('unlockMsg', `${rows.length - 1} links downloaded${noEmail ? `; ${noEmail} have no email in your export, so match them by member ID or name` : ''}.${extra}`, state.unlocked ? 'ok' : 'warn');
});

$('dlStudio').addEventListener('click', async () => {
  if (!state.result) return;
  await checkUnlock();
  if (!state.unlocked) {
    setMsg('unlockMsg', 'The studio image is part of the full list.', 'warn');
    return;
  }
  const s = studio();
  const blob = await makeStudioImage(state.result.summary, s, { preview: !state.unlocked });
  if (blob) download(blob, `${slug(s.name)}-${s.year}-studio.png`);
});
