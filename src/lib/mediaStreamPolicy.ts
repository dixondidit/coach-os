export const STREAM_CONTENT_TYPE_BY_EXTENSION = {
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  qt: 'video/quicktime',
  webm: 'video/webm',
  avi: 'video/x-msvideo',
  mkv: 'video/x-matroska',
  mpg: 'video/mpeg',
  mpeg: 'video/mpeg',
} as const;

export const STREAM_SUPPORTED_CONTENT_TYPES = [...new Set(Object.values(STREAM_CONTENT_TYPE_BY_EXTENSION))];
export const STREAM_FILE_ACCEPT = STREAM_SUPPORTED_CONTENT_TYPES.join(',');
export const STREAM_FORMAT_LABEL = 'MP4, MOV, WebM, AVI, MKV, MPG, or MPEG';

export function streamContentTypeForFilename(filename: string) {
  const extension = filename.toLocaleLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  return extension ? (STREAM_CONTENT_TYPE_BY_EXTENSION as Record<string, string>)[extension] || null : null;
}

export function isSupportedStreamContentType(contentType: string) {
  return STREAM_SUPPORTED_CONTENT_TYPES.includes(contentType as typeof STREAM_SUPPORTED_CONTENT_TYPES[number]);
}
