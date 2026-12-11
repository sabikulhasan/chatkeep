const WEB_ORIGIN = 'https://web.whatsapp.com';
import { archiveFolder, isArchiveFolder } from './locations.js';
const CAPTURE_KEY = 'whatsappTourActiveCapture';
const START_TIMEOUT = 90_000;
const TRANSFER_TIMEOUT = 30 * 60_000;

let queue = Promise.resolve();

function serialize(work) {
  const previous = queue;
  const result = (async () => {
    await previous;
    return work();
  })();
  queue = (async () => {
    try {
      await result;
    } catch {
      // A rejected operation must not block subsequent events.
    }
  })();
  return result;
}

function isWhatsApp(value) {
  try {
    return new URL(value).origin === WEB_ORIGIN;
  } catch {
    return false;
  }
}

function basename(path) {
  return String(path ?? '').split(/[\\/]/).at(-1);
}

function normalizeName(name) {
  return basename(name).normalize('NFC').toLowerCase();
}

function isWhatsAppDownload(item) {
  return !item.byExtensionId && [item.url, item.finalUrl, item.referrer].some(isWhatsApp);
}

function matchesCapture(item, capture) {
  if (!capture || capture.downloadId !== undefined || Date.now() > capture.startDeadline) return false;
  if (Number.isInteger(item.tabId) && item.tabId >= 0 && item.tabId !== capture.tabId) return false;
  if (!Number.isFinite(Date.parse(item.startTime)) || Date.parse(item.startTime) < capture.armedAt) return false;
  const name = normalizeName(item.filename);
  return !capture.expectedName || capture.expectedName === name;
}

async function getCapture() {
  const state = await chrome.storage.session.get(CAPTURE_KEY);
  return state[CAPTURE_KEY];
}

async function setCapture(capture) {
  await chrome.storage.session.set({ [CAPTURE_KEY]: capture });
}

async function getDownload(downloadId) {
  return (await chrome.downloads.search({ id: downloadId }))[0];
}

function failure(error) {
  return { ok: true, state: 'failed', error };
}

async function status(capture) {
  if (capture.downloadId === undefined) {
    return Date.now() > capture.startDeadline
      ? failure('WhatsApp did not start a download. Check that the attachment is available and retry.')
      : { ok: true, state: 'waiting' };
  }

  const item = await getDownload(capture.downloadId);
  if (!item) return failure('Chrome removed this download from its history. Retry the attachment.');
  if (item.state === 'interrupted') {
    return failure(`Chrome interrupted the download (${item.error ?? 'unknown reason'}).`);
  }
  if (item.state === 'complete') {
    const stagedName = basename(item.filename);
    const path = item.filename.replaceAll('\\', '/');
    if (!path.endsWith(`/${capture.folderName}/_incoming/${stagedName}`) || !stagedName.startsWith(capture.stagedStem)) {
      return failure('Chrome saved this file outside the archive staging folder. Check the Chrome Downloads location and save prompts.');
    }
    return {
      ok: true,
      state: 'complete',
      file: {
        stagedName,
        originalName: capture.originalName || stagedName,
        mime: item.mime,
        bytes: item.fileSize >= 0 ? item.fileSize : item.totalBytes,
        downloadId: item.id,
      },
    };
  }
  if (Date.now() > capture.transferDeadline) return failure('Chrome did not finish this download in 30 minutes.');
  return { ok: true, state: 'downloading', bytes: item.bytesReceived, totalBytes: item.totalBytes };
}

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  if (!isWhatsAppDownload(item)) {
    suggest();
    return;
  }

  const route = serialize(async () => {
    const capture = await getCapture();
    if (!matchesCapture(item, capture)) return;

    const originalName = basename(item.filename);
    const extension = originalName.match(/\.[a-z0-9]{1,12}$/i)?.[0] ?? '';
    const stagedStem = `item-${capture.token}`;
    await setCapture({
      ...capture,
      originalName,
      stagedStem,
      downloadId: item.id,
      transferDeadline: Date.now() + TRANSFER_TIMEOUT,
    });
    return { filename: `${capture.folderName}/_incoming/${stagedStem}${extension}`, conflictAction: 'uniquify' };
  });

  (async () => {
    let filename;
    try {
      filename = await route;
    } catch (error) {
      console.error(error);
    }
    suggest(filename);
  })();
  return true;
});

