import { getSession, finalizeDrivenSession, extractCurrent, isApplicationFormFn, handoffSession, fillSession, refusedDestination, loginWallOnPage } from "@/lib/apply/session";
import { LOGIN_WALL_MESSAGE } from "@/lib/apply/login-wall.mjs";
import { unsupportedSessionJson } from "@/lib/apply/unsupported-ats.mjs";
import { driveSession } from "@/lib/apply/drive";
import { classifyEmpty, verifyFill } from "@/lib/apply/diagnose";
import { resolvedCvPath, resolveSessionCv, uploadNameForCv } from "@/lib/apply/cv";
import { answersForRefreshedFields, handoffDecision } from "@/lib/apply/handoff-gate.mjs";
import { prepareLabeledAnswers, readApplyProfile } from "@/lib/apply/blank-unknown.mjs";
import { readbackIssues } from "@/lib/apply/prefilled-banner.mjs";
import { careerOpsRoot } from "@/lib/career-ops";
import { resolveCliOrFallback } from "@/lib/clis";
import { readJsonObject } from "@/lib/json-body";
import { applyGateStatus } from "@/lib/apply/gate";
import { verdictGate } from "@/lib/apply/apply-gates.mjs";
import { appendTrackerNote } from "@/lib/apply/tracker-note";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Streamed agentic drive over an OPEN session: the AI drives the headed page to
// REACH a fillable application form (the user watches each step live), then we
// extract + finalize. NEVER submits (enforced in driveSession).
// Up to MAX_QUESTIONS answers of MAX_ANSWER_CHARS each: more than the 1 MiB default.
const MAX_BODY_BYTES = 4 * 1024 * 1024;

