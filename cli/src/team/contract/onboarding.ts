// Vendored from knowns-team packages/contract/src/onboarding.ts at commit b25466c (contract 0.9.0).
// Do not edit. Run `bun scripts/sync-team-contract.ts` from cli/ to update it.
import { z } from "zod";
import { docViewSchema } from "./docs.ts";
import { projectKeySchema, serverTimestampSchema } from "./issues.ts";

/**
 * Onboarding docs. An Admin picks an existing, published doc as the workspace onboarding doc and,
 * optionally, one per project; inside a project its own doc wins over the workspace one. A person
 * sees each onboarding doc once (a per-person "seen" record), and can open it again any time.
 * Deleting the chosen doc, or turning it into a draft, clears the choice in the same transaction.
 */

/** A workspace role, as onboarding names the roles a doc is shown to. */
export const memberRoleSchema = z.enum(["admin", "member", "viewer"]);
export type MemberRole = z.infer<typeof memberRoleSchema>;

/** Which onboarding doc an answer is: the project's own, or the workspace one. */
export const onboardingScopeSchema = z.enum(["project", "workspace"]);
export type OnboardingScope = z.infer<typeof onboardingScopeSchema>;

/**
 * One onboarding choice as settings shows it (`GET /api/onboarding/workspace`,
 * `GET /api/projects/{id}/onboarding`). `doc` is null when nothing is chosen. `excludedRoles` lists
 * the roles that will be shown the doc but include at least one person its audience leaves out
 * (workspace: every role in the workspace; project: the effective roles on that project). It is a
 * warning only; the choice stands.
 */
export const onboardingSettingSchema = z.object({
  scope: onboardingScopeSchema,
  /** Set for a project choice. */
  projectKey: projectKeySchema.nullable(),
  doc: z
    .object({
      id: z.uuid(),
      title: z.string(),
      /** Null for a workspace doc. */
      projectKey: projectKeySchema.nullable(),
    })
    .nullable(),
  excludedRoles: z.array(memberRoleSchema),
  setAt: serverTimestampSchema.nullable(),
});
export type OnboardingSetting = z.infer<typeof onboardingSettingSchema>;

/**
 * `PUT /api/onboarding/workspace` and `PUT /api/projects/{id}/onboarding`, Admin only. `docId: null`
 * clears the choice. A draft is refused (`onboarding_doc_draft`), and so is a doc from another
 * project (`onboarding_doc_scope`); a workspace doc may be chosen for a project. The workspace
 * choice takes a workspace doc only.
 */
export const setOnboardingRequestSchema = z.strictObject({
  docId: z.uuid().nullable(),
});
export type SetOnboardingRequest = z.infer<typeof setOnboardingRequestSchema>;

/**
 * `GET /api/onboarding` (and `?project=KEY`), for the signed-in person: the onboarding doc that
 * applies and whether they have seen it. Without a project: the workspace doc. With a project: the
 * project's doc when it has one, else the workspace doc. `doc` is the doc as this person may read
 * it, or null when none is set or they cannot read it; `scope` is null exactly when `doc` is null.
 */
export const onboardingResponseSchema = z.object({
  scope: onboardingScopeSchema.nullable(),
  doc: docViewSchema.nullable(),
  /** True when this person marked this scope's onboarding done. */
  seen: z.boolean(),
  workspaceName: z.string(),
  /** Set when asked for a project. */
  project: z.object({ key: projectKeySchema, name: z.string() }).nullable(),
});
export type OnboardingResponse = z.infer<typeof onboardingResponseSchema>;

/** `POST /api/onboarding/seen`: marks one scope's onboarding done for the signed-in person. */
export const markOnboardingSeenRequestSchema = z.discriminatedUnion("scope", [
  z.strictObject({ scope: z.literal("workspace") }),
  z.strictObject({ scope: z.literal("project"), project: projectKeySchema }),
]);
export type MarkOnboardingSeenRequest = z.infer<typeof markOnboardingSeenRequestSchema>;

/**
 * `GET /api/link/onboarding?project=KEY`, for an agent token: the doc `knowns team link` hands the
 * agent as first context. The project's doc when it has one, else the workspace doc; null (and
 * `scope` null) when none is set, when its ai_access is deny, or when the token's owner cannot
 * read it. A `metadata_only` doc comes back as metadata.
 */
export const linkOnboardingResponseSchema = z.object({
  doc: docViewSchema.nullable(),
  scope: onboardingScopeSchema.nullable(),
});
export type LinkOnboardingResponse = z.infer<typeof linkOnboardingResponseSchema>;

/** What a `project.added` notification carries: the project and the role the person was given. */
export const projectAddedNoticeSchema = z.object({
  projectId: z.uuid(),
  projectKey: projectKeySchema,
  role: memberRoleSchema,
});
export type ProjectAddedNotice = z.infer<typeof projectAddedNoticeSchema>;
