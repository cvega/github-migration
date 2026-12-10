import { z } from "zod";
import { mappingParts } from "$lib/source/mapping-key";
import { OBSERVATION_UNAVAILABLE_REASONS } from "$lib/source/numeric-observation";
import { SOURCE_PERSON_STATES } from "$lib/source/person-state";

const sourceIdentity = z.string().refine((key) => mappingParts(key) !== null);
const account = z.object({ sourceIdentity, displayName: z.string().min(1) }).strict();
const person = account.extend({
  login: z.string().optional(),
  email: z.string().optional(),
  sourceState: z.enum(SOURCE_PERSON_STATES).optional(),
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

const teamGrants = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("exact"),
    records: z.array(
      z.strictObject({ sourceIdentity, permission: z.enum(["pull", "push", "admin"]) }),
    ),
  }),
  // Incomplete permission pages can hide a stronger grant for any observed team.
  z.strictObject({ kind: z.literal("at-least") }),
  unavailable,
]);

export const repositoryIdentitiesSchema = z
  .object({
    people: collection(person),
    teams: collection(account),
    teamGrants: teamGrants.optional(),
  })
  .strict();
export type RepositoryIdentities = z.infer<typeof repositoryIdentitiesSchema>;
