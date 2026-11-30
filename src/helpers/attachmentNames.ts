/** Oracle attachment columns use byte limits. Keep the original name intact,
 * while fitting the shorter display/storage-name columns without splitting UTF-8. */
export function fitAttachmentName(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  const extension = /\.[A-Za-z0-9]{1,10}$/.exec(value)?.[0] || '';
  const suffix = Buffer.byteLength(extension, 'utf8') < maxBytes ? extension : '';
  let result = '';
  for (const character of value.slice(0, suffix ? -suffix.length : undefined)) {
    if (Buffer.byteLength(result + character + suffix, 'utf8') > maxBytes) break;
    result += character;
  }
  return result + suffix;
}

export function attachmentNames(file: {org_file_name?: string; file_name?: string; user_file_name?: string}) {
  const original = String(file.org_file_name || file.file_name || '').trim();
  if (!original) throw new Error('Attachment filename is required.');
  if (Buffer.byteLength(original, 'utf8') > 400) throw new Error('Attachment filename is too long. Shorten it to 400 bytes or fewer and upload again.');
  return {
    original,
    filename: fitAttachmentName(String(file.file_name || original), 180),
    display: fitAttachmentName(String(file.user_file_name || original), 75),
  };
}
