/**
 * The name an approval is recorded under: the signed-in administrator. Without
 * dashboard sign-in there is no user, and the record says so rather than
 * naming nobody.
 */
export function approverName(locals: App.Locals | undefined): string {
  return locals?.user?.username ?? "an unauthenticated administrator";
}
