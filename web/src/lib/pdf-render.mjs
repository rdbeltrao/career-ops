/**
 * pdf-render.mjs — render a tailored CV to PDF and mark the tracker (#2172).
 *
 * Plain .mjs (same pattern as pdf-paths.mjs / clean-chips.mjs) so this can be
 * unit-tested with `node --test`, no TypeScript build step. `spawnFn`,
 * `execPath`, and `root` are injected rather than importing node:child_process
 * or career-ops.ts directly, keeping this module free of TypeScript
 * dependencies and letting tests substitute a fake child process.
 *
 * Runs generate-pdf.mjs and mark-pdf-ready.mjs as plain Node child processes
 * — no agent CLI or its sandbox involved — so a browser launch never depends
 * on an interactive sandbox-escalation approval nobody is present to grant in
 * a headless/web-triggered run. The tracker is marked ✅ only after a
 * confirmed source-backed final-PDF review, never optimistically.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveCodeRoot } from "./core/code-root.mjs";
import { dataFolderMissingMessage } from "./core/data-root.mjs";
import { getProfilePath } from "./core/profile-path.mjs";

function pdfWorkspaceEnv(root) {
  // EVIDENCE: settings resolve relative profile overrides against the data root;
  // child processes run in the code root and must receive that same absolute path.
  return { ...process.env, CAREER_OPS_ROOT: root, CAREER_OPS_PROFILE: getProfilePath(root) };
}

/**
 * @typedef {Object} PdfRunSignals
 * @property {object|undefined} envelope - The parsed CV artifact for this run.
 * @property {string|null} noOutputMessage - The route's verdict on "did the CLI
 *   produce any output at all", or null when it did. That question is about the
 *   transport, not this module, so the route owns the wording and passes it in
 *   rather than both places carrying the same two strings.
 * @property {boolean} sawError - An authoritative structured-stream error (the
 *   CLI's own JSONL `error` event) — never a stderr keyword match, which must
 *   not override a clean exit (#1974).
 * @property {boolean} cleanExit - Exit code 0 (not killed, not non-zero).
 * @property {boolean} hasPaths - The backend resolved its scratch/final paths.
 */

/**
 * Did this pdf run produce a CV worth rendering?
 *
 * Pure, and here rather than in the route, because it is the decision point for
 * the backend pdf pipeline this module implements: nothing is written, rendered or
 * marked unless this says yes, and the route is a transport layer the repo leaves
 * untested by design.
 *
 * The envelope's own error is preferred over the generic message: "never closed"
 * and "emitted no envelope" are different bugs and the user can act on the
 * difference.
 *
 * @param {PdfRunSignals} signals
 * @returns {{ok: true} | {ok: false, message: string}}
 */
export function pdfRunOutcome({ envelope, noOutputMessage, sawError, cleanExit, hasPaths }) {
  // A CLI that produced nothing at all is a different failure from one that ran
  // and fell short — usually "not installed" or "not authenticated".
  if (noOutputMessage) return { ok: false, message: noOutputMessage };
  if (envelope?.ok !== true || !cleanExit || sawError || !hasPaths) {
    const why = envelope && envelope.ok === false ? ` (${envelope.error})` : "";
    return {
      ok: false,
      message: `This run didn't produce a tailored CV to render, so no PDF was generated — re-run it to verify.${why}`,
    };
  }
  return { ok: true };
}

/**
 * Persist the CV the agent emitted through its <<cv-html>> envelope (#2185).
 *
 * The agent emits the tailored HTML inline and the backend saves it here. The
 * chosen page format is NOT written to disk: it is already in memory and goes
 * straight to renderAndMarkPdf. A sidecar written and re-read inside one request
 * bought only a fallback branch for a state that could not occur, plus an
 * undeclared ordering dependency between these two functions.
 *
 * The scratch directory is created by resolvePdfPaths earlier in the same
 * request, so this deliberately does not mkdir — a missing directory here means
 * something is wrong upstream and should surface, not be papered over.
 *
 * @param {{pdfPaths: {html: string}, html: string}} args
 * @returns {{ok: true} | {ok: false, error: string}} Never throws: the caller
 *   routes the failure through the same honesty gate as every other pdf failure.
 */
