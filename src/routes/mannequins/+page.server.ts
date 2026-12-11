import { fail } from "@sveltejs/kit";
import { approveMapping, inviteIdentity } from "$lib/server/application/identity-mappings/approval";
import { identityMappingSummary } from "$lib/server/application/identity-mappings/catalog";
import { discoverConflicts } from "$lib/server/application/identity-mappings/ghes-discovery";
import {
  applyMappings,
  checkMappings,
  refreshStatuses,
} from "$lib/server/application/identity-mappings/mannequin-actions";
import {
  editSavedMapping,
  removeSavedMapping,
  saveMappingInput,
} from "$lib/server/application/identity-mappings/saved";
import {
  approveSuggestions,
  suggestionReview,
} from "$lib/server/application/identity-mappings/suggestions";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import { MalformedFormTextError, readExactFormData } from "$lib/server/core/http/form";
import type { Actions, RequestEvent } from "./$types";

export const load = async ({ url, locals }: Pick<RequestEvent, "url" | "locals">) => {
  requireAdminIfAuthEnabled(locals);
  const summary = await identityMappingSummary(url);
  return {
    ...summary,
    review: url.searchParams.has("provider") ? await suggestionReview(url.searchParams) : null,
  };
};

/**
 * An admin-only action over the exact form text. Every field here is stored as,
 * or looked up by, an exact identity key or its scope, so a form whose text the
 * platform would replacement-decode is refused before any handler runs.
 */
function mappingAction<T>(
  handle: (data: FormData, locals: App.Locals, url: URL) => T | Promise<T>,
) {
  return async ({ request, locals, url }: RequestEvent) => {
    requireAdminIfAuthEnabled(locals);
    let data: FormData;
    try {
      data = await readExactFormData(request);
    } catch (error) {
      if (error instanceof MalformedFormTextError) return fail(400, { error: error.message });
      throw error;
    }
    return handle(data, locals, url);
  };
}

export const actions: Actions = {
  approveSuggestions: mappingAction(approveSuggestions),
  editMapping: mappingAction(editSavedMapping),
  removeMapping: mappingAction(removeSavedMapping),
  saveMappings: mappingAction(saveMappingInput),
  checkMappings: mappingAction(checkMappings),
  refreshStatuses: mappingAction(refreshStatuses),
  applyMappings: mappingAction(applyMappings),
  discover: mappingAction(discoverConflicts),
  invite: mappingAction((data, locals) => inviteIdentity(locals, data)),
  approve: mappingAction((data, locals) => approveMapping(locals, data)),
};
