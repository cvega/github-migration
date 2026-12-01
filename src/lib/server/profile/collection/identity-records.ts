import { z } from "zod";
import { mappingParts } from "$lib/source/mapping-key";
import { OBSERVATION_UNAVAILABLE_REASONS } from "$lib/source/numeric-observation";

const sourceIdentity = z.string().refine((key) => mappingParts(key) !== null);
const account = z.object({ sourceIdentity, displayName: z.string().min(1) }).strict();
const person = account.extend({
  login: z.string().optional(),
  email: z.string().optional(),
  bot: z.boolean().optional(),
  accountId: z.string().optional(),
  active: z.boolean().optional(),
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
