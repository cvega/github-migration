import { profileCatalog } from "$lib/server/application/profiles/catalog";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = ({ url, locals, depends }) => {
  depends("app:profile-catalog");
  return profileCatalog(url, locals);
};
