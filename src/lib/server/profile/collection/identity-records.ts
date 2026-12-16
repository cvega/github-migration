import { z } from "zod";
import { mappingParts } from "$lib/source/mapping-key";
import { OBSERVATION_UNAVAILABLE_REASONS } from "$lib/source/numeric-observation";
import { SOURCE_PERSON_STATES } from "$lib/source/person-state";
import type { SourceProvider } from "$lib/source-provider";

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

const access = z.int().nonnegative();
const gitLabProjectShares = z.union([
  z.strictObject({ levels: z.null(), overlays: unavailable }),
  z.strictObject({
    levels: z.array(access),
    overlays: z.discriminatedUnion("kind", [
      unavailable,
      z.strictObject({
        kind: z.enum(["exact", "at-least"]),
        records: z.array(
          z
            .strictObject({ sourceIdentity, baseline: access, effective: access })
            .refine((row) => row.effective > row.baseline),
        ),
      }),
    ]),
  }),
]);

const repositoryIdentitiesSchema = z
  .object({
    people: collection(person),
    teams: collection(account),
    teamGrants: teamGrants.optional(),
    // Absent on a GitLab record means permission evidence was unavailable.
    gitLabProjectShares: gitLabProjectShares.optional(),
    gitLabRoles: z
      .discriminatedUnion("kind", [
        unavailable,
        z.strictObject({
          kind: z.literal("at-least"),
          records: z.array(z.strictObject({ sourceIdentity, level: access })),
        }),
      ])
      .optional(),
  })
  .strict();
export type RepositoryIdentities = z.infer<typeof repositoryIdentitiesSchema>;

export const repositoryIdentitySchemas: Record<SourceProvider, z.ZodType<RepositoryIdentities>> = {
  github: repositoryIdentitiesSchema.omit({
    gitLabRoles: true,
    gitLabProjectShares: true,
    teamGrants: true,
  }),
  gitlab: repositoryIdentitiesSchema.omit({ teamGrants: true }),
  "bitbucket-server": repositoryIdentitiesSchema.omit({
    gitLabRoles: true,
    gitLabProjectShares: true,
  }),
};
