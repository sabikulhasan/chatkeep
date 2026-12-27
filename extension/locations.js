export const archiveFolder = 'ChatKeep Archive';
export const legacyFolder = 'WhatsApp Tour Archive';

export function isArchiveFolder(name) {
  return name === archiveFolder || name === legacyFolder;
}

// Chrome downloads are relative to Downloads. The picker supplies its direct child.
export function archivePath(name) {
  if (typeof name !== 'string' || !name.trim() || name === '.' || name === '..' ||
      /[\\/\x00-\x1f]/.test(name)) {
    throw new Error('Choose a folder directly inside Chrome’s Downloads folder.');
  }
  return isArchiveFolder(name) ? name : name + '/' + archiveFolder;
}