export async function POST(req: Request) {
  const body = await readJsonObject<{ sessionId?: string; cliId?: string; goal?: "reach" | "full"; answers?: { id?: string; label: string; value: string }[]; editedLabels?: string[]; company?: string; application?: string; overrideReason?: string; confirmReport?: string }>(req, { maxBytes: MAX_BODY_BYTES });
  if (!body) return Response.json({ error: "bad json" }, { status: 400 });
  const { sessionId, goal = "reach", answers, application, overrideReason, confirmReport } = body;
  if (application !== undefined && (typeof application !== "string" || (application && !/^\d{1,6}$/.test(application.trim())))) {
    return Response.json({ error: "application must be a tracker number" }, { status: 400 });
  }
  if (overrideReason !== undefined && typeof overrideReason !== "string") return Response.json({ error: "overrideReason must be a string" }, { status: 400 });
  const editedLabels = Array.isArray(body.editedLabels) ? body.editedLabels.filter((label): label is string => typeof label === "string") : [];
  if (answers !== undefined && !Array.isArray(answers)) {
    return Response.json({ error: "answers must be an array" }, { status: 400 });
  }
  // Same fallback as the session open that precedes every drive, which is where
  // a substitution is reported (#4607); driveSession() itself needs Claude.
  const cliId = (body.cliId && resolveCliOrFallback(body.cliId)?.spec.id) || body.cliId || "";
  const s = sessionId ? getSession(sessionId) : undefined;
  if (!s) return Response.json({ error: "apply session not found (it may have expired)" }, { status: 404 });
  let safeAnswers = answers;
  if (answers) {
    let profile;
    try {
      profile = readApplyProfile(careerOpsRoot());
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 200) : "could not read the profile";
      return Response.json({ error: message }, { status: 500 });
    }
    safeAnswers = prepareLabeledAnswers(answers, profile, editedLabels, s.fields);
  }

  // The agent fill is a fill: the same verdict gate /api/apply/fill applies
  // runs here, resolved the same way (tracker row, confirmed report, or the
  // session URL matched to the row that evaluated it), and an override is
  // recorded before the agent types anything. A session no report stands
  // behind is refused, as the fill route refuses it. (This path attaches no
  // CV, so the receipt and role gates do not apply.)
  if (goal === "full") {
    const gate = await applyGateStatus({ application: application?.trim(), confirmReport: confirmReport?.trim(), title: s.title, url: s.url });
    if (!gate.verdict) {
      return Response.json({ error: "This form is not linked to an evaluated report. Enter the report number of its evaluation (or open Apply from the report) before filling.", code: "report-required" }, { status: 409 });
    }
    const v = verdictGate({ decision: gate.verdict.decision, overrideReason, permit: gate.verdict.permit });
    if (!v.ok) return Response.json({ error: v.error, code: v.code, verdict: gate.verdict.decision }, { status: 409 });
    if (v.override) {
      if (!gate.identity?.row) return Response.json({ error: "the override cannot be recorded: this session is not linked to a tracker row", code: "override-not-recordable" }, { status: 409 });
      const written = await appendTrackerNote({ row: gate.identity.row, status: gate.identity.status, note: v.note });
      if (!written.ok) return Response.json({ error: `could not record the override in the tracker: ${written.error}`, code: "override-not-recorded" }, { status: 500 });
    }
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (o: unknown) => {
        try {
          controller.enqueue(encoder.encode(JSON.stringify(o) + "\n"));
        } catch {
          /* client gone */
        }
      };
      try {
        const page = s.page;
        const isFormReady = async () => {
          try {
            const { form } = await extractCurrent(page, s.url);
            // A sign-in form is never "the form": the agent must not report it reached.
            if (await loginWallOnPage(page, form.fields)) return false;
            return isApplicationFormFn(form);
          } catch {
            return false;
          }
        };
        const budget = goal === "full" ? 16 : 7;
        // A refused host (Workday, iCIMS, UKG or apply.handoff_hosts) ends the
        // drive with the same refusal panel the session open shows; its window
        // is already closed by then.
        const refuse = (hit: { vendor: string; label: string; postingUrl: string }) => emit({ t: "unsupported", ...unsupportedSessionJson(hit, body.application, true) });
        const result = await driveSession(page, cliId, goal, isFormReady, (step) => emit({ t: "step", ...step }), budget, safeAnswers, () => refusedDestination(s.id));
        if (result.unsupported) {
          refuse(result.unsupported);
          return;
        }

        if (goal === "full") {
          // Open the window only when required screening answers have values and a claimed résumé file landed.
          if (!result.reached) {
            emit({ t: "done", filled: false, turns: result.turns, reason: result.reason });
            return;
          }
          const company = typeof body.company === "string" ? body.company : undefined;
          const application = typeof body.application === "string" ? body.application : undefined;
          // A throw here used to skip the gate and return t:error. The résumé is
          // unattached, the gate still decides, and the message rides the same
          // done stream as the other gaps.
          let cvPath: string | null = null;
          let cvResolveError = "";
          try {
            cvPath = resolvedCvPath(await resolveSessionCv({ company, application, title: s.title }));
          } catch (error) {
            cvPath = null;
            cvResolveError = error instanceof Error ? error.message.slice(0, 160) : "Could not resolve the résumé.";
          }
          // Snapshot first. Finalizing replaces s.fields and reassigns positional ids.
          const beforeFields = Array.isArray(s.fields) ? s.fields.slice() : [];
          const fin = await finalizeDrivenSession(s.id, cliId);
          if (fin && "unsupported" in fin) {
            refuse(fin.unsupported);
            return;
          }
          if (!fin) {
            const unread = { level: "warn" as const, code: "fill-unverified", message: "Couldn't read the form back, so it is not counted as pre-filled." };
            emit({
              t: "done",
              filled: false,
              turns: result.turns,
              reason: result.reason,
              gaps: cvResolveError
                ? [{ level: "warn" as const, code: "cv-resolve", message: cvResolveError }, unread]
                : [unread],
            });
            return;
          }
          const cvUploadName = cvPath ? uploadNameForCv({ application, title: s.title }) : undefined;
          const refreshed = answersForRefreshedFields(beforeFields, s.fields, safeAnswers);
          const supplied = refreshed.answers;
          // The agent already typed these answers. An empty fill map attaches
          // the résumé only. `supplied` is what read-back compares.
          const attached = cvPath
            ? await fillSession(s.id, {}, s.fields, cvPath, cvUploadName, supplied)
            : { steps: [], issues: await verifyFill(s.frame, s.fields, supplied) };
          const unmetLabels = (attached.issues ?? []).flatMap((issue) =>
            issue.code === "required-empty" && Array.isArray(issue.labels) ? issue.labels : [],
          );
          const decision = handoffDecision({
            fields: s.fields,
            answers: supplied,
            cvAttached: !!cvPath,
            steps: attached.steps,
            unmetLabels,
          });
          if (decision.handoff) await handoffSession(s.id).catch(() => {});
          const readback = readbackIssues(attached.issues);
          const dropped = Array.isArray(refreshed.dropped) ? refreshed.dropped : [];
          const unmatched = dropped.length
            ? [{
              level: "warn" as const,
              code: "fill-unverified",
              message: `Couldn't match these answers to the form, so they are not counted as pre-filled: ${dropped.join(", ")}.`,
            }]
            : [];
          const gaps = [
            ...(cvResolveError ? [{ level: "warn" as const, code: "cv-resolve", message: cvResolveError }] : []),
            ...(Array.isArray(fin.issues) ? fin.issues : []),
            ...decision.gaps,
            ...readback,
            ...unmatched,
          ];
          emit({
            t: "done",
            filled: decision.handoff,
            turns: result.turns,
            reason: result.reason,
            gaps,
          });
          return;
        }

        if (result.reached) {
          const fin = await finalizeDrivenSession(s.id, cliId);
          if (fin && "unsupported" in fin) {
            refuse(fin.unsupported);
            return;
          }
          if (fin) {
            emit({ t: "done", reached: true, turns: result.turns, title: fin.title, fields: fin.fields, issues: fin.issues });
            return;
          }
        }
        // Didn't reach a real form → classify why for a clear message. A login
        // wall is named first: the agent's own "stuck" detail tends to describe the
        // sign-in page rather than say what the user should do.
        if (await loginWallOnPage(page).catch(() => false)) {
          emit({ t: "error", reason: "login-wall", message: LOGIN_WALL_MESSAGE });
          return;
        }
        const why = await classifyEmpty(page, s.url).catch(() => ({ message: "Couldn't reach a fillable form on this page." }));
        emit({ t: "error", reason: result.reason, message: result.reason === "stuck" ? result.steps.at(-1)?.detail || why.message : why.message });
      } catch (e) {
        emit({ t: "error", message: e instanceof Error ? e.message.slice(0, 160) : "drive failed" });
      } finally {
        controller.close();
      }
    },
  });
  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" } });
}
