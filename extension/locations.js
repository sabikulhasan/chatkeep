export const archiveFolder = 'ChatKeep Archive';
export const legacyFolder = 'WhatsApp Tour Archive';

export function isArchiveFolder(name) {
  return name === archiveFolder || name === legacyFolder;
}
