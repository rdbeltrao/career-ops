import path from "node:path";

/**
 * Content-Disposition for a served file. Header values must be ByteStrings,
 * so a raw "cv-łukasz-….pdf" makes `new Response` throw. The quoted
 * `filename` is an ASCII fallback; `filename*` carries the real name
 * (RFC 6266).
 *
 * @param {"inline" | "attachment"} type
 * @param {string} filename
 * @returns {string}
 */
function contentDisposition(type, filename) {
  const ascii = filename.replace(/[^\x20-\x7E]/g, "?").replace(/(["\\])/g, "\\$1");
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export function inlineDisposition(filename) {
  return contentDisposition("inline", filename);
}

export function attachmentDisposition(filename) {
  return contentDisposition("attachment", filename);
}

export function cvPdfDisposition(file, downloadFlag) {
  const filename = path.basename(file);
  return downloadFlag === "1" ? attachmentDisposition(filename) : inlineDisposition(filename);
}

/** Read the Unicode filename emitted by inlineDisposition, with a safe fallback. */
export function downloadFilename(disposition, fallback = "download.pdf") {
  const header = disposition ?? "";
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header)?.[1];
  if (encoded) {
    try { return decodeURIComponent(encoded); } catch { /* try the plain filename */ }
  }
  return /filename="((?:\\.|[^"\\])*)"/i.exec(header)?.[1]?.replace(/\\(.)/g, "$1") || fallback;
}
