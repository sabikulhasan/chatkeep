(() => {
  if (globalThis.chatKeepChats) return;

  const rowSelector = '[role="row"], [role="listitem"], [data-testid="cell-frame-container"]';
  const frameTitle = '[data-testid="cell-frame-title"]';
  const titleSelector = frameTitle + ', span[title]';
  const visibleName = element => (element?.getAttribute('title') || element?.textContent || '').trim();
  const maximumSteps = 150;
  let inventory = new Map();
  let ambiguousNames = new Set();
  let active;

  function sidebar() {
    const pane = document.querySelector('#pane-side');
    if (!pane) throw new Error('Open or sign in to WhatsApp Web to load your chats.');
    return pane;
  }

  function headerName() {
    const title = document.querySelector('[data-testid="conversation-info-header-chat-title"]') ||
      document.querySelector('[data-testid="conversation-info-header-chat-title-name"]');
    return (title?.textContent || '').trim() || visibleName(title);
  }

  function rowId(row, node) {
    const frame = node.closest('[data-testid="cell-frame-container"]');
    for (const element of [row, frame]) {
      for (const attribute of ['data-chat-id', 'data-id', 'data-jid']) {
        const value = element?.getAttribute(attribute);
        if (value && /^[\w.+:-]+@[\w.]+$/.test(value)) return 'chat:' + value;
      }
    }
    return null;
  }

  function renderedRows(pane, scroller = pane) {
    const rows = new Map();
    const origin = scroller.getBoundingClientRect().top - scroller.scrollTop;
    for (const element of pane.querySelectorAll(titleSelector)) {
      if (!element.getClientRects().length) continue;
      // Prefer the grid/list row wrapper when the click target is nested inside it.
      const role = element.closest('[role="row"], [role="listitem"]');
      const row = role && pane.contains(role) ? role : element.closest(rowSelector);
      if (!row || !pane.contains(row) || rows.has(row)) continue;
      const frame = row.querySelector(frameTitle);
      const node = frame?.querySelector('[title]') || frame || row.querySelector('span[title]');
      const name = visibleName(node);
      if (!name) continue;
      const stableKey = rowId(row, node);
      const index = row.getAttribute('aria-rowindex') || row.getAttribute('aria-posinset');
      const position = index ? 'index:' + index : 'y:' + Math.round(row.getBoundingClientRect().top - origin);
      rows.set(row, { node, row, stableKey, position, name });
    }
    return [...rows.values()];
  }

  function scrollerFor(pane) {
    const first = pane.querySelector(rowSelector);
    for (let element = first?.parentElement; element && pane.contains(element); element = element.parentElement) {
      if (/auto|scroll/.test(getComputedStyle(element).overflowY) &&
          element.scrollHeight > element.clientHeight + 8) return element;
    }
    return pane;
  }

  const settle = () => new Promise(resolve => setTimeout(resolve, 75));

  async function walk(pane, find, restore) {
    const scroller = scrollerFor(pane);
    const originalTop = scroller.scrollTop;
    let bottomChecks = 0;
    try {
      scroller.scrollTop = 0;
      if (originalTop) await settle();
      for (let step = 0; step < maximumSteps; step += 1) {
        const found = find(renderedRows(pane, scroller), scroller);
        if (found) return { found, complete: true };
        const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
        if (atBottom && ++bottomChecks >= 3) return { complete: true };
        if (!atBottom) {
          bottomChecks = 0;
          scroller.scrollTop += Math.max(120, Math.floor(scroller.clientHeight * 0.7));
        }
        await settle();
      }
      return { complete: false };
    } finally {
      if (restore) scroller.scrollTop = originalTop;
    }
  }

  async function list() {
    const pane = sidebar();
    const candidates = new Map();
    for (let attempt = 0; attempt < 12 && !renderedRows(pane).length; attempt += 1) await settle();
    const { complete } = await walk(pane, rows => {
      for (const row of rows) {
        const identity = row.stableKey || JSON.stringify([row.position, row.name]);
        if (!candidates.has(identity)) candidates.set(identity, row);
      }
    }, true);
    const titleCounts = new Map();
    const entries = [...candidates.values()];
    for (const { name } of entries) titleCounts.set(name, (titleCounts.get(name) || 0) + 1);
    const issues = [];
    // WhatsApp does not always expose a stable row identifier. In that case a
    // complete listing is needed to establish that a visible title is unique.
    const chats = entries.filter(row => titleCounts.get(row.name) === 1 && (complete || row.stableKey))
      .map(row => ({ key: row.stableKey || row.name, name: row.name }));
    inventory = new Map(chats.map(entry => [entry.key, entry]));
    ambiguousNames = new Set([...titleCounts].filter(([, count]) => count > 1).map(([name]) => name));
    if (active && !inventory.has(active.chatKey)) active = undefined;
    if (!complete) issues.push('The chat list exceeded the scan limit. Only verified chats are shown.');
    if (ambiguousNames.size) {
      issues.push('Chats with identical titles were omitted to prevent opening the wrong conversation.');
    }
    if (!entries.length) issues.push('No chats were visible in the current WhatsApp chat list.');
    return { chats, issues };
  }

  function current() {
    const chat = headerName();
    if (!chat) throw new Error('Open a chat in WhatsApp Web.');
    if (ambiguousNames.has(chat)) throw new Error('Multiple WhatsApp chats have this title.');
    if (active?.chat === chat) return active;
    active = undefined;
    const known = [...inventory.values()].find(row => row.name === chat);
    if (known) return { chat, chatKey: known.key };
    return { chat, chatKey: chat };
  }

  async function open(selection) {
    const key = typeof selection === 'string' ? selection : selection?.key;
    const expectedName = typeof selection === 'object' ? selection?.name : undefined;
    if (typeof key !== 'string' || !key) throw new Error('Choose a WhatsApp chat before scanning.');
    // WhatsApp Web reloads and extension updates can recreate this content
    // script while the control tab still holds valid chat selections.
    if (!inventory.has(key)) await list();
    const target = inventory.get(key);
    if (!target || (expectedName !== undefined && expectedName !== target.name)) {
      throw new Error('This chat could not be verified in the current WhatsApp list. Refresh chats and select it again.');
    }

    const { found } = await walk(sidebar(), rows => {
      const matches = rows.filter(row => row.name === target.name &&
        (row.stableKey === target.key || (!row.stableKey && row.name === target.key)));
      if (matches.length > 1) throw new Error('Multiple visible chats match this selection. Refresh the chat list.');
      return matches[0];
    }, false);
    if (!found) throw new Error('This chat is no longer visible. Refresh the WhatsApp chat list.');
    found.row.scrollIntoView({ block: 'nearest' });
    await settle();
    const bounds = found.node.getBoundingClientRect();
    const x = bounds.left + bounds.width / 2;
    const y = bounds.top + bounds.height / 2;
    const hit = document.elementFromPoint(x, y);
    const targetNode = hit && found.row.contains(hit) ? hit : found.node;
    const clickOptions = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, button: 0 };
    const actions = [
      // React uses the chat row's pointer and mouse handlers to activate some
      // WhatsApp Web layouts. Calling click() alone omits those events.
      () => {
        targetNode.dispatchEvent(new PointerEvent('pointerdown', { ...clickOptions, buttons: 1, pointerType: 'mouse', isPrimary: true }));
        targetNode.dispatchEvent(new MouseEvent('mousedown', { ...clickOptions, buttons: 1 }));
        targetNode.dispatchEvent(new PointerEvent('pointerup', { ...clickOptions, pointerType: 'mouse', isPrimary: true }));
        targetNode.dispatchEvent(new MouseEvent('mouseup', clickOptions));
        targetNode.dispatchEvent(new MouseEvent('click', { ...clickOptions, detail: 1 }));
      },
      () => {
        const frame = found.node.closest('[data-testid="cell-frame-container"]');
        (frame ?? found.row).click();
      },
      () => {
        found.row.focus({ preventScroll: true });
        found.row.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Enter', code: 'Enter', bubbles: true, cancelable: true, composed: true,
        }));
      },
    ];
    for (const activate of actions) {
      activate();
      for (let attempt = 0; attempt < 16; attempt += 1) {
        if (headerName() === target.name) {
          active = { chat: target.name, chatKey: target.key };
          return active;
        }
        await settle();
      }
    }
    active = undefined;
    throw new Error('WhatsApp did not open the selected chat. Check the WhatsApp tab and try again.');
  }

  globalThis.chatKeepChats = { list, open, current };
})();
