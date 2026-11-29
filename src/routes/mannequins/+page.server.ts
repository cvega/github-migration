import { approveMapping, inviteIdentity } from "$lib/server/application/identity-mappings/approval";
import { identityMappingSummary } from "$lib/server/application/identity-mappings/catalog";
import { discoverConflicts } from "$lib/server/application/identity-mappings/ghes-discovery";
import {
  applyMappings,
  checkMappings,
} from "$lib/server/application/identity-mappings/mannequin-actions";
import {
  editSavedMapping,
  removeSavedMapping,
  saveMappingInput,
} from "$lib/server/application/identity-mappings/saved";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ url, locals }) => {
  requireAdminIfAuthEnabled(locals);
  return identityMappingSummary(url);
};

export const actions: Actions = {
  editMapping: async ({ request, locals }) => {
    requireAdminIfAuthEnabled(locals);
    const data = await request.formData();
    return editSavedMapping(data, locals);
  },
  removeMapping: async ({ request, locals }) => {
    requireAdminIfAuthEnabled(locals);
    const data = await request.formData();
    return removeSavedMapping(data, locals);
  },
  saveMappings: async ({ request, locals }) => {
    requireAdminIfAuthEnabled(locals);
    const data = await request.formData();
    return saveMappingInput(data, locals);
  },
  checkMappings: async ({ request, locals }) => {
    requireAdminIfAuthEnabled(locals);
    const data = await request.formData();
    return checkMappings(data);
  },
  applyMappings: async ({ request, locals }) => {
    requireAdminIfAuthEnabled(locals);
    const data = await request.formData();
    return applyMappings(data, locals);
  },
  discover: async ({ request, locals }) => {
    requireAdminIfAuthEnabled(locals);
    const formData = await request.formData();
    return discoverConflicts(formData);
  },
  invite: async ({ locals, request }) => {
    requireAdminIfAuthEnabled(locals);
    const formData = await request.formData();
    return inviteIdentity(locals, formData);
  },
  approve: async ({ locals, request }) => {
    requireAdminIfAuthEnabled(locals);
    const formData = await request.formData();
    return approveMapping(locals, formData);
  },
};
