import { careerOpsRoot, isRegularContainedFile, readApplications } from "@/lib/career-ops";
import { resolvePdfIndexPath } from "@/lib/core/pdf-index";
import { handleDocumentsRequest } from "@/lib/documents";
import { applicationIdForDocument } from "@/lib/document-editing.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const root = careerOpsRoot();
  const manifestPath = await resolvePdfIndexPath();
  const listing = !new URL(req.url).searchParams.get("id");
  let applications;
  if (listing) {
    try {
      applications = readApplications();
    } catch (err) {
      console.error("[documents] tracker unreadable:", err);
    }
  }
  const response = await handleDocumentsRequest(req, root, manifestPath, isRegularContainedFile, applications);
  if (!response.ok || !listing || !applications) return response;
  const documents = await response.json();
  return Response.json(documents.map((document: { reportId: string | null }) => ({
    ...document, applicationId: applicationIdForDocument(document, applications),
  })), { headers: { "Cache-Control": "no-store" } });
}