export function writeCvHtml({ pdfPaths, html }) {
  try {
    fs.writeFileSync(pdfPaths.html, html, "utf8");
    return { ok: true };
  } catch (err) {
    // err.path when the platform gives it: a non-fs throw (an oversized-content
    // RangeError, a bad argument type) carries none, and "could not save to
    // undefined" tells the user nothing.
    return { ok: false, error: `Could not save the tailored CV to ${err.path ?? pdfPaths.html}: ${err.message}` };
  }
}

/** Build through the CLI's validated JSON renderer, preserving template parity. */
export async function buildCvPayload({ spawnFn, execPath, root, codeRoot, pdfPaths, payload, template }) {
  const payloadFile = pdfPaths.html.replace(/\.html$/, ".json");
  try {
    const ats = await import(/* webpackIgnore: true */ pathToFileURL(path.join(codeRoot, "ats-payload.mjs")).href);
    if (pdfPaths.reportFile) {
      const review = await import(/* webpackIgnore: true */ pathToFileURL(path.join(codeRoot, "lib/cv-publication.mjs")).href);
      review.validateCvPublication(payload, { dataRoot: root, report: fs.readFileSync(path.resolve(root, pdfPaths.reportFile), "utf8") });
    }
    fs.writeFileSync(`${pdfPaths.html}.payload.json`, JSON.stringify(payload), "utf8");
    fs.writeFileSync(payloadFile, JSON.stringify(ats.payloadForTemplate(payload, template)), "utf8");
    return await new Promise((resolve) => {
      const child = spawnFn(execPath, [path.join(codeRoot, "build-cv-html.mjs"), payloadFile, pdfPaths.html, path.join(codeRoot, template)], {
        cwd: codeRoot, env: pdfWorkspaceEnv(root), windowsHide: true,
      });
      let stderr = "";
      child.stdout?.resume?.();
      child.stderr.on("data", chunk => { stderr += chunk.toString(); });
      child.on("error", error => resolve({ ok: false, error: `CV build failed to start: ${error.message}` }));
      child.on("close", code => resolve(code === 0 ? { ok: true } : { ok: false, error: stderr.trim() || "CV JSON build failed." }));
    });
  } catch (error) {
    return { ok: false, error: `CV JSON build failed: ${error.message}` };
  } finally {
    fs.rmSync(payloadFile, { force: true });
  }
}

/**
 * Spawn generate-pdf.mjs as a plain child process and resolve once it exits.
 * @param {{spawnFn: Function, execPath: string, root?: string, dataRoot?: string, codeRoot?: string, coreRoot?: string, html: string, finalPdf: string, format: "letter"|"a4", reportNum: string}} args
 * @returns {Promise<{ok: boolean, delivered: boolean, stderr: string}>}
 */
export function spawnGeneratePdf({ spawnFn, execPath, root: rootArg, dataRoot, html, finalPdf, format, reportNum, codeRoot: codeRootArg, coreRoot }) {
  const root = rootArg ?? dataRoot;
  const codeRoot = codeRootArg ?? coreRoot ?? resolveCodeRoot(process.cwd());
  // Delivery is the file landing: a render over a warn-only page budget exits 0
  // but writes a sibling .overflow.pdf draft instead of finalPdf.
  const stamp = () => { try { const st = fs.statSync(finalPdf); return `${st.size}:${st.mtimeMs}`; } catch { return null; } };
  const before = stamp();
  return spawnPdfScript({ spawnFn, execPath, root, codeRoot, args: [path.join(codeRoot, "generate-pdf.mjs"), html, finalPdf, `--format=${format}`, `--report=${reportNum}`, "--allow-reorder"] })
    .then((result) => {
      const after = stamp();
      return { ...result, delivered: result.ok && after !== null && after !== before };
    });
}

