import { Archive, openPath, openZip } from './archive.js';
import { renderGallery } from './gallery.js';

import { archiveFolder, archivePath, isArchiveFolder } from './locations.js';

const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const dom = id => document.getElementById(id);
const tabParam = new URLSearchParams(location.search).get('tab');
let tabId = tabParam ? Number(tabParam) : null;
let archive;
let result;
let busy = false;
let pauseRequested = false;
let scanRunning = false;
let statuses = new Map();
let selected = new Set();
let handleDb;
let panelTab;
let chats = [];
let chosenChats = new Set();
let loadingChats = false;
let cancelScan = false;

const labels = {
  media: 'Sent as media', file: 'Media sent as file', document: 'Other documents',
};
const category = item => item.source === 'media' ? 'media' : item.kind === 'document' ? 'document' : 'file';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const nativeName = name => String(name ?? '').split(/[\\/]/).at(-1).normalize('NFC').toLowerCase();

function setStatus(message, isError = false) {
  dom('status').textContent = message;
  dom('status').classList.toggle('error', isError);
}

function showIssues(issues) {
  dom('issues').replaceChildren(...issues.map(issue => {
    const item = document.createElement('li');
    item.textContent = issue;
    return item;
  }));
  dom('issues').hidden = !issues.length;
}

function dateDefaults() {
  const day = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric', month: '2-digit', day: '2-digit', timeZone: localZone,
  }).format(new Date());
  const yesterday = new Date(day + 'T12:00:00Z');
  yesterday.setUTCDate(yesterday.getUTCDate() - 1);
  dom('start').value = yesterday.toISOString().slice(0, 10);
  dom('end').value = day;
  dom('start').max = dom('end').max = day;
}

function storeHandle(handle) {
  return new Promise((resolve, reject) => {
    const transaction = handleDb.transaction('settings', 'readwrite');
    const settings = transaction.objectStore('settings');
    settings.put(handle, 'folder');
    if (!isArchiveFolder(handle.name)) settings.put(handle, 'parent:' + handle.name);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
  });
}

