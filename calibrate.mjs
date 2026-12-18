// @ts-check
/**
 * calibrate.mjs — Does your evaluation scoring predict your real outcomes? (#3315, part of #1724)
 *
 * Reads the tracker and the outcome journals under data/outcomes/ (written by
 * outcome.mjs) and answers the question the learning loop exists for: do your
 * higher-scored applications actually convert better FOR YOU?
 *
 * Strictly advisory. This script never edits scoring rules, thresholds,
 * modes/_shared.md, or any user file — it reads, aggregates, and reports.
 * The scoring system stays global; what is personal is the evidence about
 * how it performs on your search.
 *
 * Usage:
 *   node calibrate.mjs                  (human-readable report)
 *   node calibrate.mjs --json           (full JSON to stdout)
 *   node calibrate.mjs --min-band-n 5   (per-band sample floor, default 5)
 *   node calibrate.mjs --jev            (also band the Jev pre-screen score and
 *                                        verdict read from each report's Machine
 *                                        Summary `jev:` block; see docs/JEV.md)
 *   node calibrate.mjs --self-test
 *
 * Honesty rules, in order of importance:
 *   - An application still in flight (Applied/Responded/Assessment with no
 *     recorded outcome) is NOT a data point. Counting it as a failure would punish
 *     recent applications; counting it as a success would flatter everything.
 *     It is excluded from every rate and reported separately as in-flight.
 *   - No percentage is printed on a band below the sample floor. "2 of 3
 *     got interviews" is an anecdote wearing a rate's clothes.
 *   - Evidence precedence: the outcome journal (data/outcomes/) wins, then the
 *     transition ledger (data/status-log.tsv), then the tracker status. The
 *     journal records what actually happened (outcome.mjs); the ledger records
 *     the stages a row passed through (set-status.mjs), so a declined offer now
 *     sitting in Discarded still counts as an offer; the current status is only
 *     a workflow snapshot and loses that history.
 */

