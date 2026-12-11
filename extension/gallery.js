import { brandIcon } from './brand.js';

export function renderGallery(inventory) {
  const data = JSON.stringify(inventory).replace(/[<>&\u2028\u2029]/g, (character) =>
    "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
  );

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' file: data:; media-src 'self' file:; base-uri 'none'; form-action 'none'">
  <title>ChatKeep · Offline archive</title>
  <link rel="icon" href="${brandIcon}" type="image/png">
  <style>${galleryStyles}</style>
</head>
<body>
  <header class="masthead">
    <div class="wrap masthead-content">
      <div class="brand"><img src="${brandIcon}" alt="" width="62" height="62"><h1>ChatKeep</h1></div>
      <p id="archive-summary" class="archive-summary"></p>
    </div>
  </header>
  <main class="wrap">
    <section aria-label="Archive filters" class="filters">
      <label class="search">Search
        <input id="search" type="search" placeholder="Filename, chat, or sender" autocomplete="off">
      </label>
      <label>Chat
        <select id="chat"><option value="">All chats</option></select>
      </label>
      <label>Date sent
        <select id="date"><option value="">All dates</option></select>
      </label>
      <label>Sent as
        <select id="source">
          <option value="">All sources</option>
          <option value="media">Sent as media</option>
          <option value="file-media">Media sent as file</option>
          <option value="file-other">Other documents</option>
        </select>
      </label>
      <label>File type
        <select id="kind">
          <option value="">All types</option>
          <option value="photo">Photos</option>
          <option value="video">Videos</option>
          <option value="document">Documents</option>
        </select>
      </label>
    </section>
    <div class="results">
      <p id="result-count" role="status"></p>
      <button id="reset" type="button" class="plain-button" hidden>Clear filters</button>
    </div>
    <div id="gallery"></div>
    <p id="empty" hidden></p>
    <div class="pagination"><button id="more" type="button" class="light-button" hidden>Show more files</button></div>
  </main>
  <dialog id="detail" aria-labelledby="detail-title">
    <div class="detail-header">
      <div class="detail-heading">
        <h1 id="detail-title"></h1>
        <p id="detail-meta"></p>
      </div>
      <button id="close-detail" type="button" class="icon-button" aria-label="Close file preview" command="close" commandfor="detail" autofocus>×</button>
    </div>
    <div id="preview" class="viewer"></div>
    <div class="detail-footer">
      <div class="viewer-navigation">
        <button id="previous-file" type="button" class="light-button" aria-label="Previous file">←</button>
        <button id="next-file" type="button" class="light-button" aria-label="Next file">→</button>
        <span id="viewer-position"></span>
      </div>
      <a id="open-file" class="primary-button" target="_blank" rel="noopener noreferrer">Open file</a>
    </div>
    <details class="details">
      <summary id="occurrence-summary">Where it was sent</summary>
      <ul id="occurrences"></ul>
    </details>
  </dialog>
  <script id="archive-data" type="application/json">${data}</script>
  <script>(${galleryClient.toString()})();</script>
</body>
</html>`;
}

function galleryClient() {
  const inventory = JSON.parse(document.getElementById("archive-data").textContent);
  const fields = ["search", "chat", "date", "source", "kind"].map((id) => document.getElementById(id));
  const [search, chat, date, source, kind] = fields;
  const summary = document.getElementById("archive-summary");
  const gallery = document.getElementById("gallery");
  const count = document.getElementById("result-count");
  const reset = document.getElementById("reset");
  const more = document.getElementById("more");
  const empty = document.getElementById("empty");
  const dialog = document.getElementById("detail");
  const close = document.getElementById("close-detail");
  const preview = document.getElementById("preview");
  const title = document.getElementById("detail-title");
  const detailMeta = document.getElementById("detail-meta");
  const openFile = document.getElementById("open-file");
  const previousFile = document.getElementById("previous-file");
  const nextFile = document.getElementById("next-file");
  const viewerPosition = document.getElementById("viewer-position");
  const occurrences = document.getElementById("occurrences");
  const occurrenceSummary = document.getElementById("occurrence-summary");
  const assets = new Map(inventory.assets.map((asset) => [asset.hash, asset]));
  const chatTitles = new Map();
  const chronology = new Intl.DateTimeFormat("en-GB", { dateStyle: "full", timeZone: "UTC" });
  const shortDate = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "UTC" });
  const chatOrder = new Intl.Collator(undefined, { numeric: true });
  const pageSize = 72;

  function node(tag, className, label) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (label !== undefined) element.textContent = label;
    return element;
  }

  function localPath(path) {
    if (typeof path !== "string" || /[\\\x00-\x1f]/.test(path)) return null;
    const parts = path.split("/");
    if (parts.some((part) => !part || part === "." || part === "..")) return null;
    return "./" + parts.map(encodeURIComponent).join("/");
  }

  function dayLabel(day, format = chronology) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return "Date unavailable";
    const parsed = new Date(day + "T12:00:00Z");
    return Number.isFinite(parsed.valueOf()) ? format.format(parsed) : "Date unavailable";
  }

  function sizeLabel(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return "";
    if (bytes < 1000) return bytes + " B";
    for (const [unit, divisor] of [["GB", 1e9], ["MB", 1e6], ["KB", 1e3]]) {
      if (bytes >= divisor) return Number((bytes / divisor).toPrecision(3)) + " " + unit;
    }
    return "";
  }

  function kindOf(item, asset) {
    if (asset.mime?.startsWith("image/")) return "photo";
    if (asset.mime?.startsWith("video/")) return "video";
    return item.kind;
  }

  function sourceOf(item) {
    if (item.source === "media") return "media";
    return item.kind === "document" ? "file-other" : "file-media";
  }

  const sourceLabels = {
    media: "Sent as media",
    "file-media": "Media sent as file",
    "file-other": "Other document",
  };
  const kindLabels = { photo: "Photo", video: "Video", document: "Document" };
  const tags = new Map();

  function appendBadges(target, refs) {
    for (const source of new Set(refs.map((item) => item.sourceType))) {
      const badge = node("span", "badge " + source, sourceLabels[source]);
      target.append(badge);
    }
    if (refs.some((item) => item.hd)) target.append(node("span", "badge hd", "HD"));
  }

  function addOption(select, value, label) {
    const option = node("option", "", label);
    option.value = value;
    select.append(option);
  }

  const rows = inventory.items.flatMap((item) => {
    const asset = assets.get(item.hash);
    if (!asset) return [];
    const chatValue = item.chatKey || item.chat || "";
    if (chatValue) chatTitles.set(chatValue, item.chat || chatValue);
    const row = {
      ...item,
      asset,
      chatValue,
      kind: kindOf(item, asset),
      searchText: [item.name, item.chat, item.sender].filter(Boolean).join(" ").toLocaleLowerCase(),
    };
    row.sourceType = sourceOf(row);
    if (!tags.has(item.hash)) tags.set(item.hash, []);
    tags.get(item.hash).push(row);
    return [row];
  }).sort((a, b) => (b.date || "").localeCompare(a.date || "") ||
    (b.time || "").localeCompare(a.time || "") || chatOrder.compare(a.name || "", b.name || ""));

  const dateOptions = new Set(rows.map((row) => row.date).filter(Boolean));
  for (const [key, label] of Array.from(chatTitles).sort((a, b) => chatOrder.compare(a[1], b[1]))) {
    addOption(chat, key, label);
  }
  for (const day of dateOptions) addOption(date, day, dayLabel(day));

  const resultsLabel = (length) => length + (length === 1 ? " file" : " files");
  const assetList = [...tags.keys()].map((hash) => assets.get(hash));
  const totalSize = sizeLabel(assetList.reduce((total, asset) => total + (asset.size || 0), 0));
  summary.textContent = [resultsLabel(tags.size), totalSize].filter(Boolean).join(" · ");

  let matches = [];
  let rendered = 0;
  let activeDay;
  let activeGrid;
  let activeFile;

  function attachmentName(asset, row) {
    return row.name || asset.path?.split("/").at(-1) || "Attachment";
  }

  function documentSymbol(asset, row) {
    if (row.kind === "video") return "▶";
    if (row.kind === "photo") return "IMG";
    if (asset.mime === "application/pdf") return "PDF";
    const name = attachmentName(asset, row);
    const suffix = /\.([a-z\d]{1,5})$/i.exec(name)?.[1];
    return suffix?.toUpperCase() || "FILE";
  }

  function card(refs, index) {
    const row = refs[0];
    const { asset } = row;
    const name = attachmentName(asset, row);
    const article = node("article", "card");
    const trigger = node("button", "file-trigger");
    trigger.type = "button";
    trigger.setAttribute("aria-label", "Preview " + name);
    trigger.addEventListener("click", () => showDetail(index));

    const tile = node("span", "tile " + row.kind);
    const rawThumbnail = asset.thumbnail || asset.thumbPath || (row.kind === "photo" ? asset.path : null);
    const path = localPath(rawThumbnail);
    const emblem = node("span", "file-emblem", documentSymbol(asset, row));
    emblem.setAttribute("aria-hidden", "true");
    tile.append(emblem);
    if (path) {
      const image = node("img", "thumb");
      image.alt = "";
      image.loading = "lazy";
      image.decoding = "async";
      image.addEventListener("error", () => image.remove(), { once: true });
      image.src = path;
      tile.append(image);
    }
    if (row.kind === "video" && path) {
      const play = node("span", "video-indicator", "▶");
      play.setAttribute("aria-hidden", "true");
      tile.append(play);
    }

    const info = node("span", "file-info");
    const displayName = node("span", "file-name", name);
    displayName.title = name;
    const detailLine = [row.chat, kindLabels[row.kind], sizeLabel(asset.size)].filter(Boolean).join(" · ");
    info.append(displayName, node("span", "file-context", detailLine));
    const labels = node("span", "badges");
    const occurrences = tags.get(row.hash);
    appendBadges(labels, occurrences);
    if (occurrences.length > 1) labels.append(node("span", "badge exact-match", "Exact duplicate"));

    info.append(labels);
    trigger.append(tile, info);
    article.append(trigger);
    return article;
  }

  function showPage() {
    const fragment = document.createDocumentFragment();
    const end = Math.min(rendered + pageSize, matches.length);
    for (let index = rendered; index < end; index += 1) {
      const refs = matches[index];
      const day = refs[0].date || "";
      if (day !== activeDay) {
        activeDay = day;
        const section = node("section", "day");
        section.append(node("h2", "", dayLabel(day)));
        activeGrid = node("div", "grid");
        section.append(activeGrid);
        fragment.append(section);
      }
      activeGrid.append(card(refs, index));
    }
    gallery.append(fragment);
    rendered = end;
    more.hidden = rendered >= matches.length;
  }

  function applyFilters() {
    const query = search.value.toLocaleLowerCase().trim();
    const grouped = new Map();
    for (const row of rows) {
      if ((query && !row.searchText.includes(query)) ||
          (chat.value && row.chatValue !== chat.value) ||
          (date.value && row.date !== date.value) ||
          (source.value && row.sourceType !== source.value) ||
          (kind.value && row.kind !== kind.value)) continue;
      if (!grouped.has(row.hash)) grouped.set(row.hash, []);
      grouped.get(row.hash).push(row);
    }
    matches = Array.from(grouped.values());
    gallery.replaceChildren();
    rendered = 0;
    activeDay = undefined;
    activeGrid = undefined;
    count.textContent = resultsLabel(matches.length);
    reset.hidden = fields.every((field) => !field.value);
    empty.hidden = matches.length > 0;
    empty.textContent = rows.length ? "No files match these filters." : "This archive is empty.";
    showPage();
  }

  function showPreview(asset, row, name) {
    const path = localPath(asset.path);
    const fallback = node("p", "preview-placeholder", "Preview unavailable. Open the file below.");
    if (path && row.kind === "photo") {
      const image = node("img", "original");
      image.alt = name;
      image.addEventListener("error", () => {
        const thumbnail = localPath(asset.thumbnail || asset.thumbPath);
        if (thumbnail && image.getAttribute("src") !== thumbnail) {
          image.src = thumbnail;
        } else {
          image.replaceWith(fallback);
        }
      });
      image.src = path;
      preview.append(image);
    } else if (path && row.kind === "video") {
      const video = node("video", "original");
      video.controls = true;
      video.playsInline = true;
      video.preload = "metadata";
      video.width = Math.round(asset.width) || 1280;
      video.height = Math.round(asset.height) || 720;
      const poster = localPath(asset.thumbnail || asset.thumbPath);
      if (poster) video.poster = poster;
      video.addEventListener("error", () => video.replaceWith(fallback), { once: true });
      video.src = path;
      preview.append(video);
    } else {
      const label = asset.mime === "application/pdf" ? "Open the PDF to view it in Chrome." : fallback.textContent;
      preview.append(node("span", "file-emblem", documentSymbol(asset, row)), node("p", "preview-placeholder", label));
    }
  }

  function showDetail(index) {
    if (index < 0 || index >= matches.length) return;
    activeFile = index;
    const [row] = matches[index];
    const { asset } = row;
    const name = attachmentName(asset, row);
    title.textContent = name;
    const dimensions = asset.width > 0 && asset.height > 0 ? asset.width + " × " + asset.height : "";
    detailMeta.textContent = [row.chat, dayLabel(row.date, shortDate), sizeLabel(asset.size), dimensions]
      .filter(Boolean).join(" · ");
    viewerPosition.textContent = index + 1 + " of " + matches.length;
    previousFile.disabled = index === 0;
    nextFile.disabled = index === matches.length - 1;
    preview.replaceChildren();
    showPreview(asset, row, name);

    const target = localPath(asset.path);
    openFile.hidden = target === null;
    if (target) {
      openFile.href = target;
      const pdf = asset.mime === "application/pdf" && /\.pdf$/i.test(asset.path);
      const safeMedia = /^(image\/(jpeg|png|gif|webp|avif|heic|heif|bmp|tiff)|video\/[\w.+-]+)$/i
        .test(asset.mime || "") && /\.(jpe?g|png|gif|webp|avif|heic|heif|bmp|tiff?|mp4|m4v|mov|webm|avi|mkv|wmv|mpeg|mpg|3gp|3g2|ogv|ts)$/i.test(asset.path);
      openFile.textContent = pdf ? "Open PDF" : safeMedia ? "Open file" : "Save file";
      openFile.toggleAttribute("download", !pdf && !safeMedia);
      if (pdf || safeMedia) openFile.target = "_blank";
      else openFile.removeAttribute("target");
    } else {
      openFile.removeAttribute("href");
    }

    const all = tags.get(row.hash);
    occurrenceSummary.textContent = all.length === 1 ? "Where it was sent" : "Where it was sent (" + all.length + ")";
    occurrences.replaceChildren(...all.map((item) => {
      const entry = node("li");
      const where = [item.chat, dayLabel(item.date, shortDate), item.time, item.sender]
        .filter(Boolean).join(" · ");
      const labels = node("span", "badges");
      appendBadges(labels, [item]);
      entry.append(node("span", "", where), labels);
      return entry;
    }));
    if (!dialog.open) dialog.showModal();
  }

  for (const field of fields) field.addEventListener(field === search ? "input" : "change", applyFilters);
  reset.addEventListener("click", () => {
    for (const field of fields) field.value = "";
    applyFilters();
    search.focus();
  });
  more.addEventListener("click", () => {
    const firstNewFile = rendered;
    showPage();
    gallery.querySelectorAll(".file-trigger")[firstNewFile]?.focus();
  });
  if (!("commandForElement" in HTMLButtonElement.prototype)) {
    close.addEventListener("click", () => dialog.close());
  }
  previousFile.addEventListener("click", () => showDetail(activeFile - 1));
  nextFile.addEventListener("click", () => showDetail(activeFile + 1));
  dialog.addEventListener("close", () => preview.replaceChildren());
  dialog.addEventListener("keydown", (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.target.closest("video")) return;
    if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    showDetail(activeFile + (event.key === "ArrowLeft" ? -1 : 1));
  });
  applyFilters();
}

const galleryStyles = `
  :root {
    color-scheme: light;
    font-family: system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
    color: #172923;
    background: #f7f7f1;
    --line: #d7dfd4;
    --quiet: #52645a;
    --pine: #174c3d;
  }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { margin: 0; min-inline-size: 280px; }
  .wrap { margin-inline: auto; max-inline-size: 95rem; padding-inline: clamp(1rem, 4vw, 3.5rem); }
  .masthead { background: linear-gradient(105deg, #13243f, #1b3e52); color: #f7fffc; border-block-end: 4px solid #a4f3d0; }
  .masthead-content { padding-block: clamp(1.6rem, 6vw, 4.4rem) clamp(1.6rem, 4.6vw, 3.2rem); }
  h1, h2, p { margin: 0; }
  .brand { display: flex; align-items: center; gap: clamp(.75rem, 2vw, 1.35rem); }
  .brand img { flex-shrink: 0; width: clamp(2.5rem, 6vw, 3.875rem); height: auto; }
  .masthead h1 { font-size: clamp(2.3rem, 7vw, 4.5rem); line-height: 1; letter-spacing: -.067em; font-weight: 760; }
  .archive-summary { margin-block-start: .7rem; color: #dae7cc; font-size: .94rem; font-variant-numeric: tabular-nums; }
  main { padding-block: clamp(1.12rem, 3vw, 2rem) 3.5rem; }
  .filters { display: grid; grid-template-columns: 1.5fr repeat(4, minmax(0, 1fr)); gap: .75rem; }
  .filters label { display: grid; gap: .4rem; min-inline-size: 0; color: #42574b; font-size: .79rem; font-weight: 700; }
  .filters input, .filters select {
    inline-size: 100%; min-inline-size: 0; min-block-size: 2.7rem; border: 1px solid #bac9bc; border-radius: .55rem;
    font: inherit; font-size: .9rem; font-weight: 500; padding: .48rem .62rem; background: #fff; color: #172923;
  }
  .results { display: flex; justify-content: space-between; align-items: center; margin-block: .95rem 1rem; min-block-size: 2rem; }
  .results p { color: var(--quiet); font-size: .87rem; font-variant-numeric: tabular-nums; }
  .day { margin-block-end: 1.8rem; }
  .day h2 { font-size: 1.06rem; font-weight: 750; margin-block-end: .65rem; padding-block-start: .75rem; border-block-start: 1px solid var(--line); }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(10.5rem, 100%), 1fr)); gap: .7rem; }
  .card { min-inline-size: 0; display: flex; }
  .file-trigger {
    inline-size: 100%; min-inline-size: 0; border: 1px solid var(--line); padding: 0; border-radius: .69rem;
    background: #fff; text-align: start; overflow: hidden; display: flex; flex-direction: column; color: inherit; font: inherit; cursor: pointer;
  }
  .file-trigger:hover { border-color: #699681; }
  .tile { position: relative; display: grid; place-items: center; inline-size: 100%; aspect-ratio: 4 / 3; background: #e3ebe1; color: #315849; overflow: hidden; }
  .tile.video { background: #dce8e4; }
  .tile.document { background: #eae8db; color: #68572d; }
  .thumb { inline-size: 100%; block-size: 100%; display: block; object-fit: cover; position: absolute; inset: 0; }
  .file-emblem {
    display: grid; place-items: center; inline-size: 3.1rem; block-size: 3.8rem; border: 1px solid currentColor;
    border-radius: .3rem; font-size: .8rem; font-weight: 760; letter-spacing: .04em; opacity: .86;
  }
  .video-indicator {
    position: absolute; inset-block-end: .55rem; inset-inline-end: .55rem; display: grid; place-items: center;
    inline-size: 1.7rem; block-size: 1.7rem; border-radius: 50%; color: #fff; background: #102d28; font-size: .66rem;
  }
  .file-info { min-inline-size: 0; inline-size: 100%; display: grid; gap: .27rem; padding: .64rem .62rem .72rem; }
  .file-name, .file-context { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .file-name { font-size: .84rem; font-weight: 760; }
  .file-context { font-size: .74rem; color: var(--quiet); }
  .badges { display: flex; flex-wrap: wrap; gap: .25rem; margin-block-start: .12rem; }
  .badge {
    display: inline-block; padding: .22rem .38rem; border-radius: .25rem; color: #1a523e; background: #e0efe4;
    font-size: .67rem; font-weight: 720; line-height: 1.12; white-space: nowrap;
  }
  .badge.file-media { color: #524211; background: #f1eac9; }
  .badge.file-other { color: #3b4d62; background: #e9edf3; }
  .badge.exact-match { color: #254765; background: #dcebf8; }
  .badge.hd { color: #3e4264; background: #e9e6f3; }
  .plain-button, .light-button, .icon-button, .primary-button {
    display: inline-grid; place-items: center; min-block-size: 2.55rem; padding: .45rem .72rem; border-radius: .44rem;
    font: inherit; font-size: .83rem; font-weight: 740; cursor: pointer; text-decoration: none;
  }
  .plain-button { background: transparent; color: var(--pine); border: 1px solid transparent; }
  .plain-button:hover, .light-button:hover, .icon-button:hover { background: #e9f0e7; }
  .light-button, .icon-button { background: #fff; color: var(--pine); border: 1px solid #bac9bc; }
  .primary-button { background: var(--pine); color: #fff; border: 1px solid transparent; }
  .primary-button:hover { background: #0c392d; }
  :focus-visible { outline: 3px solid #287955; outline-offset: 2px; }
  .light-button:disabled { opacity: .55; cursor: default; }
  #empty { text-align: center; padding: 2.75rem 0; color: var(--quiet); border-block: 1px solid var(--line); }
  .pagination { text-align: center; }
  dialog {
    inline-size: min(calc(100% - 1.5rem), 62rem); max-block-size: calc(100% - 1.5rem);
    padding: 0; border: 1px solid var(--line); border-radius: .75rem; background: #fff; color: inherit;
    box-shadow: 0 1.5rem 4rem #081d1955;
  }
  dialog:modal { overscroll-behavior: contain; }
  dialog::backdrop { background: #0c241dc7; overflow: hidden; overscroll-behavior: contain; }
  .detail-header, .detail-footer {
    display: flex; justify-content: space-between; align-items: center; padding: .7rem 1rem; gap: .7rem;
  }
  .detail-heading { min-inline-size: 0; }
  .detail-heading h1 { overflow-wrap: anywhere; font-size: 1.05rem; line-height: 1.25; }
  .detail-heading p { margin-block-start: .24rem; color: var(--quiet); font-size: .78rem; }
  .icon-button { padding: 0; font-size: 1.3rem; flex-shrink: 0; inline-size: 2.5rem; }
  .viewer {
    min-block-size: 9rem; background: #101e1a; color: #dce6df; display: grid; justify-items: center;
    align-content: center; gap: .8rem; padding: .5rem .8rem;
  }
  .viewer > .original { display: block; max-inline-size: 100%; max-block-size: 56vh; object-fit: contain; }
  .viewer video { inline-size: min(100%, 56rem); block-size: auto; }
  .preview-placeholder { font-size: .9rem; text-align: center; }
  .viewer-navigation { display: flex; align-items: center; gap: .35rem; }
  .viewer-navigation span { color: var(--quiet); font-size: .79rem; margin-inline-start: .18rem; }
  .details { border-block-start: 1px solid var(--line); padding: .68rem 1rem .82rem; font-size: .85rem; color: #354c43; }
  .details summary { cursor: pointer; font-weight: 700; }
  .details ul { list-style: none; padding: 0; margin: .4rem 0 0; }
  .details li { display: flex; align-items: baseline; gap: .45rem; flex-wrap: wrap; padding-block: .35rem; border-block-end: 1px solid var(--line); }
  @media (max-width: 48rem) {
    .filters { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .65rem; }
    .search { grid-column: 1 / -1; }
  }
  @media (max-width: 25rem) {
    .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .48rem; }
  }
`;
