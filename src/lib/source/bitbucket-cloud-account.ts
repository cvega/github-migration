// Atlassian issues legacy hexadecimal IDs and directory-prefixed UUIDs.
// A brace-free Bitbucket UUID is a distinct identifier.
export function isAtlassianAccountId(value: string | undefined): value is string {
  return (
    !!value && /^(?:[0-9a-f]{24}|[0-9]+:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(value)
  );
}