export function spawnPublishCv({ spawnFn, execPath, root: rootArg, dataRoot, html, finalPdf, format, reportNum, codeRoot: codeRootArg, coreRoot }) {
  const root = rootArg ?? dataRoot;
  const codeRoot = codeRootArg ?? coreRoot ?? resolveCodeRoot(process.cwd());
  return spawnPdfScript({ spawnFn, execPath, root, codeRoot, args: [path.join(codeRoot, "publish-cv.mjs"), `--html=${html}`, `--payload=${html}.payload.json`, `--pdf=${finalPdf}`, `--format=${format}`, `--report=${reportNum}`] });
}

function spawnPdfScript({ spawnFn, execPath, root, codeRoot, args }) {
  return new Promise((resolve) => {
    const child = spawnFn(
      execPath,
      // --allow-reorder: a real cv.md's section order can legitimately diverge
      // from the template's fixed markup order, so this guard would otherwise
      // hard-fail every web-triggered render — same bypass a human already
      // applies manually via the CLI when this diverges.
      args,
      { cwd: codeRoot, env: pdfWorkspaceEnv(root), windowsHide: true },
    );
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("close", (code) => resolve({ ok: code === 0, stderr: stderr.trim() }));
    child.on("error", (e) => resolve({ ok: false, stderr: `PDF rendering failed to start: ${e.message}` }));
  });
}

/**
 * Spawn mark-pdf-ready.mjs (--json) and resolve once it exits, parsing its
 * JSON stdout when present (mark-pdf-ready.mjs prints a JSON payload even on
 * a failure exit when --json is passed) so a caller can surface the specific
 * reason (not-found / ambiguous / lock-timeout / ...) rather than raw stderr.
 * `code` is the exit code, or null when the child never started.
 * @param {{spawnFn: Function, execPath: string, root?: string, dataRoot?: string, codeRoot?: string, coreRoot?: string, reportNum: string}} args
 * @returns {Promise<{ok: boolean, code: number | null, data: {error?: string} | null, stderr: string}>}
 */
