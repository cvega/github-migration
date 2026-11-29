import { error, fail } from "@sveltejs/kit";
import {
  getOwnProfileDetail,
  ownSourceChoices,
  resolveOwnProfile,
} from "$lib/server/application/self-service/profiles";
import { isSourceAuthAvailable } from "$lib/server/core/auth";
import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { getDb } from "$lib/server/core/db";
import { retryRepositoryAnalysisJob } from "$lib/server/profile/database/repository-analysis-jobs";
import {
  cancelRepositoryAnalysis,
  startRepositoryAnalysis,
} from "$lib/server/profile/database/repository-analysis-runs";
import { getProfileDetail } from "$lib/server/profile/service";
import { parseProfileDetailOptions } from "./query";

function actionFailure(cause: unknown) {
  return fail(400, {
    analysisError: cause instanceof Error ? cause.message : "Repository analysis failed",
  });
}

function requireAnalysisAccess(locals: App.Locals) {
  if (locals?.user?.role === "operator" || (locals?.authEnabled && locals.user?.role !== "admin"))
    error(403);
}

export function profileDetail(id: string, url: URL, locals: App.Locals) {
  if (locals?.authEnabled && !locals.user) error(401);
  const options = parseProfileDetailOptions(url.searchParams);
  if (locals?.user?.role === "operator") {
    const profile = resolveOwnProfile(locals.user.id, id);
    if (!profile) error(404, "Profile run not found");
    return {
      ...getOwnProfileDetail(profile.run, options),
      repositoryAnalysisAvailable: false,
      assignments: profile.grants.map(({ id, targetProfileId, targetOrg, canMigrate }) => ({
        id,
        targetProfileId,
        targetOrg,
        canMigrate,
      })),
      sourceChoices: ownSourceChoices(locals.user.id),
    };
  }
  const detail = getProfileDetail(id, options);
  if (!detail) error(404, "Profile run not found");
  return {
    ...detail,
    repositoryAnalysisAvailable: isSourceAuthAvailable(),
    assignments: null,
    sourceChoices: [],
  };
}

export function startAnalysis(id: string, locals: App.Locals) {
  requireAnalysisAccess(locals);
  if (!isSourceAuthAvailable()) {
    return fail(400, {
      analysisError: "Repository analysis requires server-managed source credentials",
    });
  }
  try {
    return getDb().transaction(() => {
      const detail = startRepositoryAnalysis(id);
      if (detail.created) {
        recordOperatorAuditEvent(locals, {
          action: "profile.analysis.started",
          resourceType: "analysis",
          resourceId: detail.run.id,
          metadata: { profileRunId: id },
        });
      }
      return {
        analysisSuccess: `Queued ${detail.run.selectedRepoCount} repositories for analysis`,
      };
    })();
  } catch (cause) {
    return actionFailure(cause);
  }
}

export async function cancelAnalysis(id: string, request: Request, locals: App.Locals) {
  requireAnalysisAccess(locals);
  const analysisRunId = (await request.formData()).get("analysisRunId")?.toString();
  if (!analysisRunId) return fail(400, { analysisError: "Analysis run ID is required" });
  try {
    return getDb().transaction(() => {
      cancelRepositoryAnalysis(id, analysisRunId);
      recordOperatorAuditEvent(locals, {
        action: "profile.analysis.cancelled",
        resourceType: "analysis",
        resourceId: analysisRunId,
        metadata: { profileRunId: id },
      });
      return { analysisSuccess: "Repository analysis cancelled" };
    })();
  } catch (cause) {
    return actionFailure(cause);
  }
}

export async function retryAnalysisJob(id: string, request: Request, locals: App.Locals) {
  requireAnalysisAccess(locals);
  if (!isSourceAuthAvailable()) {
    return fail(400, {
      analysisError: "Repository analysis requires server-managed source credentials",
    });
  }
  const data = await request.formData();
  const analysisRunId = data.get("analysisRunId")?.toString();
  const jobId = data.get("jobId")?.toString();
  if (!analysisRunId || !jobId) {
    return fail(400, { analysisError: "Analysis run ID and job ID are required" });
  }
  try {
    return getDb().transaction(() => {
      retryRepositoryAnalysisJob({ profileRunId: id, analysisRunId, jobId });
      recordOperatorAuditEvent(locals, {
        action: "profile.analysis.job.retried",
        resourceType: "analysis",
        resourceId: analysisRunId,
        metadata: { profileRunId: id, jobId },
      });
      return { analysisSuccess: "Repository queued for analysis" };
    })();
  } catch (cause) {
    return actionFailure(cause);
  }
}