async function getHandle() {
  handleDb = await new Promise((resolve, reject) => {
    const request = indexedDB.open('whatsapp-tour-archive', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('settings');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  return new Promise((resolve, reject) => {
    const request = handleDb.transaction('settings').objectStore('settings').get('folder');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// The picker returns only the leaf name. Recover the parent by directory
// identity, since unrelated archives can all be named "ChatKeep Archive".
async function selectedFolder(handle) {
  if (handle.name !== archiveFolder) return handle;
  const parents = await new Promise((resolve, reject) => {
    const settings = handleDb.transaction('settings').objectStore('settings');
    const request = settings.getAll(IDBKeyRange.bound('parent:', 'parent;'));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  if (savedHandle && !isArchiveFolder(savedHandle.name)) parents.unshift(savedHandle);
  for (const parent of parents) {
    const parts = await parent.resolve(handle).catch(() => null);
    if (parts?.length === 1 && parts[0] === archiveFolder) return parent;
  }
  return handle;
}

async function setArchive(handle) {
  const path = archivePath(handle.name);
  const root = isArchiveFolder(handle.name) ? handle : await handle.getDirectoryHandle(archiveFolder, { create: true });
  const next = new Archive(root);
  await next.init();
  archive = next;
  lastGalleryPath = false;
  dom('open-gallery').hidden = true;
  savedHandle = handle;
  dom('folder').textContent = 'Ready · ' + path;
  dom('pick').textContent = 'Change archive folder';
  refresh();
}

let savedHandle;
async function chooseFolder() {
  try {
    let picked;
    if (savedHandle && !archive) {
      const granted = await savedHandle.requestPermission({ mode: 'readwrite' });
      if (granted === 'granted') picked = savedHandle;
    }
    picked ??= await window.showDirectoryPicker({ mode: 'readwrite', startIn: 'downloads', id: 'tour-archive' });
    const folder = await selectedFolder(picked);
    await setArchive(folder);
    await storeHandle(folder);
    setStatus('Local archive folder connected.');
  } catch (error) {
    if (error.name !== 'AbortError') setStatus('Could not connect the archive folder. ' + error.message, true);
  }
}

async function send(action, fields = {}) {
  if (!Number.isInteger(tabId)) throw new Error('Open web.whatsapp.com and click ChatKeep there.');
  const message = { service: 'tour-archive', action, ...fields };
  let response;
  try {
    response = await chrome.tabs.sendMessage(tabId, message);
  } catch (error) {
    if (!/receiving end|connection/i.test(error.message)) throw error;
    await chrome.scripting.executeScript({ target: { tabId }, files: ['chat-list.js', 'whatsapp.js'] });
    response = await chrome.tabs.sendMessage(tabId, message);
  }
  if (!response?.ok) throw new Error(response?.error || 'Could not communicate with WhatsApp Web.');
  return response;
}

async function worker(type, fields) {
  const data = await chrome.runtime.sendMessage({ type, ...fields });
  if (!data?.ok) throw new Error(data?.error || 'Chrome’s download service is not available.');
  return data;
}

function refresh() {
  dom('scan').disabled = scanRunning || busy || loadingChats || !chosenChats.size;
  dom('refresh-chats').disabled = scanRunning || busy || loadingChats;
  dom('chat-count').textContent = loadingChats ? 'Loading chats…' : chats.length + ' available · ' + chosenChats.size + ' selected';
  for (const input of dom('chat-list').querySelectorAll('input')) input.disabled = scanRunning || busy || loadingChats;
  dom('pick').disabled = busy;
  dom('cancel-scan').hidden = !scanRunning;
  dom('download').disabled = !archive || !result || !selected.size || busy || scanRunning;
  dom('stop').hidden = !busy;
  dom('download').textContent = selected.size ? 'Download ' + selected.size + ' selected' : 'Download selected';
  if (!result) return;
  const count = result.items.length;
  dom('summary').textContent = count + (count === 1 ? ' attachment found' : ' attachments found') +
    (selected.size === count ? '' : ' · ' + selected.size + ' selected');
  for (const input of dom('filters').querySelectorAll('input')) {
    const group = input.dataset.category ? result.items.filter(item => category(item) === input.dataset.category) : result.items;
    const checked = group.filter(item => selected.has(item.id)).length;
    input.checked = group.length > 0 && checked === group.length;
    input.indeterminate = checked > 0 && checked < group.length;
    input.disabled = busy || !group.length;
  }
  for (const row of dom('items').children) {
    const input = row.querySelector('input');
    input.checked = selected.has(input.value);
    input.disabled = busy;
    row.querySelector('small').textContent = statuses.get(input.value) ?? row.dataset.detail;
  }
}

function render() {
  const fragment = document.createDocumentFragment();
  for (const item of result.items) {
    const row = document.createElement('li');
    row.dataset.detail = [item.date, item.time, item.size].filter(Boolean).join(' · ');
    const label = document.createElement('label');
    label.className = 'attachment';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.value = item.id;
    const title = document.createElement('span');
    const kind = { photo: 'Photo', video: 'Video', document: 'Document' }[item.kind];
    title.textContent = (item.name || kind) + ' · ' + labels[category(item)] + (item.hd ? ' · HD' : '') + ' · ' + item.chat;
    const details = document.createElement('small');
    label.append(checkbox, title, details);
    row.append(label);
    fragment.append(row);
  }
  dom('items').replaceChildren(fragment);
  dom('results').hidden = false;
  refresh();
}

function renderChats() {
  const filter = dom('chat-search').value.trim().toLocaleLowerCase();
  const fragment = document.createDocumentFragment();
  for (const chat of chats) {
    const caption = chat.name + (chat.hint ? ' · ' + chat.hint : '');
    if (!caption.toLocaleLowerCase().includes(filter)) continue;
    const row = document.createElement('li');
    const label = document.createElement('label');
    label.className = 'attachment';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = chat.key;
    input.checked = chosenChats.has(chat.key);
    const name = document.createElement('span');
    name.textContent = caption;
    label.append(input, name);
    row.append(label);
    fragment.append(row);
  }
  dom('chat-list').replaceChildren(fragment);
  refresh();
}

async function loadChats() {
  if (loadingChats || busy || scanRunning) return;
  loadingChats = true;
  refresh();
  try {
    if (!Number.isInteger(tabId)) {
      const tabs = await chrome.tabs.query({ url: 'https://web.whatsapp.com/*', currentWindow: true });
      if (tabs.length === 1) tabId = tabs[0].id;
    }
    if (Number.isInteger(tabId)) await chrome.tabs.update(tabId, { active: true });
    const list = await send('list-chats');
    chats = list.chats ?? [];
    chosenChats = new Set(chats.filter(chat => chosenChats.has(chat.key)).map(chat => chat.key));
    dom('chat').textContent = 'Archive incoming files from WhatsApp Web';
    setStatus(chats.length ? 'Choose chats, a date range, and an archive folder.' : 'No chats are available to select. Check that WhatsApp Web is signed in, then refresh.');
    showIssues(list.issues ?? []);
  } catch (error) {
    chats = [];
    chosenChats.clear();
    dom('chat').textContent = 'Connect WhatsApp Web to load your chats';
    setStatus(error.message, true);
  } finally {
    loadingChats = false;
    await returnToPanel();
    renderChats();
  }
}

async function scanChat(event) {
  event.preventDefault();
  const start = dom('start').value;
  const end = dom('end').value;
  if (!start || !end || start > end) {
    setStatus('Choose an end date on or after the start date.', true);
    return;
  }
  if (!chosenChats.size) return;
  scanRunning = true;
  cancelScan = false;
  const requested = chats.filter(chat => chosenChats.has(chat.key));
  result = null;
  dom('results').hidden = true;
  showIssues([]);
  refresh();
  setStatus('Checking incoming attachments. Keep WhatsApp Web open.');
  dom('progress').hidden = false;
  dom('progress').removeAttribute('value');
  try {
    await chrome.tabs.update(tabId, { active: true });
    const items = [];
    let checkedChats = 0;
    const issues = [];
    for (const [index, chat] of requested.entries()) {
      if (cancelScan) break;
      setStatus('Scanning ' + chat.name + ' · ' + (index + 1) + ' of ' + requested.length);
      try {
        const data = await send('scan', { start, end, chatKey: chat.key, chatName: chat.name });
        checkedChats += 1;
        items.push(...data.items);
        issues.push(...(data.issues ?? []).map(issue => chat.name + ' · ' + issue));
      } catch (error) {
        issues.push(chat.name + ' · ' + error.message);
      }
    }
    if (cancelScan) issues.push('Scan paused. Results cover the chats checked so far.');
    result = { items, issues };
    statuses = new Map();
    selected = new Set(result.items.map(item => item.id));
    showIssues(result.issues);
    setStatus(result.items.length
      ? 'Scan finished. Review the attachments before downloading.'
      : checkedChats
        ? 'The scan found no verified incoming attachments in this date range.'
        : cancelScan ? 'Scan paused before a chat was checked.' : 'ChatKeep could not scan the selected chats. See the details below.',
      !checkedChats && !cancelScan);
    render();
  } catch (error) {
    setStatus('Scan stopped. ' + error.message, true);
  } finally {
    scanRunning = false;
    await returnToPanel();
    dom('progress').hidden = true;
    refresh();
  }
}

function groups(items) {
  const remaining = [...items];
  const output = [];
  let docs = [];
  function flush() {
    if (docs.length) output.push(docs);
    docs = [];
  }
  for (const item of remaining) {
    if (item.source === 'document') {
      if (docs.length >= 6 || (docs.length && docs[0].chatKey !== item.chatKey) || docs.some(other => nativeName(other.name) === nativeName(item.name))) flush();
      docs.push(item);
    } else {
      flush();
      output.push([item]);
    }
  }
  flush();
  return output;
}

async function putFile(items, file, originalName) {
  const zipSignature = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  const isZip = zipSignature[0] === 80 && zipSignature[1] === 75 &&
    ((zipSignature[2] === 3 && zipSignature[3] === 4) || (zipSignature[2] === 5 && zipSignature[3] === 6));
  const count = { saved: 0, duplicates: 0, existing: 0 };
  async function write(item, contents, name) {
    const { status } = await archive.add(item, contents, name);
    if (status === 'saved') count.saved += 1;
    if (status === 'duplicate') count.duplicates += 1;
    if (status === 'existing') count.existing += 1;
    statuses.set(item.id, { saved: 'Saved', duplicate: 'SHA-256 duplicate · one file kept', existing: 'Already archived' }[status]);
  }

  if (items.length === 1 && items[0].source === 'document' && !isZip &&
      nativeName(originalName) !== nativeName(items[0].name)) {
    throw new Error('The downloaded filename does not match the selected document. The staged file was kept separately.');
  }

  if (items.length === 1 && (!isZip || nativeName(originalName) === nativeName(items[0].name) ||
      items[0].source === 'media')) {
    await write(items[0], file, originalName);
    return count;
  }

  if (!isZip) throw new Error('The bulk download did not contain a ZIP.');
  const entries = await openZip(file);
  const used = new Set();
  const matches = items.map(item => {
    const candidates = entries.filter(entry => nativeName(entry.name) === nativeName(item.name));
    if (candidates.length !== 1 || used.has(candidates[0])) {
      throw new Error('Some ZIP entries could not be matched to their WhatsApp filenames.');
    }
    used.add(candidates[0]);
    return [item, candidates[0]];
  });
  if (used.size !== entries.length) throw new Error('WhatsApp included unexpected ZIP entries.');
  for (const [item, entry] of matches) await write(item, await entry.read(), entry.name);
  return count;
}

async function capture(items) {
  const ids = items.map(item => item.id);
  const chatKey = items[0].chatKey;
  const prepared = await send('prepare', { ids, chatKey });
  const sourceItems = items.length === 1 && items[0].source === 'media' ? [
    { ...items[0], kind: prepared.kind ?? items[0].kind, hd: prepared.hd || items[0].hd },
  ] : items;
  const { token } = await worker('capture:arm', { tabId, folderName: savedHandle.name });
  let finished = false;
  try {
    await send('download', { ids, chatKey });
    while (true) {
      const status = await worker('capture:status', { token });
      if (status.state === 'failed') throw new Error(status.error);
      if (status.state === 'complete') {
        finished = true;
        const path = '_incoming/' + status.file.stagedName;
        let file;
        try {
          file = await openPath(archive.root, path);
        } catch (error) {
          if (error.name !== 'NotFoundError') throw error;
          throw new Error('Chrome saved the file to a different folder. Choose a folder directly inside Chrome’s Downloads folder. For nested archives, select the parent that contains ChatKeep Archive.');
        }
        try {
          const count = await putFile(sourceItems, file, status.file.originalName);
          await archive.removeStaged(path).catch(error => console.warn(error));
          return count;
        } catch (error) {
          if (/ZIP|bulk download/i.test(error.message)) await archive.removeStaged(path).catch(() => {});
          throw error;
        }
      }
      await sleep(status.state === 'downloading' ? 550 : 280);
    }
  } finally {
    await worker('capture:release', { token, cancel: !finished }).catch(error => console.warn(error));
  }
}

async function downloadSelected() {
  if (busy || !archive || !result || !selected.size) return;
  busy = true;
  pauseRequested = false;
  dom('stop').disabled = false;
  const total = { saved: 0, duplicates: 0, existing: 0, failed: 0 };
  const chosen = result.items.filter(item => selected.has(item.id));
  const failures = new Set();
  const progress = dom('progress');
  progress.hidden = false;
  progress.max = chosen.length;
  progress.value = 0;
  refresh();

  const grouped = [];
  for (const item of chosen) {
    if (archive.lookup(item.id)) {
      statuses.set(item.id, 'Already archived');
      total.existing += 1;
      progress.value += 1;
    } else grouped.push(item);
  }

  async function save(batch) {
    setStatus('Downloading · ' + progress.value + ' of ' + chosen.length + ' checked');
    try {
      const count = await capture(batch);
      total.saved += count.saved;
      total.duplicates += count.duplicates;
      total.existing += count.existing;
      progress.value += batch.length;
    } catch (error) {
      if (batch.length > 1 && /ZIP|bulk download/i.test(error.message)) {
        for (const item of batch) {
          if (pauseRequested) break;
          if (archive.lookup(item.id)) {
            total.saved += 1;
            progress.value += 1;
          } else await save([item]);
        }
        return;
      }
      total.failed += batch.length;
      progress.value += batch.length;
      for (const item of batch) statuses.set(item.id, 'Retry needed');
      failures.add(error.message);
      if (/different folder|save prompts|chat changed|media order changed|viewer moved|receiving end/i.test(error.message)) {
        pauseRequested = true;
      }
    }
    refresh();
  }

  let generationError;
  try {
    if (grouped.length) await chrome.tabs.update(tabId, { active: true });
    for (const batch of groups(grouped)) {
      if (pauseRequested) break;
      await save(batch);
    }
    await send('close').catch(() => {});
    await returnToPanel();
    setStatus('Building the offline gallery and video previews.');
    await archive.writeGallery(renderGallery);
    lastGalleryPath = true;
    dom('open-gallery').hidden = false;
  } catch (error) {
    generationError = error;
  } finally {
    await send('close').catch(() => {});
    busy = false;
    await returnToPanel();
    progress.hidden = true;
    refresh();
  }
  showIssues([...result.issues, ...failures]);
  const counts = total.saved + ' saved · ' + total.duplicates + ' exact duplicates · ' +
    total.existing + ' already archived · ' + total.failed + ' failed';
  if (generationError) {
    setStatus(counts + '. Gallery update failed. ' + generationError.message, true);
  } else if (chosen.length && total.existing === chosen.length) {
    setStatus('All ' + total.existing + ' selected attachments are already archived. No new downloads needed.');
  } else {
    setStatus((pauseRequested ? 'Paused. ' : 'Archive updated. ') + counts + '. Open index.html in the archive folder.',
      total.failed > 0);
  }
}

let lastGalleryPath = false;
async function showGallery(event) {
  event.preventDefault();
  if (!lastGalleryPath) return;
  const items = await chrome.downloads.search({
    filenameRegex: '(?:ChatKeep Archive|WhatsApp Tour Archive)[/\\\\]_incoming[/\\\\]',
    orderBy: ['-startTime'],
  });
  const directory = '/' + archivePath(savedHandle.name) + '/_incoming/';
  const staged = items.find(item => item.filename.replaceAll('\\', '/').includes(directory));
  if (staged) {
    try {
      const path = staged.filename.replaceAll('\\', '/').replace(/\/_incoming\/[^/]+$/, '/index.html');
      const url = new URL('file:///');
      if (path.startsWith('//')) {
        const [host, ...parts] = path.slice(2).split('/');
        url.hostname = host;
        url.pathname = '/' + parts.map(encodeURIComponent).join('/');
      } else {
        const parts = path.split('/');
        const encodePart = (part, index) => index === 0 && /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part);
        url.pathname = parts.map(encodePart).join('/');
      }
      await chrome.tabs.create({ url: url.href });
      return;
    } catch {
      // Chrome may require opening local pages from the system file manager.
    }
  }
  await chrome.downloads.showDefaultFolder();
}

dom('pick').addEventListener('click', chooseFolder);
dom('scan-form').addEventListener('submit', scanChat);
dom('refresh-chats').addEventListener('click', loadChats);
dom('chat-search').addEventListener('input', renderChats);
dom('chat-list').addEventListener('change', event => {
  if (event.target.type !== 'checkbox') return;
  if (event.target.checked) chosenChats.add(event.target.value);
  else chosenChats.delete(event.target.value);
  refresh();
});
dom('cancel-scan').addEventListener('click', async () => {
  cancelScan = true;
  await send('cancel-scan').catch(error => setStatus(error.message, true));
});
dom('download').addEventListener('click', downloadSelected);
dom('stop').addEventListener('click', () => {
  pauseRequested = true;
  dom('stop').disabled = true;
  setStatus('Pausing after the current download.');
});
dom('open-gallery').addEventListener('click', showGallery);
dom('results').addEventListener('change', event => {
  if (event.target.type !== 'checkbox') return;
  const input = event.target;
  const group = input.id === 'select-all' ? result.items : input.dataset.category
    ? result.items.filter(item => category(item) === input.dataset.category)
    : result.items.filter(item => item.id === input.value);
  for (const item of group) {
    if (input.checked) selected.add(item.id);
    else selected.delete(item.id);
  }
  refresh();
});

async function returnToPanel() {
  if (panelTab?.id) await chrome.tabs.update(panelTab.id, { active: true }).catch(() => {});
}

async function init() {
  panelTab = await chrome.tabs.getCurrent();
  dateDefaults();
  dom('date-zone').textContent = localZone.replaceAll('_', ' ');
  if (tabId === null) {
    const tabs = await chrome.tabs.query({ url: 'https://web.whatsapp.com/*', currentWindow: true });
    if (tabs.length === 1) tabId = tabs[0].id;
  }
  try {
    savedHandle = await getHandle();
    if (savedHandle && await savedHandle.queryPermission({ mode: 'readwrite' }) === 'granted') {
      await setArchive(await selectedFolder(savedHandle));
    } else if (savedHandle) {
      dom('folder').textContent = 'Reconnect ' + savedHandle.name + ' to resume.';
      dom('pick').textContent = 'Reconnect archive folder';
    }
  } catch (error) {
    setStatus('The previous archive folder could not be reopened. ' + error.message, true);
  }
  await loadChats();
}

await init();
