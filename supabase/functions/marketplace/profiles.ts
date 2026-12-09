import { z } from "npm:zod@3.25.76";
import { MarketplaceError } from "../../../marketplace/domain/errors.ts";
import { toTalentProfile, toVerificationCase } from "../../../marketplace/domain/mappers.ts";
import { profileInputSchema } from "../../../marketplace/schemas.ts";
import { getActor, requireCurated, requireVerified } from "./_shared/auth.ts";
import { userDb } from "./_shared/db.ts";
import { json, readJson } from "./_shared/http.ts";
import { transactionalMutation } from "./_shared/mutations.ts";
import { enforceRateLimit } from "./_shared/rate-limit.ts";
import { identityEnabled } from "./media.ts";

function readFailure(): never {
  throw new MarketplaceError(500, "database_error", "The request could not be completed");
}

async function profileWithAssociations(db: ReturnType<typeof userDb>, profile: Record<string, unknown>) {
  const [{ data: roles, error: roleError }, { data: skills, error: skillError }] = await Promise.all([
    db.from("profile_roles").select("role_id").eq("profile_id", String(profile.id)).order("role_id"),
    db.from("profile_skills").select("skill_id").eq("profile_id", String(profile.id)).order("skill_id"),
  ]);
  if (roleError || skillError) readFailure();
  return {
    ...toTalentProfile(profile),
    roles: roles?.map((row) => row.role_id) ?? [],
    skills: skills?.map((row) => row.skill_id) ?? [],
  };
}

export async function taxonomyList(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireCurated(actor);
  const db = userDb(request);
  const [{ data: roles, error: roleError }, { data: skills, error: skillError }] = await Promise.all([
    db.from("roles").select("id,label,description").eq("active", true).order("label").order("id"),
    db.from("skills").select("id,role_id,label").eq("active", true).order("label").order("id"),
  ]);
  if (roleError || skillError) readFailure();
  return json({
    ok: true,
    roles: roles ?? [],
    skills: skills?.map((row) => ({ id: row.id, roleId: row.role_id, label: row.label })) ?? [],
  }, 200, request);
}

export async function profileUpsert(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireCurated(actor);
  const input = await readJson(request, profileInputSchema);
  await enforceRateLimit(request, actor.id, "profile.upsert", 30, 3600);
  const result = await transactionalMutation(request, actor.id, "marketplace_profile_upsert", input);
  const profile = toTalentProfile(result.body.profile as Record<string, unknown>);
  return json({ ...result.body, profile }, result.status, request);
}

export async function profileGet(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireCurated(actor);
  const profileId = z.string().uuid().safeParse(new URL(request.url).searchParams.get("profile_id") ?? "");
  if (!profileId.success) throw new MarketplaceError(422, "profile_id_required", "profile_id must be a valid UUID");
  const db = userDb(request);
  const { data: profile, error } = await db.from("talent_profiles").select("*").eq("id", profileId.data).maybeSingle();
  if (error) readFailure();
  if (!profile) {
    requireVerified(actor);
    throw new MarketplaceError(404, "profile_not_found", "Profile not found");
  }
  if (profile.user_id !== actor.id) requireVerified(actor);
  return json({ ok: true, profile: await profileWithAssociations(db, profile) }, 200, request);
}

export async function profileMe(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireCurated(actor);
  const db = userDb(request);
  const { data: profile, error } = await db.from("talent_profiles").select("*").eq("user_id", actor.id).maybeSingle();
  if (error) readFailure();
  return json({ ok: true, profile: profile ? await profileWithAssociations(db, profile) : null }, 200, request);
}

export async function profilePublish(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const input = await readJson(request, z.object({ profileId: z.string().uuid() }).strict());
  await enforceRateLimit(request, actor.id, "profile.publish", 10, 3600);
  const result = await transactionalMutation(request, actor.id, "marketplace_profile_publish", input);
  return json({ ...result.body, profile: toTalentProfile(result.body.profile as Record<string, unknown>) }, result.status, request);
}

export async function verificationCreate(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireCurated(actor);
  const input = await readJson(request, z.object({}).strict());
  await enforceRateLimit(request, actor.id, "verification.create", 5, 3600);
  const result = await transactionalMutation(request, actor.id, "marketplace_verification_create", input);
  return json({ ...result.body, verification: toVerificationCase(result.body.verification as Record<string, unknown>) }, result.status, request);
}

export async function verificationStatus(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireCurated(actor);
  const { data, error } = await userDb(request).from("verification_cases").select("*").eq("user_id", actor.id).maybeSingle();
  if (error) readFailure();
  return json({ ok: true, verification: data ? toVerificationCase(data) : null, identityEvidence: identityEnabled() }, 200, request);
}
