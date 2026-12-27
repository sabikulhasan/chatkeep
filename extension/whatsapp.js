(() => {
  if (globalThis.whatsappTourArchiveLoaded) return;
  globalThis.whatsappTourArchiveLoaded = true;

  const targetZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const dayFormat = new Intl.DateTimeFormat('en-CA', {
    timeZone: targetZone, year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const maxMedia = 2500;
  const view = () => document.querySelector('[data-testid="media-viewer-modal"]');
  const drawer = () => document.querySelector('[data-testid="drawer-right"]');
  const chatPanel = () => document.querySelector('[data-testid="conversation-panel-messages"]');
  const selector = key => '[data-testid="' + key + '"]';
  const text = node => node?.innerText?.trim() ?? '';
  const button = (root, name) => [...root?.querySelectorAll('button[aria-label], [role="button"][aria-label]') ?? []]
    .find(node => node.getAttribute('aria-label') === name && node.getClientRects().length);
  const disabled = node => !node || node.disabled || node.getAttribute('aria-disabled') === 'true';
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  const scans = new Map();
  let prepared;
  let cancelScan = false;
  let operationActive = false;

  async function waitFor(check, description, timeout = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const found = check();
      if (found) return found;
      await sleep(65);
    }
    throw new Error(description);
  }

  function chatAdapter() {
    if (!globalThis.chatKeepChats) throw new Error('ChatKeep could not load the WhatsApp chat list. Reload WhatsApp Web and try again.');
    return globalThis.chatKeepChats;
  }

  function chat() {
    return chatAdapter().current();
  }

  function assertChat(expected) {
    const current = chat();
    if (current.chatKey !== expected.chatKey || current.chat !== expected.chat) {
      throw new Error('The WhatsApp chat changed. Reopen the original chat and scan again.');
    }
  }

  async function openChat(key) {
    await closeViewer();
    prepared = null;
    const current = await chatAdapter().open(key);
    assertChat(current);
    return current;
  }

  function senderLabel(value) {
    return String(value ?? '').replace(/\u200e|\u200f|\u061c/g, '').trim();
  }

  function senderDirection(value) {
    const author = senderLabel(value);
    if (/^(?:you|me)(?:\s*\(you\))?$/i.test(author) || /\(you\)$/i.test(author)) return 'outgoing';
    if (!author || /^(?:unknown|unknown sender|sender unavailable|user unavailable|image|video|media|document|whatsapp)$/i.test(author)) {
      return 'unknown';
    }
    // The UI uses "You" for sent attachments in its English sender labels.
    // Other locales require a directional marker until their self label is verified.
    return /^en(?:-|$)/i.test(document.documentElement.lang) ? 'incoming' : 'unknown';
  }

  function explicitDirection(row) {
    const nodes = [row, row.parentElement, row.querySelector('[data-id^="true_"], [data-id^="false_"]')].filter(Boolean);
    const bubble = row.querySelector(selector('msg-container'));
    if (nodes.some(node => node.matches('.message-out, [data-id^="true_"], [data-message-direction="outgoing"]')) ||
        bubble?.querySelector(':scope > ' + selector('tail-out'))) return 'outgoing';
    if (nodes.some(node => node.matches('.message-in, [data-id^="false_"], [data-message-direction="incoming"]')) ||
        bubble?.querySelector(':scope > ' + selector('tail-in'))) return 'incoming';
    return 'unknown';
  }

  function mediaDirection(tile, sender) {
    const label = senderLabel(tile?.getAttribute('aria-label'));
    const attribution = /^(?:image|photo|video|gif)\s+from\s+(.+)$/i.exec(label)?.[1];
    const viewerDirection = senderDirection(sender);
    const tileDirection = senderDirection(attribution);
    if (viewerDirection === 'outgoing' || tileDirection === 'outgoing') return 'outgoing';
    return viewerDirection === 'incoming' || tileDirection === 'incoming' ? 'incoming' : 'unknown';
  }

  function today() {
    const parts = Object.fromEntries(dayFormat.formatToParts(new Date()).map(part => [part.type, part.value]));
    return [parts.year, parts.month, parts.day].join('-');
  }

  function dayAt(date, offset) {
    const stamp = new Date(date + 'T12:00:00Z');
    stamp.setUTCDate(stamp.getUTCDate() + offset);
    return stamp.toISOString().slice(0, 10);
  }

  function formattedDay(label) {
    const date = String(label ?? '').trim();
    const current = today();
    if (/^today$/i.test(date)) return current;
    if (/^yesterday$/i.test(date)) return dayAt(current, -1);
    const weekday = weekdays.findIndex(day => day.toLowerCase() === date.toLowerCase());
    if (weekday >= 0) {
      const currentDay = new Date(current + 'T12:00:00Z').getUTCDay();
      return dayAt(current, -((currentDay - weekday + 7) % 7 || 7));
    }
    const numberDate = /^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2}|\d{4})$/.exec(date);
    if (numberDate) {
      const zone = document.documentElement.lang;
      const dayFirst = /^en-(GB|AU|IE|NZ|IN)/i.test(zone) || Number(numberDate[1]) > 12;
      const month = Number(numberDate[dayFirst ? 2 : 1]);
      const day = Number(numberDate[dayFirst ? 1 : 2]);
      const year = Number(numberDate[3]) + (numberDate[3].length === 2 ? 2000 : 0);
      const parsed = new Date(Date.UTC(year, month - 1, day));
      if (parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) return null;
      return parsed.toISOString().slice(0, 10);
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
    if (/[A-Za-z]{3,}/.test(date) && /\d{4}/.test(date)) {
      const parsed = Date.parse(date + ' 12:00 UTC');
      if (Number.isFinite(parsed)) return new Date(parsed).toISOString().slice(0, 10);
    }
    return null;
  }

  function clockTime(value) {
    const match = /^(\d{1,2}):(\d{2})(?:\s*([AP])\.?M\.?)?$/i.exec(value);
    if (!match) return null;
    let hours = Number(match[1]);
    if (Number(match[2]) > 59 || (match[3] ? hours < 1 || hours > 12 : hours > 23)) return null;
    if (match[3]) hours = hours % 12 + (/^P$/i.test(match[3]) ? 12 : 0);
    return [String(hours).padStart(2, '0'), match[2]].join(':');
  }

  function timestamp(value) {
    const match = /^(.+?)\s+(?:at\s+)?(\d{1,2}:\d{2}(?:\s*[AP]\.?M\.?)?)$/i.exec(value);
    if (!match) return null;
    const date = formattedDay(match[1].replace(/,$/, ''));
    const time = clockTime(match[2]);
    return date && time ? { date, time } : null;
  }

  async function closeViewer() {
    if (view()) {
      button(view(), 'Close')?.click();
      await waitFor(() => !view(), 'Close the WhatsApp media viewer and try again.');
    }
  }

  function tabNamed(name) {
    return [...drawer()?.querySelectorAll('[role="tab"]') ?? []].find(node => text(node) === name);
  }

  async function selectTab(name) {
    await closeViewer();
    if (!tabNamed(name)) {
      let groupMedia = [...drawer()?.querySelectorAll('button, [role="button"]') ?? []]
        .find(node => /media, links and docs/i.test(node.getAttribute('aria-label') || text(node)));
      if (!groupMedia) {
        const info = document.querySelector(selector('conversation-info-header-button'));
        if (!info) throw new Error('WhatsApp did not expose the chat info button.');
        info.click();
        groupMedia = await waitFor(() => [...drawer()?.querySelectorAll('button, [role="button"]') ?? []]
          .find(node => /media, links and docs/i.test(node.getAttribute('aria-label') || text(node))),
        'Could not open the chat’s Media, Links and Docs panel.');
      }
      groupMedia.click();
    }
    const tab = await waitFor(() => tabNamed(name), 'The WhatsApp ' + name + ' tab did not open.');
    if (tab.getAttribute('aria-selected') !== 'true') tab.click();
    await waitFor(() => tabNamed(name)?.getAttribute('aria-selected') === 'true', 'The WhatsApp ' + name + ' tab did not load.');
    await sleep(260);
    return drawer();
  }

  function docKind(name) {
    if (/\.(jpe?g|png|gif|webp|avif|heic|heif|tiff?|bmp|dng|raw|cr[23]|arw|nef)$/i.test(name)) return 'photo';
    if (/\.(mp4|mov|m4v|webm|mkv|3gp|avi|mts)$/i.test(name)) return 'video';
    return 'document';
  }

  function docRows() {
    const right = drawer();
    const documents = [...right?.querySelectorAll(selector('document-thumb')) ?? []];
    const counts = new Map();
    return documents.map(node => {
      const row = node.closest('[role="row"]') ?? node.parentElement;
      const title = node.getAttribute('title') ?? '';
      const details = node.querySelector(selector('document-thumb-details'));
      const name = text(node.querySelector(selector('document-thumb-filename'))) ||
        /^(?:Download|Open|Save)\s+["“](.+)["”]$/i.exec(title)?.[1] ||
        text(details?.querySelector('span[dir="auto"]')) ||
        text(details?.firstElementChild) || title;
      const dayText = [...row.querySelectorAll('span')]
        .filter(span => !span.childElementCount && !node.contains(span))
        .map(text).reverse().find(label => formattedDay(label));
      const metadata = text(row.querySelector(selector('msg-meta')));
      // In the Docs drawer, WhatsApp shows a clock time in place of today's date.
      const date = formattedDay(dayText) ?? (clockTime(metadata) ? today() : null);
      const author = row.querySelector(selector('author'));
      const bubble = row.querySelector(selector('msg-container'));
      const attribution = bubble?.querySelector(':scope > div > span[aria-label$=":"]');
      const authorName = text(author) || /^sent by\s+(.+)$/i.exec(author?.getAttribute('aria-label') ?? '')?.[1];
      const sender = authorName || senderLabel(attribution?.getAttribute('aria-label')).replace(/:$/, '') || undefined;
      const marker = explicitDirection(row);
      const namedDirection = senderDirection(authorName);
      const direction = marker === 'outgoing' || senderDirection(sender) === 'outgoing' ? 'outgoing' :
        marker === 'incoming' || namedDirection === 'incoming' ? 'incoming' : 'unknown';
      const size = /\b[\d,.]+\s*(?:KB|MB|GB|kB|bytes)\b/.exec(text(node))?.[0];
      const key = JSON.stringify([date, name, sender || '', size || '']);
      const ordinal = (counts.get(key) || 0) + 1;
      counts.set(key, ordinal);
      return { node, row, date, name, sender, direction, size, docKey: key + ':' + ordinal, kind: docKind(name) };
    });
  }

  function innerScroller(root, node) {
    let current = node?.parentElement;
    while (current && current !== root) {
      if (/auto|scroll/.test(getComputedStyle(current).overflowY) && current.scrollHeight > current.clientHeight + 10) return current;
      current = current.parentElement;
    }
    return null;
  }

  async function scanDocs(range, issues) {
    const right = await selectTab('Docs');
    await waitFor(() => docRows().length || /no (?:docs|documents)/i.test(text(right)),
      'The Docs list did not finish loading.', 12_000).catch(error => issues.add(error.message));
    const initialScroller = innerScroller(right, docRows().at(-1)?.node);
    if (initialScroller && initialScroller.scrollTop > 0) {
      initialScroller.scrollTop = 0;
      await sleep(225);
    }
    const found = new Map();
    const excluded = new Set();
    const unknown = new Set();
    let last = '';
    let complete = false;
    for (let turn = 0; turn < 120 && !cancelScan; turn += 1) {
      assertChat(range.chat);
      const rows = docRows();
      for (const { node, row, ...doc } of rows) {
        if (!doc.date || !doc.name) {
          issues.add('At least one Docs row had no readable date or filename.');
          continue;
        }
        if (doc.date >= range.start && doc.date <= range.end) {
          if (doc.direction === 'outgoing') {
            excluded.add(doc.docKey);
            continue;
          }
          if (doc.direction !== 'incoming') {
            unknown.add(doc.docKey);
            continue;
          }
          found.set(doc.docKey, { ...range.chat, ...doc, source: 'document',
            id: JSON.stringify([range.chat.chatKey, 'document', doc.docKey]) });
        }
      }
      const scroller = innerScroller(right, rows.at(-1)?.node);
      if (!scroller || rows.some(doc => doc.date && doc.date < range.start)) {
        complete = true;
        break;
      }
      const fingerprint = [rows.at(-1)?.docKey, scroller.scrollHeight].join(':');
      if (last === fingerprint && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 5) {
        complete = true;
        break;
      }
      last = fingerprint;
      scroller.scrollTop += Math.max(scroller.clientHeight - 120, 120);
      await sleep(160);
    }
    if (!complete) issues.add('The Docs list did not reach a verified boundary.');
    if (unknown.size) issues.add('Skipped ' + unknown.size + ' document(s) because WhatsApp did not identify the sender.');
    return { items: [...found.values()], excluded: excluded.size, unknown: unknown.size };
  }

  function mediaTiles() {
    const gallery = [...drawer()?.querySelectorAll(selector('media-gallery')) ?? []].at(-1);
    return [...gallery?.querySelectorAll(selector('media-canvas')) ?? []];
  }

  function mediaFrame() {
    const modal = view();
    if (!modal) return null;
    const raw = text(modal.querySelector(selector('cell-frame-secondary')));
    const mediaImage = modal.querySelector(selector('media-image'));
    const image = mediaImage?.matches('img') ? mediaImage : mediaImage?.querySelector('img');
    const video = modal.querySelector('video');
    const visual = video || image || modal.querySelector(selector('media-zoomable'));
    const sender = text(modal.querySelector(selector('cell-frame-title'))) || undefined;
    const name = video?.getAttribute('aria-label') || image?.getAttribute('alt') || '';
    const mediaToken = visual?.currentSrc || visual?.src || '';
    return {
      raw, sent: timestamp(raw), sender, kind: video ? 'video' : (image || mediaImage ? 'photo' : null),
      hd: [...modal.querySelectorAll('[title], [aria-label], [data-testid]')].some(node =>
        [node.getAttribute('title'), node.getAttribute('aria-label'), node.getAttribute('data-testid')]
          .some(value => /^(HD\b|dual_uploads_hd_download)/i.test(value ?? ''))),
      visual, mediaToken, identity: [raw, sender, name, mediaToken].join('|'),
      ready: Boolean(raw && (video || mediaImage) && !disabled(button(modal, 'Download'))),
    };
  }

  function tileButton(tile) {
    return tile?.querySelector(selector('media-canvas-img'))?.closest('button') ??
      tile?.querySelector(selector('media-url-provider') + ' button:not([disabled])') ??
      tile?.querySelector('button:not([disabled])');
  }

  function thumbnailToken(tile) {
    const image = tile?.querySelector(selector('media-canvas-img'));
    const rendered = image?.querySelector('[style*="background-image"]') ?? image;
    const url = rendered?.style.backgroundImage ?? '';
    return url.startsWith('url(') ? url : '';
  }

  function unavailableNotice() {
    for (const dialog of document.querySelectorAll('[role="dialog"], [role="alertdialog"]')) {
      const message = text(dialog);
      if (!/^(Photo|Video) unavailable\s/i.test(message)) continue;
      const ok = [...dialog.querySelectorAll('button, [role="button"]')]
        .find(node => text(node) === 'OK' && node.getClientRects().length);
      if (ok) return { ok, reason: message.replace(/\s+OK$/, '').replace(/unavailable\s+/i, 'unavailable. ').replace(/\s+/g, ' ') };
    }
    return null;
  }

  async function openTile(index) {
    await closeViewer();
    const tile = mediaTiles()[index];
    if (!tile) throw new Error('A media tile is no longer listed. Scan the chat again.');
    tile.scrollIntoView({ block: 'center' });
    // An unavailable photo has a visible placeholder over a hidden thumbnail.
    const placeholder = tile.querySelector(':scope > button:has(svg title)');
    const open = await waitFor(() => placeholder?.querySelector('svg title')?.textContent === 'ic-image'
      ? placeholder : tileButton(tile), 'WhatsApp did not load this media tile.', 950);
    const token = thumbnailToken(tile);
    const tileKind = /^\s*video\b/i.test(tile.getAttribute('aria-label') ?? '') ? 'video' : 'photo';
    open.click();
    const frame = await waitFor(() => (mediaFrame()?.raw && mediaFrame()) || unavailableNotice(),
      'WhatsApp did not open this media tile.', 3000);
    if (frame.ok) {
      frame.ok.click();
      await waitFor(() => !frame.ok.isConnected || !frame.ok.getClientRects().length,
        'Close the WhatsApp availability notice and scan again.');
      return { unavailable: frame.reason };
    }
    return { ...frame, tile, token, tileKind };
  }

  async function scanMedia(range, issues) {
    await selectTab('Media');
    const tiles = await waitFor(() => mediaTiles().length || /no media/i.test(text(drawer())),
      'No media tiles were visible.', 14_000);
    if (tiles === true) return { items: [], excluded: 0, unknown: 0 };
    const items = [];
    const occurrence = new Map();
    const originalTiles = mediaTiles();
    const tileCount = originalTiles.length;
    let failures = 0;
    let unreadable = 0;
    let excluded = 0;
    let unknown = 0;
    let boundary = false;

    for (let index = 0; index < Math.min(tileCount, maxMedia) && !cancelScan; index += 1) {
      assertChat(range.chat);
      if (mediaTiles()[index] !== originalTiles[index]) {
        issues.add('The Media list changed while scanning. Re-scan to check newly arrived files.');
        break;
      }

      let frame;
      try {
        frame = await openTile(index);
      } catch {
        failures += 1;
        await closeViewer().catch(() => {});
        continue;
      }
      if (frame.unavailable) {
        issues.add('Media item ' + (index + 1) + ' · WhatsApp says “' + frame.unavailable + '”');
        continue;
      }
      const { sent, sender } = frame;
      if (sent && sent.date < range.start) {
        boundary = true;
        break;
      }
      if (!sent) {
        unreadable += 1;
      } else if (sent.date <= range.end) {
        const direction = mediaDirection(frame.tile, sender);
        if (direction === 'outgoing') {
          excluded += 1;
          continue;
        }
        if (direction !== 'incoming') {
          unknown += 1;
          continue;
        }
        const key = JSON.stringify([range.chat.chatKey, 'media', sent.date, sent.time, sender || '']);
        const ordinal = (occurrence.get(key) || 0) + 1;
        occurrence.set(key, ordinal);
        items.push({ ...range.chat, ...sent, sender, kind: frame.kind ?? frame.tileKind, hd: frame.hd, source: 'media',
          id: key + ':' + ordinal, index, tileCount, token: frame.token, unresolvedKind: !frame.kind });
      }
    }
    if (failures) issues.add(failures === 1 ? 'One media item did not open. Its date could not be verified.' : failures + ' media items did not open. Their dates could not be verified.');
    if (unreadable) issues.add(unreadable + ' Media viewer dates could not be read.');
    if (!boundary && tileCount > maxMedia) issues.add('The scan reached its media limit before confirming the date boundary.');
    if (unknown) issues.add('Skipped ' + unknown + ' media item(s) because WhatsApp did not identify the sender.');
    await closeViewer();
    return { items, excluded, unknown };
  }

  function historyNote() {
    const panel = chatPanel();
    const warning = /Use WhatsApp on your phone to see older messages[^.]*\.?/i.exec(text(panel))?.[0];
    return warning || null;
  }

  async function inspectRange(message) {
    cancelScan = false;
    prepared = null;
    const current = message.chatKey ? await openChat({ key: message.chatKey, name: message.chatName }) : chat();
    const issues = new Set();
    const range = { chat: current, start: message.start, end: message.end };
    const empty = { items: [], excluded: 0, unknown: 0 };
    let documents = empty;
    let media = empty;
    try {
      documents = await scanDocs(range, issues);
    } catch (error) {
      issues.add(error.message);
    }
    if (!cancelScan) {
      try {
        media = await scanMedia(range, issues);
      } catch (error) {
        issues.add(error.message);
        await closeViewer().catch(() => {});
      }
    }
    if (cancelScan) issues.add('The scan was paused. Scan again for the full range.');
    const status = historyNote();
    if (status) issues.add(status);
    const items = [...documents.items, ...media.items];
    scans.set(current.chatKey, { current, items: new Map(items.map(item => [item.id, item])) });
    return {
      current, items: items.map(({ token, ...item }) => item), issues: [...issues],
      excluded: documents.excluded + media.excluded,
      unknown: documents.unknown + media.unknown,
    };
  }

  function checkbox(row) {
    return row.parentElement?.querySelector('[role="checkbox"], input[type="checkbox"]') ??
      row.querySelector('[role="checkbox"], input[type="checkbox"]');
  }

  async function revealBox(row) {
    const wrapper = row.parentElement ?? row;
    row.scrollIntoView({ block: 'nearest' });
    wrapper.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }));
    row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }));
    return waitFor(() => checkbox(row), 'WhatsApp did not show the document selection checkbox.');
  }

  async function prepareDocs(items) {
    await selectTab('Docs');
    const scope = drawer();
    const prior = [...scope.querySelectorAll('[role="checkbox"][aria-checked="true"], input[type="checkbox"]:checked')];
    if (prior.length) {
      const cancel = button(scope, 'Close') || button(scope, 'Cancel');
      if (cancel) cancel.click();
      else for (const box of prior) box.click();
      await sleep(250);
    }
    for (const item of items) {
      let documentRow = docRows().find(row => row.docKey === item.docKey);
      if (!documentRow) {
        const scroller = innerScroller(scope, docRows().at(-1)?.node);
        if (scroller) scroller.scrollTop = 0;
        for (let turn = 0; scroller && turn < 120 && !documentRow; turn += 1) {
          await sleep(100);
          documentRow = docRows().find(row => row.docKey === item.docKey);
          if (documentRow) break;
          if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4) break;
          scroller.scrollTop += Math.max(scroller.clientHeight - 120, 120);
        }
      }
      if (!documentRow) throw new Error('A document is no longer visible in the WhatsApp Docs list. Scan again.');
      if (documentRow.direction !== 'incoming') throw new Error('The selected document could not be confirmed as received. Scan again.');
      const box = await revealBox(documentRow.row);
      if (box.getAttribute('aria-checked') !== 'true' && !box.checked) box.click();
      await sleep(100);
    }
    await waitFor(() => !disabled(button(scope, 'Download')), 'WhatsApp did not enable the selected documents’ Download button.');
  }

  function validateMedia(frame, item) {
    if (mediaDirection(mediaTiles()[item.index], frame?.sender) !== 'incoming') {
      throw new Error('The selected media could not be confirmed as received. Scan again.');
    }
    if (frame?.sent?.date !== item.date || frame?.sent?.time !== item.time || frame?.sender !== item.sender ||
        (frame.kind && !item.unresolvedKind && frame.kind !== item.kind)) {
      throw new Error('The media order changed since scanning. Scan again to avoid saving the wrong attachment.');
    }
  }

  async function prepareMedia(item) {
    if (!tabNamed('Media') || tabNamed('Media').getAttribute('aria-selected') !== 'true') {
      await selectTab('Media');
    }
    if (mediaTiles().length !== item.tileCount) throw new Error('The Media list changed since scanning. Scan again.');
    const opened = await openTile(item.index);
    if (opened.unavailable) throw new Error(opened.unavailable);
    if (item.token && opened.token && item.token !== opened.token) {
      throw new Error('The title card changed since scanning. Scan again before saving this attachment.');
    }
    const frame = await waitFor(() => mediaFrame()?.ready && mediaFrame(), 'The media item is unavailable for download.', 4300);
    validateMedia(frame, item);
    prepared = { ids: [item.id], chatKey: item.chatKey, modal: view(), identity: frame.identity };
    return { kind: frame.kind ?? item.kind, hd: frame.hd };
  }

  async function route(message) {
    if (message.action === 'cancel-scan') {
      cancelScan = true;
      return {};
    }
    if (message.action === 'list-chats') {
      await closeViewer();
      return chatAdapter().list();
    }
    if (message.action === 'open-chat') return { current: await openChat(message.chatKey) };
    if (message.action === 'chat') return { current: chat(), timezone: targetZone };
    if (message.action === 'scan') return inspectRange(message);
    if (message.action === 'close') {
      await closeViewer();
      return {};
    }
    const ids = message.ids;
    if (!Array.isArray(ids) || !ids.length) throw new Error('The scan is stale. Scan the chat again.');
    const scan = message.chatKey ? scans.get(message.chatKey) :
      [...scans.values()].find(entry => entry.items.has(ids[0]));
    const items = ids.map(id => scan?.items.get(id));
    if (!scan || items.some(item => !item || item.source !== items[0]?.source) ||
        (items[0].source === 'media' && items.length !== 1)) {
      throw new Error('The scan is stale. Scan the chat again.');
    }
    if (message.action === 'prepare') {
      let active;
      try {
        active = chat();
      } catch {
        // The chat picker will reopen the source chat.
      }
      if (active?.chatKey !== scan.current.chatKey || active?.chat !== scan.current.chat) {
        await openChat(scan.current.chatKey);
      }
      assertChat(scan.current);
      prepared = null;
      if (items[0].source === 'document') {
        await prepareDocs(items);
        prepared = { ids: items.map(item => item.id), chatKey: scan.current.chatKey };
        return {};
      }
      return prepareMedia(items[0]);
    }
    if (message.action === 'download') {
      assertChat(scan.current);
      if (prepared?.chatKey !== scan.current.chatKey || JSON.stringify(prepared?.ids) !== JSON.stringify(ids)) {
        throw new Error('The current download selection changed. Retry the attachment.');
      }
      const docs = items[0].source === 'document';
      const scope = docs ? drawer() : view();
      if (docs) {
        const checked = docRows().filter(row => checkbox(row.row)?.getAttribute('aria-checked') === 'true' ||
          checkbox(row.row)?.checked);
        if (checked.length !== items.length || checked.some(row => row.direction !== 'incoming') ||
            items.some(item => !checked.some(row => row.docKey === item.docKey))) {
          throw new Error('The selected documents changed. Retry the download.');
        }
      } else {
        const frame = mediaFrame();
        validateMedia(frame, items[0]);
        if (view() !== prepared.modal || frame.identity !== prepared.identity) {
          throw new Error('The WhatsApp media viewer moved. Re-scan before downloading.');
        }
      }
      const download = button(scope, 'Download');
      if (disabled(download)) throw new Error('This WhatsApp download is no longer ready.');
      download.click();
      return {};
    }
    throw new Error('Unknown WhatsApp archive action.');
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || message?.service !== 'tour-archive') return;
    const exclusive = !['chat', 'cancel-scan'].includes(message.action);
    if (operationActive && exclusive) {
      respond({ ok: false, error: 'The WhatsApp tab is already working on a request.' });
      return;
    }
    if (exclusive) operationActive = true;
    (async () => {
      try {
        respond({ ok: true, ...await route(message) });
      } catch (error) {
        respond({ ok: false, error: error.message });
      } finally {
        if (exclusive) operationActive = false;
      }
    })();
    return true;
  });
})();
