import { notFound } from "next/navigation";
import { readReport, findApplication, pdfPathStatusForReport, trackerCanDelete } from "@/lib/career-ops";
import { resolveTailoredCover } from "@/lib/apply/cover";
import { ReportView } from "@/components/report-view";
import { pipelineQuery } from "@/lib/pipeline-navigation.mjs";
import { reportNumberFor } from "@/lib/apply-checklist.mjs";
import { readCvDiskState } from "@/lib/read-cv-disk";
import { parseReport } from "@/lib/format";
import { missingTrackedJob } from "@/lib/job-route.mjs";
import { lookupLinkedInApply } from "@/lib/apply/linkedin-apply";
import { resolvePostingUrl } from "@/lib/posting-url.mjs";

export const dynamic = "force-dynamic";

export default async function ReportPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  const query = pipelineQuery(await searchParams);
  const app = findApplication(id);
  const report = readReport(id);
  if (missingTrackedJob({ hasApplication: !!app, hasReport: !!report })) notFound();
  const reportNum = reportNumberFor(id, app, report?.file ?? null);
  // Resolved here rather than in the component so the link is only rendered when
  // THIS application's cover is actually on disk. `id` is passed as the
  // application number, never as a company: a report with no tracker row has no
  // identity to match on, and guessing one from the id would surface another
  // offer's cover.
  const coverReady = (await resolveTailoredCover(app?.company, id)) !== null;
  // A LinkedIn posting's employer form, when the crawl or linkedin-apply.mjs read it.
  const reportUrl = report ? parseReport(report.content).fields.find((f) => f.label === "URL")?.value : undefined;
  const li = await lookupLinkedInApply(resolvePostingUrl(app?.url, reportUrl));
  // One index read answers both: ready (indexed, final review current) and
  // stale (indexed, but the receipt no longer matches), so the page can say
  // the PDF needs regenerating instead of calling it ready.
  const pdfIndex = await pdfPathStatusForReport(String(reportNum ?? id));
  // Same name the View link puts in ?company=, so a slug match here is the file that link would open.
  const companyName = app?.company || parseReport(report?.content ?? "").title || "";
  const disk = await readCvDiskState(id, companyName, (app?.pdf ?? "").includes("✅"), reportNum);
  const pdfFileReady = disk.exists;
  return (
    <ReportView
      id={id}
      app={app}
      report={report?.content ?? null}
      file={report?.file ?? null}
      canDelete={trackerCanDelete()}
      pdfReadyFromIndex={pdfIndex.status === "found"}
      pdfStaleReason={pdfIndex.status === "stale" ? pdfIndex.reason : null}
      pdfFileReady={pdfFileReady}
      applyPdfReady={disk.applyPdfReady}
      trackerMarkedPdf={(app?.pdf ?? "").includes("✅")}
      coverReady={coverReady}
      backHref={`/pipeline${query ? `?${query}` : ""}`}
      applyHref={`/pipeline/${encodeURIComponent(id)}/apply${query ? `?${query}` : ""}`}
      reportNum={reportNum}
      linkedinApply={li ? { applyUrl: li.applyUrl, kind: li.kind } : null}
    />
  );
}
