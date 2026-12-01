import { z } from "zod";
import { OBSERVATION_UNAVAILABLE_REASONS } from "$lib/source/numeric-observation";

// Mappings compares the collector's exact URL, including Bitbucket's group name query.
const sourceIdentity = z
  .string()
  .min(1)
  .max(2048)
  .refine((raw) => {
    if (!URL.canParse(raw) || raw !== raw.trim() || !raw.isWellFormed() || /\p{Cc}/u.test(raw))
      return false;
    const url = new URL(raw);
    return (
      ["https:", "http:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      (!(url.search || url.hash) ||
        (url.pathname.endsWith("/admin/groups/view") &&
          [...url.searchParams.keys()].every((key) => key === "name")))
    );
  });
const account = z.object({ sourceIdentity, displayName: z.string().min(1) }).strict();
const person = account.extend({
  login: z.string().optional(),
  email: z.string().optional(),
  bot: z.boolean().optional(),
  accountId: z.string().optional(),
  nickname: z.string().optional(),
});
const unavailable = z
  .object({ kind: z.literal("unavailable"), reason: z.enum(OBSERVATION_UNAVAILABLE_REASONS) })
  .strict();

function collection<T extends typeof account | typeof person>(schema: T) {
  return z.discriminatedUnion("kind", [
    z
      .object({
        kind: z.enum(["exact", "at-least"]),
        records: z
          .array(schema)
          .transform((rows) => [...new Map(rows.map((row) => [row.sourceIdentity, row])).values()]),
      })
      .strict(),
    unavailable,
  ]);
}

export const repositoryIdentitiesSchema = z
  .object({ people: collection(person), teams: collection(account) })
  .strict();
export type RepositoryIdentities = z.infer<typeof repositoryIdentitiesSchema>;
