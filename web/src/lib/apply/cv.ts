import fs from "node:fs";
import path from "node:path";
import { loadYaml } from "@/lib/core/yaml-document.mjs";
import { careerOpsRoot, findApplication, isRegularContainedFile, pdfPathStatusForReport, readApplications, readReport } from "@/lib/career-ops";
import { getProfilePath } from "@/lib/core/profile-path.mjs";
import { companySlug } from "@/lib/company-slug.mjs";
import { reportNumberFor } from "@/lib/apply-checklist.mjs";
import { reportNumberFromCell } from "./cv-selection.mjs";
import { keysHeldByOtherCompanies, matchesCompanyKeys, matchesTailoredCv, preferFoldedSlug, sortNewestFirst } from "./cv-match.mjs";
import { styledCvNames } from "./ats-pdf.mjs";
import { cvUploadName } from "./upload-name.mjs";

/**
 * What the apply flow knows about the tailored CV for one application.
 *
 *   ready            - indexed for this report and its final review is current:
 *                      the one state the fill route may attach.
 *   stale            - indexed, but the review receipt is missing or no longer
 *                      matches (pdfPathStatusForReport's "stale"): regenerate.
 *   unverified-role  - found by company name only, with no application number
 *                      to say which requisition it was tailored for. Never
 *                      attached until the user confirms the report number.
 *   none             - nothing to attach; `reason` says why when known.
 *
 * Before this type the resolver returned a bare path and every caller treated
 * it as ready, so a stale PDF or a sibling role's CV was uploaded silently.
 */
export type TailoredCvResolution =
  | { status: "ready"; path: string; report: string }
  | { status: "stale"; path: string; report: string; reason: string }
  | { status: "unverified-role"; path: string; unverifiedRole: true }
  | { status: "none"; reason?: string };

export const NO_CV: TailoredCvResolution = { status: "none" };

/** The path of a resolution that found a file, ready or not; null otherwise. */
export function resolvedCvPath(cv: TailoredCvResolution | null | undefined): string | null {
  return cv && cv.status !== "none" ? cv.path : null;
}

/**
 * Locate the tailored CV PDF for an application. When the tracker application
 * number is known, the report number is reportNumberFor, the same helper the
 * report page uses, and the report -> PDF manifest (via pdfPathStatusForReport,
 * the same resolver /api/cv-pdf uses for its own "n" lookups) is authoritative,
 * so an older role cannot accidentally receive the company's newest CV. Company
 * matching remains as a fallback for manually pasted URLs, and what it finds is
 * returned as `unverified-role`: a filename names a company, not a requisition.
 */
export async function resolveTailoredCv(company?: string, applicationNumber?: string): Promise<TailoredCvResolution> {
  const root = careerOpsRoot();
  if (applicationNumber?.trim()) {
    const id = applicationNumber.trim();
    const app = findApplication(id);
    const report = readReport(id);
    const reportNumber = reportNumberFor(id, app, report?.file ?? null);
    if (!reportNumber) return { status: "none", reason: `tracker row ${id} links no report` };
    return resolveConfirmedCv(String(reportNumber));
  }

  const c = (company ?? "").trim();
  if (!c) return NO_CV;
  const dir = path.join(root, "output");
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".pdf"));
  } catch {
    return NO_CV;
  }
  // No usable key means this company cannot be identified from a filename, so
  // find nothing. The old empty-string slug was a substring of every name in
  // output/, which resolved the newest unrelated CV instead (#2352).
  const key = companySlug(c);
  if (!key) return NO_CV;
  const { keys } = key;
  // `key.first` is deliberately NOT used as a fallback: matching a company by
  // its first token alone made "Acme" resolve an unrelated "Acme Bank" file,
  // and matchesTailoredCv already requires the cv- prefix AND a token boundary.
  // Company eligibility first (folded slug or a legacy fallback; a legacy slug
  // that another tracker company answers to now is that company's, so it is not
  // tried), then the styled-file filter, and only then the folded-slug
  // preference: preferring first can keep only a file styledCvNames drops and
  // resolve nothing while a usable legacy-named CV is right there. Original
  // names are kept, so case-distinct files both reach the newest-first pick.
  const apps = trackerApplications();
  const otherKeys = keysHeldByOtherCompanies((apps ?? []).map((a) => a.company ?? ""), keys[0]);
  // Computed once, not per file: the helper scans every tracker row and folds
  // each company name.
  const reportNumbers = apps ? reportNumbersForCompany(c, apps) : null;
  const companyEligible = files
    .filter((f) => matchesCompanyKeys(matchesTailoredCv, f.toLowerCase(), keys, {
      otherKeys,
      reportNumbers,
      trackerKnown: apps !== null,
    }))
    // A directory or a symlink placed in output/ is not a CV. Dropped before the
    // preference, so it cannot hide the usable file beside it.
    .filter((f) => isRegularContainedFile(path.join(dir, f), dir));
  const matches = preferFoldedSlug(matchesTailoredCv, styledCvNames(companyEligible), keys[0]);
  if (!matches.length) return NO_CV;
  const sorted = sortNewestFirst(dir, matches);
  if (!sorted.length) return NO_CV;
  return { status: "unverified-role", path: path.join(dir, sorted[0]), unverifiedRole: true };
}

/**
 * The CV indexed for one REPORT number, through the manifest and its review
 * receipt. This is the path a confirmed report number takes when the session
 * was opened from a pasted URL: the user names the requisition, the index
 * names the file, and the receipt says whether it is still current.
 */
