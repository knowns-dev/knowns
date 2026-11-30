// Vendored from knowns-team packages/contract/src/projects.ts at commit b25466c (contract 0.9.0).
// Do not edit. Run `bun scripts/sync-team-contract.ts` from cli/ to update it.
import { z } from "zod";
import { projectKeySchema, serverTimestampSchema } from "./issues.ts";
import { memberRoleSchema } from "./onboarding.ts";

/**
 * Projects. A project is open (every workspace member may read it, as their role allows) or
 * private. A private project, and everything in it, is visible only to workspace Admins, to
 * members given an explicit role on it (that role still only narrows their workspace role), and
 * to agent tokens whose owner qualifies. To anyone else it does not exist: 404, never 403, and it
 * is left out of every list, count, total, search, notification, graph and Live answer.
 */

/** One project as `GET /api/projects` lists it. */
export const projectSchema = z.object({
  id: z.uuid(),
  workspaceId: z.uuid(),
  key: projectKeySchema,
  name: z.string(),
  description: z.string(),
  /** True for a private project: only Admins and members with a role on it see it. */
  private: z.boolean(),
  createdBy: z.string(),
  createdAt: serverTimestampSchema,
  updatedAt: serverTimestampSchema,
});
export type Project = z.infer<typeof projectSchema>;

/** `GET /api/projects`: the projects the caller may read, by key. */
export const projectListResponseSchema = z.object({ projects: z.array(projectSchema) });
export type ProjectListResponse = z.infer<typeof projectListResponseSchema>;

/** `GET /api/projects/{id}` and `GET /api/projects/by-key/{key}`. */
export const projectResponseSchema = z.object({
  project: projectSchema,
  /** The caller's role here: the workspace role, narrowed by a project role if one is set. */
  effectiveRole: memberRoleSchema,
});
export type ProjectResponse = z.infer<typeof projectResponseSchema>;

/**
 * `POST /api/projects`. `private` defaults to false; only an Admin may create a private project
 * (403 otherwise).
 */
export const createProjectRequestSchema = z.object({
  key: z.string(),
  name: z.string(),
  description: z.string().optional(),
  private: z.boolean().optional(),
});
export type CreateProjectRequest = z.infer<typeof createProjectRequestSchema>;

/**
 * `PATCH /api/projects/{id}`: at least one field. Changing `private` is Admin only (403
 * otherwise) and takes effect on the next request: members without a role on the project stop
 * seeing it, and their notifications about it stop showing.
 */
export const updateProjectRequestSchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  private: z.boolean().optional(),
});
export type UpdateProjectRequest = z.infer<typeof updateProjectRequestSchema>;
