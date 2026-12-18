import { unwrapReportUrlToken } from "./core/report-url-token.mjs";
import { canonicalJobKey, normalizeUrl } from "./core/url-key.mjs";
import { postingHref, readTrackerUrl } from "./posting-url.mjs";

// Only the token right after a label: a link further along the line is prose,
// and can name a different opening. `**URL:**` may sit inline in the header
// (the core's resolveReportUrl rule); the official posting is its own line, as
// merge-tracker.mjs reads it.
const URL_FIELDS = [
  /\*\*URL:\*\*[ \t]*(\S+)/,
  /^ {0,3}\*\*Official employer posting:\*\*[ \t]*(\S+)/i,
];

/**
 * The posting URLs a report's header records. The tracker row may hold a
 * job-board link while the inbox holds the employer's, or the other way round.
 * Body sections, fences and comments are not metadata (same stop as
 * merge-tracker.mjs).
 *
 * @param {string} report
 * @returns {string[]}
 */
export function reportPostingUrls(report) {
  const urls = [];
  for (const line of report.split(/\r\n?|\n/)) {
    if (/^[ \t]*(?:#{2,}(?:\s|$)|`{3,}|~{3,}|<!--)/.test(line)) break;
    for (const field of URL_FIELDS) {
      const token = line.match(field)?.[1];
      const url = token && postingHref(unwrapReportUrlToken(token));
      if (url) urls.push(url);
    }
  }
  return urls;
}

/**
 * A saved tracker row completes its inbox discovery even when the evaluator
 * did not update pipeline.md's checkbox. The row's own URL and its report's
 * URLs (`reportUrls`) both count. Use posting identity, never a title
 * or company match: sibling openings must stay available for evaluation.
 *
 * @template {{ url: string, done: boolean }} T
 * @param {T[]} inbox
 * @param {{url?: string, reportUrls?: string[]}[]} applications
 * @returns {T[]}
 */
export function reconcileInbox(inbox, applications) {
  const tracked = new Set(applications
    .flatMap((app) => [readTrackerUrl(app.url), ...(app.reportUrls ?? [])])
    .map((url) => canonicalJobKey(url))
    .filter(Boolean));
  return inbox.map((job) => {
    const key = canonicalJobKey(job.url);
    return !job.done && key && tracked.has(key) ? { ...job, done: true } : job;
  });
}

/**
 * The comparison key of an inbox or report URL: the canonical URL when it is
 * an http(s) posting, else the trimmed string itself.
 * @param {string} url
 * @returns {string}
 */
export function inboxKey(url) {
  const s = String(url ?? "").trim();
  return canonicalJobKey(s) || normalizeUrl(s) || s;
}

/**
 * Pending inbox postings: not done, not evaluated, one per posting.
 *
 * pipeline.md can list the same posting twice, and a posting can be under
 * Pending while a report for it already exists (an evaluation path that did
 * not move the row, a URL that differs by a tracking parameter or a trailing
 * slash). Both are keyed with the same posting key the core uses
 * (url-key.mjs mirror), so the header count, the tab count and the triage
 * list agree on one number and the INBOX shows only postings that still need
 * an evaluation.
 *
 * @template {{ url: string, done: boolean }} T
 * @param {T[]} inbox
 * @param {Iterable<string>} [evaluatedKeys] posting keys (inboxKey) that already have a report
 * @returns {T[]}
 */
export function pendingInbox(inbox, evaluatedKeys = new Set()) {
  const evaluated = evaluatedKeys instanceof Set ? evaluatedKeys : new Set(evaluatedKeys);
  const seen = new Set();
  const out = [];
  for (const j of inbox) {
    const key = inboxKey(j.url);
    if (j.done || seen.has(key) || evaluated.has(key)) continue;
    seen.add(key);
    out.push(j);
  }
  return out;
}