export async function resolveConfirmedCv(reportNumber: string): Promise<TailoredCvResolution> {
  const n = String(reportNumber ?? "").trim();
  if (!/^\d+$/.test(n)) return { status: "none", reason: "report number must be digits" };
  const result = await pdfPathStatusForReport(n);
  const report = String(Number(n));
  if (result.status === "found") return { status: "ready", path: result.path, report };
  if (result.status === "stale") return { status: "stale", path: result.path, report, reason: result.reason };
  return { status: "none", reason: `no indexed tailored CV for report ${report} (${result.status})` };
}

/**
 * The tracker's applications, or null when the tracker cannot be read.
 *
 * The company-only CV lookup never read the tracker before the reservation rule
 * needed it, so an unreadable tracker (a directory at data/applications.md, a
 * permission error) must not turn a CV that IS on disk into "no CV". ENOENT is
 * already an empty list inside readApplications. Every other failure comes back
 * as null — distinct from "no applications" — so callers can keep serving the
 * CV while refusing the ambiguous legacy fallback they can no longer check.
 *
 * @returns {ReturnType<typeof readApplications> | null}
 */
export function trackerApplications(): ReturnType<typeof readApplications> | null {
  try {
    return readApplications();
  } catch (err) {
    // Surface it: the pre-fold fallback is off for this lookup, and a silent
    // skip is how the cross-company reservation quietly stops working.
    console.warn(`career-ops web: tracker could not be read (${err instanceof Error ? err.message : String(err)}); pre-fold CV names will not be matched`);
    return null;
  }
}

/**
 * The report numbers the tracker links to this company's rows, or null when it
 * links none.
 *
 * A legacy slug is ambiguous by construction: "zo" is both Zoë's pre-fold slug
 * and Zo's own name. The report number in a standard filename is the tie-break,
 * so a legacy slug may only claim a report this company actually has. Null
 * (nothing linked) leaves the slug test alone rather than refusing everything.
 *
 * @param {string} companyName
 * @param {{ company?: string, report?: string }[]} [apps]
 * @returns {Set<number> | null}
 */
export function reportNumbersForCompany(companyName: string, apps: { company?: string; report?: string }[] | null = trackerApplications()): Set<number> | null {
  if (!apps) return null;
  const want = companySlug(companyName)?.slug;
  if (!want) return null;
  const numbers = new Set<number>();
  for (const app of apps) {
    if (companySlug(app.company ?? "")?.slug !== want) continue;
    const n = reportNumberFromCell(app.report);
    if (n != null) numbers.add(n);
  }
  return numbers.size ? numbers : null;
}

/**
 * The tailored CV for one apply session, resolved once for both halves of it.
 *
 * /api/apply/fill uploads this PDF and /api/apply/prefill drafts the answers
 * typed into the same form, so the two must agree on which document this
 * application is. They disagreed while prefill resolved nothing at all and sent
 * the planner to master cv.md: bullets are reselected per offer, role framing is
 * rewritten toward the employer's domain, and engagements are regrouped, so the
 * reviewer read a resume and a set of answers describing different careers.
 *
 * Both routes call this. Two copies of the same three-way expression, one per
 * route, is how they drift apart again.
 *
 * `confirmReport` is the report number the user confirmed on the Apply page for
 * a session opened from a pasted URL. It takes precedence over the company
 * fallback, which can only ever answer `unverified-role`.
 */
export async function resolveSessionCv(opts: { company?: string; application?: string; title?: string; confirmReport?: string }): Promise<TailoredCvResolution> {
  if (opts.confirmReport?.trim()) return resolveConfirmedCv(opts.confirmReport);
  const direct = await resolveTailoredCv(opts.company, opts.application);
  if (direct.status !== "none") return direct;
  // An application number that resolved nothing means THIS role has no tailored
  // CV. Guessing a company off the page title would attach a sibling role's.
  if (opts.application) return direct;
  return resolveTailoredCv(companyFromTitle(opts.title));
}

/**
 * Best-effort company name from an application form/page title. ATS titles look
 * like "Role - Region @ Company" (Ashby) or "Company — Role" / "Role at Company".
 * Used as a fallback when the apply flow was started by pasting a URL (no offer
 * context) rather than from a report's Apply button.
 */
export function companyFromTitle(title?: string): string {
  const t = (title ?? "").trim();
  if (!t) return "";
  const at = t.match(/@\s*([^|@]+?)\s*$/);
  if (at) return at[1].trim();
  const atWord = t.match(/\bat\s+([A-Z][\w&.\- ]+?)\s*$/);
  if (atWord) return atWord[1].trim();
  return "";
}

/**
 * The name the uploaded CV carries (#6399), from the profile's full name and
 * the tracker row's role, else the form title. See upload-name.mjs.
 */
export function uploadNameForCv(opts: { application?: string; title?: string }): string {
  let fullName = "";
  try {
    const profile = loadYaml(fs.readFileSync(getProfilePath(careerOpsRoot()), "utf8")) as { candidate?: { full_name?: string } } | null;
    fullName = profile?.candidate?.full_name ?? "";
  } catch {
    // No or unreadable profile: upload without a name rather than fail the fill.
  }
  const role = (opts.application ? findApplication(opts.application)?.role : undefined) || opts.title || "";
  return cvUploadName({ fullName, role });
}
