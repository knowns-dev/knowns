// Vendored from knowns-team packages/contract/src/actors.ts at commit b25466c (contract 0.9.0).
// Do not edit. Run `bun scripts/sync-team-contract.ts` from cli/ to update it.
import { z } from "zod";

/**
 * Actors appear in Team responses, so these objects ignore unknown fields (Team may add some).
 *
 * A person: the only kind of actor that may complete or reopen an issue (D4). */
export const humanActorSchema = z.object({
  kind: z.literal("human"),
  memberId: z.string().min(1),
  name: z.string().min(1),
});
export type HumanActor = z.infer<typeof humanActorSchema>;

/** The member an agent token was issued under (D6). */
export const agentOwnerSchema = z.object({
  memberId: z.string().min(1),
  name: z.string().min(1),
});
export type AgentOwner = z.infer<typeof agentOwnerSchema>;

/** A machine token acting under one person's account, shown as "<agent> of <owner>" (D6, FR-5). */
export const agentActorSchema = z.object({
  kind: z.literal("agent"),
  agentName: z.string().min(1),
  owner: agentOwnerSchema,
});
export type AgentActor = z.infer<typeof agentActorSchema>;

export const actorSchema = z.discriminatedUnion("kind", [humanActorSchema, agentActorSchema]);
export type Actor = z.infer<typeof actorSchema>;
export type ActorKind = Actor["kind"];

/** The one display rule for actors: a human is their name, an agent is "<agent> of <owner>". */
export function displayActor(actor: Actor): string {
  return actor.kind === "agent" ? `${actor.agentName} of ${actor.owner.name}` : actor.name;
}