async function arm(message, sender) {
  const tab = Number.isInteger(message.tabId) && await chrome.tabs.get(message.tabId).catch(() => null);
  if (!tab || !isWhatsApp(tab.url)) throw new Error('The selected WhatsApp Web tab is no longer available.');

  const current = await getCapture();
  if (current) {
    const active = await status(current);
    const owner = await chrome.tabs.get(current.ownerTabId).catch(() => null);
    const panelReloaded = current.ownerTabId === sender.tab.id && current.ownerDocumentId &&
      sender.documentId && current.ownerDocumentId !== sender.documentId;
    if (owner && !panelReloaded && active.state !== 'failed') {
      throw new Error('Another WhatsApp download is still being processed.');
    }
    if (current.downloadId !== undefined && active.state !== 'complete') {
      await chrome.downloads.cancel(current.downloadId).catch(() => {});
    }
  }

  const armedAt = Date.now();
  const token = crypto.randomUUID();
  await setCapture({
    token,
    tabId: tab.id,
    ownerTabId: sender.tab.id,
    ownerDocumentId: sender.documentId,
    folderName: isArchiveFolder(message.folderName) ? message.folderName : archiveFolder,
    expectedName: normalizeName(message.expectedName),
    armedAt,
    startDeadline: armedAt + START_TIMEOUT,
  });
  return { ok: true, token };
}

async function handle(message, sender) {
  if (message.type === 'capture:arm') return arm(message, sender);

  const capture = await getCapture();
  if (!capture || capture.token !== message.token || capture.ownerTabId !== sender.tab.id ||
      (capture.ownerDocumentId && capture.ownerDocumentId !== sender.documentId)) {
    if (message.type === 'capture:release') return { ok: true };
    return failure('This download session is no longer active. Retry the attachment.');
  }
  if (message.type === 'capture:status') return status(capture);

  if (message.cancel && capture.downloadId !== undefined) {
    const item = await getDownload(capture.downloadId);
    if (item?.state === 'in_progress') await chrome.downloads.cancel(item.id).catch(() => {});
  }
  await chrome.storage.session.remove(CAPTURE_KEY);
  return { ok: true };
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (!['capture:arm', 'capture:status', 'capture:release'].includes(message?.type)) return;
  if (sender.id !== chrome.runtime.id || !sender.tab?.id ||
      sender.url?.split('?')[0] !== chrome.runtime.getURL('panel.html')) return;

  (async () => {
    try {
      respond(await serialize(() => handle(message, sender)));
    } catch (error) {
      respond({ ok: false, error: error.message });
    }
  })();
  return true;
});

chrome.tabs.onRemoved.addListener(tabId => {
  serialize(async () => {
    const capture = await getCapture();
    if (!capture || (capture.ownerTabId !== tabId && capture.tabId !== tabId)) return;
    await chrome.storage.session.remove(CAPTURE_KEY);
    if (capture.downloadId !== undefined) await chrome.downloads.cancel(capture.downloadId).catch(() => {});
  }).catch(console.error);
});

async function openPanel(clickedTab) {
  const tab = isWhatsApp(clickedTab.url)
    ? clickedTab
    : (await chrome.tabs.query({ url: `${WEB_ORIGIN}/*`, currentWindow: true }))[0];
  const panelUrl = chrome.runtime.getURL('panel.html') + (tab ? `?tab=${tab.id}` : '');
  const panels = await chrome.tabs.query({ url: chrome.runtime.getURL('panel.html') + '*' });
  const existing = panels.find(panel => panel.url === panelUrl || panel.pendingUrl === panelUrl);

  if (existing) {
    await chrome.tabs.update(existing.id, { active: true });
    if (existing.windowId !== clickedTab.windowId) await chrome.windows.update(existing.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: panelUrl, openerTabId: clickedTab.id });
  }
}

chrome.action.onClicked.addListener(tab => {
  openPanel(tab).catch(console.error);
});
