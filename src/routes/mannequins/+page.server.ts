import { fail } from "@sveltejs/kit";
import { approveMapping, inviteIdentity } from "$lib/server/application/identity-mappings/approval";
import { identityMappingSummary } from "$lib/server/application/identity-mappings/catalog";
import { discoverConflicts } from "$lib/server/application/identity-mappings/ghes-discovery";
import {
  applyMappings,
  checkMappings,
} from "$lib/server/application/identity-mappings/mannequin-actions";
import { saveSameDirectory } from "$lib/server/application/identity-mappings/preflight-decisions";
import {
  editSavedMapping,
  removeSavedMapping,
  saveMappingInput,
} from "$lib/server/application/identity-mappings/saved";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import { MalformedFormTextError, readExactFormData } from "$lib/server/core/http/form";
import type { Actions, PageServerLoad, RequestEvent } from "./$types";

export const load: PageServerLoad = async ({ url, locals }) => {
  requireAdminIfAuthEnabled(locals);
  return identityMappingSummary(url);
};

/**
 * An admin-only action over the exact form text. Every field here is stored as,
 * or looked up by, an exact identity key or its scope, so a form whose text the
 * platform would replacement-decode is refused before any handler runs.
 */
function mappingAction<T>(handle: (data: FormData, locals: App.Locals) => T | Promise<T>) {
  return async ({ request, locals }: RequestEvent) => {
    requireAdminIfAuthEnabled(locals);
    let data: FormData;
    try {
      data = await readExactFormData(request);
    } catch (error) {
      if (error instanceof MalformedFormTextError) return fail(400, { error: error.message });
      throw error;
    }
    return handle(data, locals);
  };
}

export const actions: Actions = {
  editMapping: mappingAction(editSavedMapping),
  removeMapping: mappingAction(removeSavedMapping),
  saveMappings: mappingAction(saveMappingInput),
  sameDirectory: mappingAction(saveSameDirectory),
  checkMappings: mappingAction(checkMappings),
  applyMappings: mappingAction(applyMappings),
  discover: mappingAction(discoverConflicts),
  invite: mappingAction((data, locals) => inviteIdentity(locals, data)),
  approve: mappingAction((data, locals) => approveMapping(locals, data)),
};