export function markTrackerReady({ spawnFn, execPath, root: rootArg, dataRoot, reportNum, codeRoot: codeRootArg, coreRoot }) {
  const root = rootArg ?? dataRoot;
  const codeRoot = codeRootArg ?? coreRoot ?? resolveCodeRoot(process.cwd());
  return new Promise((resolve) => {
    const child = spawnFn(execPath, [path.join(codeRoot, "mark-pdf-ready.mjs"), reportNum, "--json"], { cwd: codeRoot, env: pdfWorkspaceEnv(root), windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("close", (code) => {
      let data = null;
      try { data = JSON.parse(stdout); } catch { /* not JSON, or exited before printing any */ }
      resolve({ ok: code === 0, code, data, stderr: stderr.trim() });
    });
    child.on("error", (e) => resolve({ ok: false, code: null, data: null, stderr: `mark-pdf-ready.mjs failed to start: ${e.message}` }));
  });
}

/**
 * Glob-clean every scratch file for this run rather than the one known filename.
 * The agent is not told these paths, and on Claude Code holds no write tool — but
 * the BACKEND writes here and generate-pdf.mjs may leave its own intermediates, so
 * matching the run's prefix stays the right sweep. Logs rather than silently
 * swallowing failures, so a systemic permissions problem doesn't grow
 * `.career-ops-web/pdf-tmp/` forever with no trace anywhere.
 * @param {string} scratchDir
 * @param {string} prefix
 * @returns {void}
 */
export function cleanupPdfScratch(scratchDir, prefix) {
  let entries;
  try {
    entries = fs.readdirSync(scratchDir);
  } catch (err) {
    console.error(`pdf scratch cleanup: could not list ${scratchDir}: ${err.message}`);
    return;
  }
  for (const f of entries) {
    if (!f.startsWith(prefix)) continue;
    try {
      fs.rmSync(path.join(scratchDir, f), { force: true });
    } catch (err) {
      console.error(`pdf scratch cleanup: could not remove ${f}: ${err.message}`);
    }
  }
}

/**
 * Keep the rendered HTML beside its PDF. The CV Studio edits that HTML, and
 * the scratch copy is deleted right after the render.
 * @param {{html: string, finalPdf: string}} pdfPaths
 * @param {string[]} warnings
 */
export function keepTailoredHtml(pdfPaths, warnings) {
  try {
    fs.copyFileSync(pdfPaths.html, pdfPaths.finalPdf.replace(/\.pdf$/i, ".html"));
  } catch (err) {
    warnings.push(`PDF rendered, but its HTML was not kept for the CV Studio: ${err.message}`);
  }
}

/**
 * @typedef {Object} RenderFailedResult
 * @property {"render-failed"} kind
 * @property {string} error
 */
/**
 * @typedef {Object} RenderedResult
 * @property {"rendered"} kind
 * @property {string[]} warnings - Non-fatal issues to surface to the user (e.g. a renderer advisory, or a tracker row that was not marked).
 */
/** @typedef {RenderFailedResult | RenderedResult} RenderResult */

/**
 * Render the tailored HTML to a PDF, then mark the tracker's PDF column
 * ready — only after the render is CONFIRMED successful, never
 * optimistically. Always cleans up scratch files, whether the render
 * succeeds or fails.
 *
 * Call after writeCvHtml for the same pdfPaths — this reads the HTML that
 * function wrote. `format` is passed in rather than read back off disk, so the two
 * no longer share a file and the only coupling left is the HTML itself.
 * @param {{spawnFn: Function, execPath: string, root?: string, dataRoot?: string, codeRoot?: string, coreRoot?: string, pdfPaths: {html: string, finalPdf: string}, format: "letter"|"a4", reportNum: string}} args
 * @returns {Promise<RenderResult>}
 */
export async function renderAndMarkPdf({ spawnFn, execPath, root: rootArg, dataRoot, pdfPaths, format, reportNum, codeRoot: codeRootArg, coreRoot }) {
  const root = rootArg ?? dataRoot;
  const codeRoot = codeRootArg ?? coreRoot ?? resolveCodeRoot(process.cwd());
  const warnings = [];
  // A data folder that is gone (moved, unmounted) is said so before any renderer starts.
  if (root && !fs.existsSync(root)) return { kind: "render-failed", error: dataFolderMissingMessage(root) };

  const render = await spawnPublishCv({ spawnFn, execPath, root, codeRoot, html: pdfPaths.html, finalPdf: pdfPaths.finalPdf, format, reportNum });
  // publish-cv keeps the normalized HTML and hash-bound review receipt.
  // Copying the pre-normalized scratch HTML now would invalidate that review.
  cleanupPdfScratch(path.dirname(pdfPaths.html), `cv-web-${reportNum}.`);

  if (!render.ok) {
    return { kind: "render-failed", error: render.stderr || "PDF rendering failed." };
  }

  // A render that exits 0 can still have written advisories to stderr, and two
  // of them matter to whoever asked for this PDF: the page-budget overflow
  // (warning-only unless --strict-pages) and the CV fact check's advisory
  // phrases. Reading render.stderr only in the failure branch above collected
  // both and dropped them, so on the web path an unsupported claim the fact
  // gate flagged reached nobody. One warning per line, blank lines skipped, so
  // a clean render still reports none.
  for (const line of render.stderr.split("\n")) {
    const text = line.trim();
    if (text) warnings.push(text);
  }

  // The PDF is the real deliverable and it already rendered successfully — a
  // tracker-sync miss (e.g. the row was edited away mid-flight) doesn't fail
  // the whole job, but it must still be visible to whoever is watching this
  // run, not just a server-side log nobody sees.
  const mark = await markTrackerReady({ spawnFn, execPath, root, codeRoot, reportNum });
  if (!mark.ok) {
    console.error(`mark-pdf-ready.mjs failed for report #${reportNum}: ${mark.data?.error ?? mark.stderr}`);
    warnings.push(
      mark.data?.error
        ? `PDF rendered, but the tracker wasn't updated: ${mark.data.error}`
        : `PDF rendered, but the tracker's PDF column wasn't updated automatically — run \`node mark-pdf-ready.mjs ${reportNum}\` manually.`,
    );
  }

  return { kind: "rendered", warnings };
}

/**
 * The stderr line generate-pdf.mjs prints when a render ran over a warn-only
 * page budget and went to a sibling draft instead of the output path (#6377).
 * Used only to NAME the draft in the error shown to the user; whether a PDF was
 * delivered is decided from the file itself (see spawnGeneratePdf), never from
 * this text, so a wording change or a decoding hiccup cannot mark a rejected
 * render as ready. The capture ends at the draft's own suffix, not at the
 * first " (", which a directory on the way can contain.
 */
export const OVERFLOW_DRAFT_RE = /Overflow draft: (.*?\.overflow(?:-\d+)?\.pdf) \(/m;

/**
 * The reason a failed render died, without the advisories printed before it.
 * Keeps every line from the first `❌` on, since some failures put their detail
 * (e.g. the locked-section Expected/Found values) on the lines after it.
 * generate-pdf.mjs writes `⚠️` warnings (voice check, page budget) ahead of the
 * `❌` line that names the actual failure, and the caller caps the message
 * length, so passing raw stderr hid the cause behind a harmless warning. Every
 * line from the first `❌` onward is kept: a locked-section mismatch prints its
 * Expected/Found values on the lines after the header.
 * @param {string} stderr
 * @returns {string}
 */
export function failureReason(stderr) {
  const lines = (stderr || "").split("\n").map((l) => l.trim()).filter(Boolean);
  const start = lines.findIndex((l) => l.startsWith("❌"));
  const picked = start >= 0 ? lines.slice(start) : lines;
  return picked.length > 0 ? picked.join("\n") : "PDF rendering failed.";
}

/**
 * The error to show for a render that delivered no PDF at `finalPdf`, kept
 * short enough to survive the run route's 200-character cut.
 *
 * For a failed exit that is the renderer's own stderr. For a clean exit that
 * wrote nothing, the full stderr opens with the page-budget warning, which
 * alone runs past 200 characters and reads as advice to keep going; the line
 * saying no PDF was written would never reach the user. So this leads with the
 * page counts and the outcome, and names the draft this render wrote (the
 * first free name: .overflow.pdf, then .overflow-2.pdf, ...), not the pattern,
 * so the user does not open an older draft.
 * @param {{ok: boolean, stderr: string}} render
 * @param {string} finalPdf
 * @returns {string}
 */
export function undeliveredRenderError(render, finalPdf) {
  if (!render.ok) return failureReason(render.stderr);
  const budgetLine = /CV is \d+ pages?; the allowed maximum is \d+ pages?\./.exec(render.stderr)?.[0] ?? null;
  const draftPath = OVERFLOW_DRAFT_RE.exec(render.stderr)?.[1];
  const draftName = draftPath ? path.basename(draftPath) : null;
  if (!budgetLine && !draftName) {
    // Exit 0, no PDF, and nothing on stderr to explain it: say exactly that
    // rather than guess at a page budget.
    return `PDF rendering reported success but wrote nothing to ${path.basename(finalPdf)}.`;
  }
  const budget = budgetLine ?? "The CV is over its page budget.";
  const named = draftName ? `${budget} No PDF was written; the over-budget draft is ${draftName}. Trim the CV and render again.` : null;
  return named && named.length <= 200
    ? named
    : `${budget} No PDF was written: the over-budget render was kept as an .overflow.pdf draft beside it. Trim the CV and render again.`;
}
