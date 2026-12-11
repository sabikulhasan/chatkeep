# ChatKeep for WhatsApp

Archive incoming photos, videos and documents from one or more WhatsApp Web chats. ChatKeep downloads the files to your computer and builds an offline gallery that shows where each file was sent.

## Install

[Download the latest ChatKeep extension](https://github.com/sabikulhasan/chatkeep/releases/latest). The [illustrated setup guide and demo](https://github.com/sabikulhasan/chatkeep/releases/tag/v0.3.1) show the archive workflow and offline gallery.

1. Extract the ZIP. In Chrome, open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select **ChatKeep**, the extracted folder that contains `manifest.json`. In a source checkout, select the `extension` folder.
3. Sign in to WhatsApp Web. From Chrome’s Extensions menu, open **ChatKeep for WhatsApp**.

## Archive incoming files

1. In ChatKeep, choose the chats you want. Set one date range for all selected chats. Both boundary dates are included in your device’s time zone.
2. Check the download location in `chrome://settings/downloads`. Create **ChatKeep Archive** inside it, then use **Choose archive folder** and allow Chrome to write to that subfolder. You can also select an existing **WhatsApp Tour Archive** folder in the download location. Leave Chrome’s per-file save prompt off for unattended runs.
3. Click **Scan selected chats** and leave WhatsApp Web open. Review the results and warnings, deselect unwanted items, then download the selection.
4. Open `index.html` inside the archive folder. Filter the gallery by chat, date, attachment source or file type. Keep the whole folder together when copying the gallery.

## What is saved

- ChatKeep includes incoming items when WhatsApp Web provides reliable sender evidence. It excludes your own uploads and items whose sender direction cannot be confirmed.
- After downloading, ChatKeep compares file contents by SHA-256. Exact matches use one stored copy, and the gallery keeps the chat attribution for each occurrence.
- **Sent as media** and **Media sent as file** describe how the attachment was sent. ChatKeep keeps the bytes WhatsApp supplies, including any compression already applied.
- WhatsApp Web can only serve available history and media. Check the scan messages before treating a date range as complete.

ChatKeep uses the visible WhatsApp Web controls and may need updates when those controls change. Files, previews and the archive index stay on your computer.