import { readFileSync, readdirSync, existsSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import {
  parseTrackerRow, resolveColumns, isSeparatorRow, isHeaderRow, extractTrackerReportLinks, firstLinkTarget, parseScore,
} from './tracker-parse.mjs';
import { resolveTrackerPath, resolveWorkspaceRoot, loadCanonicalStates } from './tracker-utils.mjs';
import { getCareerOpsRoot } from './path-resolver.mjs';
import { canonicalOutcome } from './lib/outcome-types.mjs';
import { outcomeDirsFor } from './lib/outcome-dir.mjs';
import { loadYaml } from './lib/yaml-document.mjs';
import { statusLogPath } from './lib/status-hooks.mjs';
import { parseStatusLog, replayObservations } from './funnel-velocity.mjs';
import { LEDGER_SOURCE as CLOSE_STALE_SOURCE } from './close-stale.mjs';

const CODE_ROOT = dirname(fileURLToPath(import.meta.url));
const STATES_FILE = join(CODE_ROOT, 'templates/states.yml');

// The USER's data root, not this file's directory. It was __dirname under the
// name CAREER_OPS, so resolveTrackerPath() looked inside the checkout and a user
// with CAREER_OPS_ROOT (or a .career-ops-data marker) got "No tracker found ...
// nothing to calibrate yet" — which reads as "you have no outcome data",
// exactly the thing this advisory is meant to answer.
const DATA_ROOT = getCareerOpsRoot();

/**
 * @typedef {{ reachedInterview: boolean, reachedOffer: boolean }} Reach
 * @typedef {{ source: 'journal'|'ledger'|'tracker', type: string, reachedInterview: boolean, reachedOffer: boolean, terminal?: boolean }} OutcomeVerdict
 * @typedef {{ num: number, company: string, score: number|null, status: string, report: string, notes: string }} TrackerRow
 * @typedef {{ num: number, company: string, score: number|null, status: string }} CalibrationRow
 * @typedef {{ latestType: string|null, feedback: string[], splitAcross?: string[] }} Journal
 * @typedef {{ n: number, interviews: number, offers: number, interviewRate: number|null, offerRate: number|null }} BandStats
 * @typedef {{ band: string } & BandStats} ScoreBand
 * @typedef {{ verdict: string } & BandStats} VerdictBand
 * @typedef {{ fit: number|null, score: number|null, verdict: string, blocking: string[] }} JevInfo
 * @typedef {{ resolved: number, scored: number, notRun: number, noReport: number, bands: ScoreBand[], verdicts: VerdictBand[] }} JevCalibration
 * @typedef {{ kind: 'insufficient'|'separating'|'inverted'|'flat', text: string }} CalibrationVerdict
 * @typedef {{ num: number, company: string, feedback: string }} FeedbackLine
 * @typedef {{ resolved: number, inFlight: number, unscored: number, bands: ScoreBand[], verdict: CalibrationVerdict, feedback: FeedbackLine[], jev?: JevCalibration }} Calibration
 */

// --- Outcome semantics ---------------------------------------------------
//
// Two tiers, both cumulative: reaching an interview is success tier 1
// whatever happened afterwards (an offer you declined still proves the
// scoring picked a matchable role), and an offer is tier 2. `rejected` and
// `no_response` are terminal negatives. `interview_only` means the process
// ended after interviews with no offer — it still reached tier 1.
// Keyed by CANONICAL type only. outcome.mjs accepts fourteen spellings and
// writes whichever one was typed straight into the journal, so every read goes
// through canonicalOutcome() first — a private list of the seven canonical
// names silently ignored the other seven (see lib/outcome-types.mjs).
/** @type {Record<string, { reachedInterview: boolean, reachedOffer: boolean, terminal: boolean }>} */
export const JOURNAL_OUTCOMES = {
  hired: { reachedInterview: true, reachedOffer: true, terminal: true },
  offer_received: { reachedInterview: true, reachedOffer: true, terminal: true },
  offer_declined: { reachedInterview: true, reachedOffer: true, terminal: true },
  interview_progress: { reachedInterview: true, reachedOffer: false, terminal: false },
  interview_only: { reachedInterview: true, reachedOffer: false, terminal: true },
  rejected: { reachedInterview: false, reachedOffer: false, terminal: true },
  no_response: { reachedInterview: false, reachedOffer: false, terminal: true },
};

// Tracker statuses that resolve an application even without a journal.
// `interview`/`offer`/`hired` prove tier reach; `rejected` is terminal
// negative. Everything else (applied, responded, assessment, evaluated…) is
// in-flight or pre-application and carries no outcome evidence.
/** @type {Record<string, Reach>} */
const TRACKER_TERMINAL = {
  hired: { reachedInterview: true, reachedOffer: true },
  offer: { reachedInterview: true, reachedOffer: true },
  interview: { reachedInterview: true, reachedOffer: false },
  rejected: { reachedInterview: false, reachedOffer: false },
};

const BANDS = [
  { key: '<3.5', min: -Infinity, max: 3.5 },
  { key: '3.5-3.9', min: 3.5, max: 4.0 },
  { key: '4.0-4.4', min: 4.0, max: 4.5 },
  { key: '>=4.5', min: 4.5, max: Infinity },
];

/**
 * How one tracker row resolves, in evidence order: journal, ledger, tracker
 * status. Shared by the LLM-score calibration and the Jev calibration so the
 * two tables count the same population.
 *
 * @param {{status: string}} row
 * @param {{latestType: string|null}|undefined} journal
 * @param {Reach|undefined} led
 * @returns {{kind: 'resolved', verdict: OutcomeVerdict} | {kind: 'inFlight'} | {kind: 'outside'}}
 */
function resolveOutcome(row, journal, led, closedNoResponse = new Map()) {
  if (journal?.latestType) {
    return { kind: 'resolved', verdict: { source: 'journal', type: journal.latestType, ...JOURNAL_OUTCOMES[journal.latestType] } };
  }
  if (led && (led.reachedInterview || led.reachedOffer)) {
    // Ledger evidence: the row passed through interview/offer per its
    // transition history, so it resolves at that tier even though its current
    // status is now terminal (a declined offer reads as Discarded, an
    // interview that ended in rejection reads as Rejected). Offer implies
    // interview, so reachedInterview is always true on this branch.
    return { kind: 'resolved', verdict: { source: 'ledger', type: led.reachedOffer ? 'offer' : 'interview', reachedInterview: true, reachedOffer: !!led.reachedOffer } };
  }
  const s = String(row.status || '').replace(/\*\*/g, '').trim().toLowerCase().replace(/\s+\d{4}-\d{2}-\d{2}.*$/, '');
  if (closedNoResponse.get(row.num) === s) return { kind: 'resolved', verdict: { source: 'ledger', type: 'no_response', ...JOURNAL_OUTCOMES.no_response } };
  if (TRACKER_TERMINAL[s]) return { kind: 'resolved', verdict: { source: 'tracker', type: s, ...TRACKER_TERMINAL[s] } };
  // Assessment (#4317) sits between Applied and Interview, so a row there is
  // in flight like the two before it, not outside the population.
  if (['applied', 'responded', 'assessment'].includes(s)) return { kind: 'inFlight' };
  return { kind: 'outside' }; // evaluated / discarded / skip with no stage history — outside calibration's population
}

/**
 * Counts and, at or above the sample floor, rates for one group of resolved
 * rows. Below the floor the counts are still shown and the RATES are withheld:
 * the reader can see the raw anecdote without being handed a fake rate.
 *
 * @param {Reach[]} members
 * @param {number} minBandN
 * @returns {BandStats}
 */
function bandStats(members, minBandN) {
  const interviews = members.filter((r) => r.reachedInterview).length;
  const offers = members.filter((r) => r.reachedOffer).length;
  const enough = members.length >= minBandN;
  return {
    n: members.length,
    interviews,
    offers,
    interviewRate: enough ? Math.round((interviews / members.length) * 100) : null,
    offerRate: enough ? Math.round((offers / members.length) * 100) : null,
  };
}

/**
 * Parse one outcome.md journal into its latest entry + all verbatim feedback.
 *
 * The journal is append-only (outcome.mjs), so the LAST `## Entry:` block is
 * the current truth — an application that went interview_progress and later
 * rejected must read as rejected, not as its happiest historical moment.
 *
 * @param {string} text
 * @returns {{ latestType: string|null, feedback: string[] }}
 */
export function parseOutcomeJournal(text) {
  // A journal saved with CRLF endings (a Windows editor) keeps its blockquote
  // lines intact only after the endings are normalized: `.` stops at the CR.
  const entries = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split(/^## Entry: /m).slice(1);
  let latestType = null;
  const feedback = [];
  for (const entry of entries) {
    const typeMatch = entry.match(/^- \*\*Outcome Type\*\*: *(\S+)/m);
    // Assigned UNCONDITIONALLY when the field is present, including when it
    // resolves to null. The last entry is the truth, so a final entry this
    // vocabulary cannot read must not leave the previous one standing —
    // `interview_progress` then `withdrawn_by_employer` is not an application
    // still progressing through interviews. Clearing it falls through to the
    // tracker status, which is the honest answer for an outcome we cannot read;
    // keeping the earlier one is the happiest-historical-moment behaviour this
    // function's contract forbids.
    if (typeMatch) latestType = canonicalOutcome(typeMatch[1]);
    // Feedback is a blockquote under "Verbatim Feedback"; "None recorded" is
    // the explicit empty marker outcome.mjs writes, not user content.
    const fbMatch = entry.match(/- \*\*Verbatim Feedback\*\*:[ \t]*\n((?:> .*\n?)+)/);
    if (fbMatch) {
      const fb = fbMatch[1].split('\n').map((l) => l.replace(/^> ?/, '').trim()).filter(Boolean).join(' ');
      if (fb && fb !== 'None recorded') feedback.push(fb);
    }
  }
  return { latestType, feedback };
}

/**
 * The core aggregation, pure so the self-test can exercise every branch
 * without touching a filesystem.
 *
 * @param {CalibrationRow[]} rows
 * @param {Map<number, Journal>} journals
 * @param {{minBandN?: number, reached?: Map<number, Reach>, closedNoResponse?: Map<number, string>}} [opts]
 * @returns {Calibration}
 */
export function computeCalibration(rows, journals, opts = {}) {
  const minBandN = opts.minBandN ?? 5;
  const reached = opts.reached ?? new Map();
  const closedNoResponse = opts.closedNoResponse ?? new Map();

  /** @type {Array<{num: number, score: number} & OutcomeVerdict>} */
  const resolved = [];
  /** @type {number[]} */
  const inFlight = [];
  /** @type {number[]} */
  const unscored = [];
  /** @type {FeedbackLine[]} */
  const allFeedback = [];

  for (const row of rows) {
    const journal = journals.get(row.num);
    if (journal?.feedback?.length) {
      for (const fb of journal.feedback) allFeedback.push({ num: row.num, company: row.company, feedback: fb });
    }
    const outcome = resolveOutcome(row, journal, reached.get(row.num), closedNoResponse);
    if (outcome.kind === 'inFlight') { inFlight.push(row.num); continue; }
    if (outcome.kind === 'outside') continue;
    if (row.score === null || !Number.isFinite(row.score) || row.score <= 0) { unscored.push(row.num); continue; }
    resolved.push({ num: row.num, score: row.score, ...outcome.verdict });
  }

  const bands = BANDS.map((b) => ({
    band: b.key,
    ...bandStats(resolved.filter((r) => r.score >= b.min && r.score < b.max), minBandN),
  }));

  // Verdict: compare the highest and lowest bands that clear the floor.
  // One qualifying band (or none) is not a comparison — say so instead.
  const rated = bands.filter((b) => b.interviewRate !== null);
  /** @type {CalibrationVerdict} */
  let verdict;
  if (rated.length < 2) {
    verdict = {
      kind: 'insufficient',
      text: `Not enough resolved outcomes to compare score bands yet (${resolved.length} resolved, floor ${minBandN} per band). Keep recording with /outcome and rerun.`,
    };
  } else {
    const low = rated[0];
    const high = rated[rated.length - 1];
    // Both rates are non-null here (the filter above); the `?? 0` only tells
    // the type checker so, it never changes the arithmetic.
    const gap = (high.interviewRate ?? 0) - (low.interviewRate ?? 0);
    if (gap >= 10) {
      verdict = { kind: 'separating', text: `The scoring is separating for you: your ${high.band} applications reached interviews at ${high.interviewRate}% vs ${low.interviewRate}% for ${low.band}. Trusting the score is paying off.` };
    } else if (gap <= -10) {
      verdict = { kind: 'inverted', text: `Inverted signal: your ${low.band} applications are converting BETTER (${low.interviewRate}%) than your ${high.band} ones (${high.interviewRate}%). Worth reading what the high-scored rejections had in common before trusting the next 4.5.` };
    } else {
      verdict = { kind: 'flat', text: `No meaningful separation yet: ${high.band} converts at ${high.interviewRate}% vs ${low.interviewRate}% for ${low.band}. With more resolved outcomes this usually sharpens one way or the other.` };
    }
  }

  return {
    resolved: resolved.length,
    inFlight: inFlight.length,
    unscored: unscored.length,
    bands,
    verdict,
    feedback: allFeedback.slice(-10),
  };
}

// --- Filesystem assembly --------------------------------------------------

/**
 * The tracker's rows, one per application, with the fields calibration reads.
 *
 * @param {string} appsFile - Path to data/applications.md.
 * @returns {TrackerRow[]}
 */
export function loadTrackerRows(appsFile) {
  const lines = readFileSync(appsFile, 'utf-8').split(/\r?\n/);
  // resolveColumns() takes the LINE ARRAY and locates the header itself.
  // Passing it a single header string made detectColumns() iterate that
  // string character by character, find no header, and fall back to
  // LEGACY_COLMAP — the 9-column order with no Via column. On a tracker that
  // HAS Via (#1596), where the column sits between Company and Role, every
  // field from `role` onward then reads one column to the left: `status`
  // reads the score cell ("4.5/5"), no status matches, and every row silently
  // drops out of the population. The report renders 0 resolved / 0 in-flight
  // and a false "insufficient data" verdict on a tracker full of outcomes.
  const colmap = resolveColumns(lines);
  /** @type {TrackerRow[]} */
  const rows = [];
  for (const line of lines) {
    if (!line.trim().startsWith('|') || isHeaderRow(line) || isSeparatorRow(line)) continue;
    // parseTrackerRow declares `object|null`; its documented shape is the one
    // named here.
    const row = /** @type {{num: number, company?: string, score?: string, status?: string, report?: string, notes?: string} | null} */ (parseTrackerRow(line, colmap));
    if (!row || !Number.isFinite(row.num)) continue;
    // The shared reader: `4,4/5`, `４.４/5` and `**4.4/5**` are all 4.4 (#9272).
    // Its 0 means the cell holds no number; that becomes null, not 0 — a zero
    // would silently land the row in the lowest band.
    const score = parseScore(row.score);
    rows.push({
      num: row.num,
      company: row.company || '',
      score: score > 0 ? score : null,
      status: row.status || '',
      report: row.report || '',
      notes: row.notes || '',
    });
  }
  return rows;
}

/**
 * @param {string} workspaceRoot
 * @returns {Map<number, Journal>}
 */
function loadJournals(workspaceRoot) {
  /** @type {Map<number, Journal>} */
  const journals = new Map();
  const dir = join(workspaceRoot, 'data', 'outcomes');
  if (!existsSync(dir)) return journals;

  // Collect the tracker numbers present, then resolve each ONE directory.
  // Directory shape is {num}_{company_slug}_{role_slug} (outcome.mjs), and a
  // row can have more than one: before the slug was pinned, editing the
  // tracker's Role cell between two recordings started a second directory and
  // split the append-only journal in half. Iterating entries and calling
  // journals.set() per directory meant whichever sorted last won — so which
  // half of the history calibration saw came down to alphabetical order.
  // outcomeDirsFor() puts the most recently written journal first.
  /** @type {Set<number>} */
  const nums = new Set();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const numMatch = entry.name.match(/^(\d+)_/);
    if (numMatch) nums.add(parseInt(numMatch[1], 10));
  }
  for (const num of nums) {
    const dirs = outcomeDirsFor(dir, num);
    const logPath = dirs.length ? join(dir, dirs[0], 'outcome.md') : null;
    if (!logPath || !existsSync(logPath)) continue;
    /** @type {Journal} */
    const journal = parseOutcomeJournal(readFileSync(logPath, 'utf-8'));
    // A split is reported rather than silently resolved: repairing it means
    // moving a user's recorded artifacts, which a read-only report must not do.
    if (dirs.length > 1) journal.splitAcross = dirs;
    journals.set(num, journal);
  }
  return journals;
}

/**
 * Per-row stage-reached evidence from the transition ledger, the status-log.tsv
 * beside the tracker that set-status writes through statusLogPath()
 * ({num}\t{date}\t{from}\t{to}\t{source}\t{note}). A row reached interview if any
 * surviving transition entered OR left Interview/Offer/Hired; reached offer if
 * it entered OR left Offer/Hired. Offer implies interview. With no ledger,
 * calibration falls back to journals and current tracker status.
 * @param {string} workspaceRoot
 * @returns {Map<number, Reach>}
 */
export function loadLedgerReached(appsFile, states = loadCanonicalStates(STATES_FILE)) {
  /** @type {Map<number, Reach>} */
  const reached = new Map();
  // Beside the tracker, where every writer puts it and loadClosedNoResponse()
  // below reads it. <workspace>/data/ is that place only for the default
  // tracker, so a CAREER_OPS_TRACKER elsewhere or a root-level applications.md
  // lost every interview the ledger recorded.
  const logPath = statusLogPath(appsFile);
  if (!existsSync(logPath)) return reached;
  // Replay undo retractions before using a transition as outcome evidence.
  const timelines = replayObservations(parseStatusLog(readFileSync(logPath, 'utf-8'), states).observations);
  const OFFER_PLUS = new Set(['Offer', 'Hired']);
  for (const [num, timeline] of timelines) {
    const reachedOffer = timeline.some(({ from, to }) => OFFER_PLUS.has(from) || OFFER_PLUS.has(to));
    const reachedInterview = reachedOffer || timeline.some(({ from, to }) => from === 'Interview' || to === 'Interview');
    reached.set(num, { reachedInterview, reachedOffer });
  }
  return reached;
}

// --- Jev pre-screen (--jev) ------------------------------------------------
//
// Every report carries a Machine Summary; since the Jev pre-screen landed, that
// block has a `jev:` object (`fit`, `score`, `verdict`, `blocking`, `reasons`)
// or `jev: null` when the pre-screen did not run (docs/JEV.md). Reading it per
// tracker row lets the same resolved outcomes be banded by Jev's own 1-5 score
// and by its verdict, next to the LLM score bands — so "does Jev's calibrated
// probability predict MY outcomes?" is answered with the same honesty rules.

/** The same fence web/src/lib/machine-summary.mjs reads. */
export const MACHINE_SUMMARY_FENCE = /##\s*Machine Summary\s*\n+```(?:yaml|yml)?\s*\n([\s\S]*?)\n```/i;

export const JEV_VERDICTS = ['apply', 'maybe', 'skip'];

/**
 * The `jev:` block of a report's Machine Summary, or null when the report has
 * no summary, the YAML does not parse, or the block is absent / `null` (the
 * pre-screen did not run).
 *
 * @param {string} reportText
 * @returns {{ fit: number|null, score: number|null, verdict: string, blocking: string[] } | null}
 */
export function readReportJev(reportText) {
  const fence = String(reportText ?? '').match(MACHINE_SUMMARY_FENCE)?.[1];
  if (!fence) return null;
  let raw;
  try {
    raw = loadYaml(fence);
  } catch {
    return null;
  }
  const jev = raw && typeof raw === 'object' ? /** @type {Record<string, unknown>} */ (raw).jev : null;
  if (!jev || typeof jev !== 'object') return null;
  const block = /** @type {Record<string, unknown>} */ (jev);
  /** @param {unknown} v @returns {number|null} */
  const num = (v) => {
    const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
    return Number.isFinite(n) ? n : null;
  };
  return {
    fit: num(block.fit),
    score: num(block.score),
    verdict: String(block.verdict ?? '').trim().toLowerCase(),
    blocking: Array.isArray(block.blocking) ? block.blocking.map((b) => String(b)) : [],
  };
}

/**
 * The report file a tracker row links to: the link target relative to the
 * tracker's folder or the workspace root, else the report number looked up in
 * `reports/` (padded or unpadded prefix). Null when nothing resolves.
 *
 * @param {TrackerRow} row
 * @param {string} trackerDir
 * @param {string} workspaceRoot
 * @returns {string|null}
 */
function resolveReportPath(row, trackerDir, workspaceRoot) {
  const link = firstLinkTarget(row.report);
  if (link && !/^[a-z][a-z0-9+.-]*:\/\//i.test(link)) {
    for (const candidate of [join(trackerDir, link), join(workspaceRoot, link)]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  const reportsDir = join(workspaceRoot, 'reports');
  if (!existsSync(reportsDir)) return null;
  /** @type {string[]} */
  let names;
  try {
    names = readdirSync(reportsDir);
  } catch {
    return null;
  }
  for (const { target, label } of extractTrackerReportLinks(row.report, row.notes)) {
    for (const n of [label, target]) {
      if (n == null) continue;
      const name = names.find((f) => new RegExp(`^0*${n}-.*\\.md$`, 'i').test(f));
      if (name) return join(reportsDir, name);
    }
  }
  return null;
}

/**
 * Jev info per tracker row that links to a readable report: the block, or
 * null when that report says the pre-screen did not run. Rows whose report
 * cannot be found are absent from the map.
 *
 * @param {string} appsFile
 * @param {string} workspaceRoot
 * @returns {Map<number, ReturnType<typeof readReportJev>>}
 */
export function loadTrackerJev(appsFile, workspaceRoot) {
  /** @type {Map<number, JevInfo|null>} */
  const out = new Map();
  const trackerDir = dirname(appsFile);
  for (const row of loadTrackerRows(appsFile)) {
    if (out.has(row.num)) continue;
    const path = resolveReportPath(row, trackerDir, workspaceRoot);
    if (!path) continue;
    /** @type {string} */
    let text;
    try {
      text = readFileSync(path, 'utf-8');
    } catch {
      continue;
    }
    out.set(row.num, readReportJev(text));
  }
  return out;
}

/**
 * Band the resolved outcomes by Jev's 1-5 score and by its verdict. Same
 * population as computeCalibration() (journal, ledger, then tracker status;
 * in-flight rows excluded), same bands, same sample floor.
 *
 * @param {Array<{num:number, status:string}>} rows
 * @param {Map<number, {latestType:string|null}>} journals
 * @param {Map<number, {score:number|null, verdict:string}|null>} jevByNum
 * @param {{minBandN?: number, reached?: Map<number, Reach>}} [opts]
 * @returns {JevCalibration}
 */
export function computeJevCalibration(rows, journals, jevByNum, opts = {}) {
  const minBandN = opts.minBandN ?? 5;
  const reached = opts.reached ?? new Map();
  /** @type {Array<{num: number, jevScore: number|null, verdict: string} & OutcomeVerdict>} */
  const population = [];
  let resolved = 0;
  let notRun = 0;
  let noReport = 0;
  for (const row of rows) {
    const outcome = resolveOutcome(row, journals.get(row.num), reached.get(row.num));
    if (outcome.kind !== 'resolved') continue;
    resolved += 1;
    if (!jevByNum.has(row.num)) { noReport += 1; continue; }
    const jev = jevByNum.get(row.num);
    if (!jev) { notRun += 1; continue; }
    population.push({ num: row.num, jevScore: jev.score, verdict: jev.verdict, ...outcome.verdict });
  }
  // A loop rather than a filter so the checker sees `jevScore` as a number
  // in the band comparison below; the membership rule is the same.
  /** @type {Array<{jevScore: number} & OutcomeVerdict>} */
  const withScore = [];
  for (const r of population) {
    if (typeof r.jevScore === 'number' && Number.isFinite(r.jevScore)) withScore.push({ ...r, jevScore: r.jevScore });
  }
  const bands = BANDS.map((b) => ({
    band: b.key,
    ...bandStats(withScore.filter((r) => r.jevScore >= b.min && r.jevScore < b.max), minBandN),
  }));
  const verdicts = JEV_VERDICTS.map((verdict) => ({
    verdict,
    ...bandStats(population.filter((r) => r.verdict === verdict), minBandN),
  }));
  return { resolved, scored: population.length, notRun, noReport, bands, verdicts };
}

/** @param {JevCalibration} jev @returns {string[]} */
function renderJev(jev) {
  /** @param {number|null} v */
  const rate = (v) => (v === null ? '(n too small)' : `${v}%`);
  /** @type {string[]} */
  const out = [];
  out.push(`Jev pre-screen: ${jev.scored} scored · not run: ${jev.notRun} · no report: ${jev.noReport} (of ${jev.resolved} resolved)`);
  out.push('');
  out.push('Jev score bands');
  out.push('| Jev score band | n | Interviews | Offers | Interview rate | Offer rate |');
  out.push('|---|---|---|---|---|---|');
  for (const b of jev.bands) {
    out.push(`| ${b.band} | ${b.n} | ${b.interviews} | ${b.offers} | ${rate(b.interviewRate)} | ${b.offerRate === null ? '' : `${b.offerRate}%`} |`);
  }
  out.push('');
  out.push('Jev verdicts');
  out.push('| Jev verdict | n | Interviews | Offers | Interview rate | Offer rate |');
  out.push('|---|---|---|---|---|---|');
  for (const v of jev.verdicts) {
    out.push(`| ${v.verdict} | ${v.n} | ${v.interviews} | ${v.offers} | ${rate(v.interviewRate)} | ${v.offerRate === null ? '' : `${v.offerRate}%`} |`);
  }
  return out;
}

/** @param {Calibration} result @returns {string} */
/**
 * Maps each tracker number to the status set by close-stale, when close-stale
 * made the latest transition for that number. Duplicate tracker numbers are
 * skipped (#1704), missing file will return an empty Map.
 *
 * @param {string} appsFile
 * @param {Array<{num:number}>} rows
 * @param {object[]} states - loadCanonicalStates() output
 * @returns {Map<number, string>}
 */
export function loadClosedNoResponse(appsFile, rows, states) {
  const closed = new Map();
  const logPath = statusLogPath(appsFile);
  if (!existsSync(logPath)) return closed;
  const timelines = replayObservations(parseStatusLog(readFileSync(logPath, 'utf-8'), states).observations);
  const rowCount = new Map();
  for (const row of rows) rowCount.set(row.num, (rowCount.get(row.num) ?? 0) + 1);
  for (const [num, timeline] of timelines) {
    const last = timeline[timeline.length - 1];
    if (last?.source === CLOSE_STALE_SOURCE && rowCount.get(num) === 1) closed.set(num, last.to.toLowerCase());
  }
  return closed;
}

function renderHuman(result) {
  /** @type {string[]} */
  const out = [];
  out.push('📐 Calibration — your scores vs your real outcomes');
  out.push('');
  out.push(`Resolved outcomes: ${result.resolved} · in flight (not counted): ${result.inFlight} · unscored: ${result.unscored}`);
  out.push('');
  out.push('| Score band | n | Interviews | Offers | Interview rate | Offer rate |');
  out.push('|---|---|---|---|---|---|');
  for (const b of result.bands) {
    const ir = b.interviewRate === null ? '(n too small)' : `${b.interviewRate}%`;
    const or_ = b.offerRate === null ? '' : `${b.offerRate}%`;
    out.push(`| ${b.band} | ${b.n} | ${b.interviews} | ${b.offers} | ${ir} | ${or_} |`);
  }
  out.push('');
  out.push(`Verdict: ${result.verdict.text}`);
  if (result.jev) {
    out.push('');
    out.push(...renderJev(result.jev));
  }
  if (result.feedback.length) {
    out.push('');
    out.push('Signals from recorded feedback (latest 10):');
    for (const f of result.feedback) out.push(`- #${f.num} ${f.company}: "${f.feedback}"`);
  }
  out.push('');
  out.push('This report is advisory. It never changes scoring rules — that conversation belongs to you.');
  return out.join('\n');
}

// --- Self-test ------------------------------------------------------------

function selfTest() {
  /** @type {string[]} */
  const failures = [];
  /** @param {string} name @param {boolean} cond */
  const t = (name, cond) => { if (!cond) failures.push(name); };

  // Journal parsing: last entry wins, feedback collected, "None recorded" skipped.
  const journal = parseOutcomeJournal([
    '# Application Outcome Log — Acme — Dev (#7)', '',
    '## Entry: 2026-08-01',
    '- **Outcome Type**: interview_progress',
    '- **Canonical State**: Interview',
    '- **Stage Reached**: phone screen',
    '- **Verbatim Feedback**:',
    '> None recorded',
    '- **Notes**: n',
    '',
    '## Entry: 2026-08-20',
    '- **Outcome Type**: rejected',
    '- **Canonical State**: Rejected',
    '- **Stage Reached**: onsite',
    '- **Verbatim Feedback**:',
    '> Strong system design, gaps in Go depth',
    '- **Notes**: n',
  ].join('\n'));
  t('journal: last entry wins', journal.latestType === 'rejected');
  t('journal: feedback collected', journal.feedback.length === 1 && journal.feedback[0].includes('Go depth'));

  /** @param {number} num @param {number} score @param {string} status @returns {CalibrationRow} */
  const mk = (num, score, status) => ({ num, company: `C${num}`, score, status });
  /** @param {string} type @returns {Journal} */
  const J = (type) => ({ latestType: type, feedback: [] });

  // Separating: high band converts, low band does not. Floor 2 to keep fixtures small.
  const sep = computeCalibration(
    [mk(1, 4.6, 'Applied'), mk(2, 4.7, 'Applied'), mk(3, 3.2, 'Applied'), mk(4, 3.1, 'Applied'), mk(5, 4.0, 'Responded')],
    new Map([[1, J('hired')], [2, J('interview_only')], [3, J('no_response')], [4, J('rejected')]]),
    { minBandN: 2 },
  );
  t('separating verdict', sep.verdict.kind === 'separating');
  t('in-flight excluded from resolved', sep.resolved === 4 && sep.inFlight === 1);
  t('offer counted only on offer tier', sep.bands.find((b) => b.band === '>=4.5')?.offers === 1);

  // Inverted: low band converts better.
  const inv = computeCalibration(
    [mk(1, 4.6, 'x'), mk(2, 4.7, 'x'), mk(3, 3.2, 'x'), mk(4, 3.1, 'x')].map((r) => ({ ...r, status: 'Applied' })),
    new Map([[1, J('no_response')], [2, J('rejected')], [3, J('hired')], [4, J('interview_only')]]),
    { minBandN: 2 },
  );
  t('inverted verdict', inv.verdict.kind === 'inverted');

  // Floor honesty: 1 resolved outcome → no rates, insufficient verdict.
  const thin = computeCalibration([mk(1, 4.6, 'Applied')], new Map([[1, J('hired')]]), { minBandN: 5 });
  t('thin data withholds rates', thin.bands.every((b) => b.interviewRate === null));
  t('thin data verdict is insufficient', thin.verdict.kind === 'insufficient');

  // Tracker fallback resolves terminal statuses, in-flight stays out, and a
  // journal outranks a contradicting tracker status.
  const fb = computeCalibration(
    [mk(1, 4.2, 'Interview'), mk(2, 4.1, 'Applied'), mk(3, 4.3, 'Applied')],
    new Map([[3, J('rejected')]]),
    { minBandN: 2 },
  );
  t('tracker terminal resolves', fb.resolved === 2);
  t('journal outranks tracker', fb.bands.find((b) => b.band === '4.0-4.4')?.interviews === 1);

  // Never-applied rows (Evaluated / Discarded) are outside the population.
  const pop = computeCalibration([mk(1, 4.2, 'Evaluated'), mk(2, 2.1, 'Discarded')], new Map(), { minBandN: 2 });
  t('never-applied excluded', pop.resolved === 0 && pop.inFlight === 0);

  // Ledger evidence resolves stage-reached even when the current status is
  // terminal: a declined offer (now Discarded) counts as reachedOffer, an
  // interview that ended in Rejected counts as reachedInterview, and a Discarded
  // row with no ledger history stays outside the population.
  const led = computeCalibration(
    [mk(1, 4.6, 'Discarded'), mk(2, 4.5, 'Rejected'), mk(3, 4.2, 'Discarded')],
    new Map(),
    { minBandN: 2, reached: new Map([[1, { reachedInterview: true, reachedOffer: true }], [2, { reachedInterview: true, reachedOffer: false }]]) },
  );
  const ledHigh = led.bands.find((b) => b.band === '>=4.5');
  t('ledger resolves declined offer as reachedOffer', ledHigh?.offers === 1 && ledHigh?.interviews === 2 && led.resolved === 2);
  t('ledger leaves history-less Discarded excluded', led.bands.find((b) => b.band === '4.0-4.4')?.n === 0);
  // A journal still outranks the ledger (explicit /outcome record wins).
  const ledVsJournal = computeCalibration(
    [mk(1, 4.6, 'Discarded')], new Map([[1, J('rejected')]]),
    { minBandN: 1, reached: new Map([[1, { reachedInterview: true, reachedOffer: true }]]) },
  );
  t('journal outranks ledger', ledVsJournal.bands.find((b) => b.band === '>=4.5')?.offers === 0);

  // Jev (--jev): the block is read from the Machine Summary fence, `jev: null`
  // reads as not run, and the bands use the same population and floor.
  const jevReport = ['## Machine Summary', '', '```yaml', 'score: 4.5', 'jev:', '  fit: 79', '  score: 4.2', '  verdict: "apply"', '  blocking: []', '```'].join('\n');
  const jevRead = readReportJev(jevReport);
  t('jev: block read', jevRead !== null && jevRead.score === 4.2 && jevRead.verdict === 'apply' && jevRead.fit === 79);
  t('jev: null reads as not run', readReportJev('## Machine Summary\n\n```yaml\nscore: 4\njev: null\n```') === null);
  t('no summary reads as not run', readReportJev('# plain report') === null);
  const jevCal = computeJevCalibration(
    [mk(1, 4.5, 'Interview'), mk(2, 3.8, 'Rejected'), mk(3, 4.0, 'Rejected'), mk(4, 4.4, 'Applied')],
    new Map(),
    new Map([[1, { score: 4.2, verdict: 'apply' }], [2, null]]),
    { minBandN: 1 },
  );
  t('jev: in-flight excluded, no report counted', jevCal.resolved === 3 && jevCal.noReport === 1 && jevCal.notRun === 1 && jevCal.scored === 1);
  t('jev: banded by its own score', jevCal.bands.find((b) => b.band === '4.0-4.4')?.interviews === 1);
  t('jev: verdict table', jevCal.verdicts.find((v) => v.verdict === 'apply')?.n === 1 && jevCal.verdicts.find((v) => v.verdict === 'skip')?.n === 0);
  t('jev: floor withholds rates', computeJevCalibration([mk(1, 4.5, 'Interview')], new Map(), new Map([[1, { score: 4.2, verdict: 'apply' }]]), { minBandN: 5 }).bands.every((b) => b.interviewRate === null));
  // A row in closedNoResponse resolves as no_response while its status is
  // unchanged. Ledger interview evidence outranks closedNoResponse.
  const closed = computeCalibration(
    [mk(1, 4.2, 'Discarded'), mk(2, 4.2, 'SKIP'), mk(3, 4.2, 'Applied'), mk(4, 4.6, 'Discarded'), mk(5, 4.2, 'Responded'), mk(6, 4.2, 'Responded')],
    new Map(),
    {
      minBandN: 1,
      reached: new Map([[4, { reachedInterview: true, reachedOffer: false }]]),
      closedNoResponse: new Map([[1, 'discarded'], [2, 'skip'], [3, 'discarded'], [4, 'discarded'], [5, 'responded']]),
    },
  );
  t('closedNoResponse row resolves as no_response', closed.resolved === 4 && closed.inFlight === 2);
  t('closedNoResponse row is a negative outcome', closed.bands.find((b) => b.band === '4.0-4.4')?.interviews === 0);
  t('ledger interview evidence outranks closedNoResponse', closed.bands.find((b) => b.band === '>=4.5')?.interviews === 1);

  if (failures.length) {
    console.error(`❌ calibrate self-test: ${failures.length} failure(s):\n  - ${failures.join('\n  - ')}`);
    process.exit(1);
  }
  console.log('✅ calibrate.mjs self-test: all checks passed');
  process.exit(0);
}

// --- CLI ------------------------------------------------------------------

// Entry guard (repo convention, cf. outcome.mjs / linkedin-join.mjs): without
// it, importing this module to unit-test its exports would run the whole CLI
// against the real tracker inside the test process.
import { isMainModule } from './lib/is-main-module.mjs';
import { flagValue, hasFlag, validateFlags } from './lib/cli-flags.mjs';

// Derived from the flags this file actually accepts, so `--help` cannot
// describe an option that does not exist.
const KNOWN_FLAGS = ['--json', '--min-band-n', '--jev', '--self-test', '--help', '-h'];
const USAGE = `Usage:
  node calibrate.mjs [--json] [--min-band-n <n>] [--jev] [--self-test]

  --json           full JSON to stdout
  --min-band-n <n> per-band sample floor (default 5)
  --jev            also band the Jev pre-screen score and verdict from each
                   report's Machine Summary (adds "jev" to --json output)
  --self-test      run the built-in checks
  --help, -h   print this and exit`;

if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2);
  // An empty or blank operand is a MISSING value whichever way it was spelled:
  // check before validateFlags so `--min-band-n "" --help` exits 1 just like `--min-band-n= --help`.
  const minBandRaw = hasFlag(argv, '--min-band-n') ? (flagValue(argv, '--min-band-n') ?? '') : undefined;
  const minBandText = minBandRaw === undefined ? '' : minBandRaw.trim();
  if (minBandRaw !== undefined && minBandText === '') {
    console.error('Error: --min-band-n requires a value');
    process.exit(1);
  }
  // BEFORE any work: validateFlags handles missing operand (`--min-band-n`)
  // and `--help`/`-h`.
  validateFlags(argv, KNOWN_FLAGS, USAGE, { valueFlags: ['--min-band-n'], requireOperand: true });
  if (argv.includes('--self-test')) selfTest();

  // indexOf() cannot see `--min-band-n=3`, which ran on the default floor of 5,
  // and parseInt read `2.5` as 2 and `3abc` as 3, each at exit 0. The value has
  // to be a whole number of at least 1, in either flag spelling.
  const minBandN = minBandRaw === undefined ? 5 : (/^[1-9]\d*$/.test(minBandText) ? Number(minBandText) : NaN);
  if (!Number.isSafeInteger(minBandN) || minBandN < 1) {
    console.error('--min-band-n must be a positive integer');
    process.exit(2);
  }
  const appsFile = resolveTrackerPath(DATA_ROOT);
  if (!existsSync(appsFile)) {
    console.error(`No tracker found at ${appsFile} — nothing to calibrate yet.`);
    process.exit(1);
  }
  const workspaceRoot = resolveWorkspaceRoot(appsFile);
  const rows = loadTrackerRows(appsFile);
  const journals = loadJournals(workspaceRoot);
  const states = loadCanonicalStates(STATES_FILE);
  const reached = loadLedgerReached(appsFile, states);
  const closedNoResponse = loadClosedNoResponse(appsFile, rows, states);
  const result = computeCalibration(rows, journals, { minBandN, reached, closedNoResponse });
  if (argv.includes('--jev')) {
    // Read-only, like everything above: the Jev tables are added to the
    // result only when asked for, so the default output is unchanged.
    result.jev = computeJevCalibration(rows, journals, loadTrackerJev(appsFile, workspaceRoot), { minBandN, reached });
  }
  if (argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
  else console.log(renderHuman(result));
}
