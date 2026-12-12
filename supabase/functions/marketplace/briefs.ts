import { z } from "npm:zod@3.25.76";
import { MarketplaceError } from "../../../marketplace/domain/errors.ts";
import { toBrief, toPortfolioItem, toTalentProfile } from "../../../marketplace/domain/mappers.ts";
import { briefInputSchema } from "../../../marketplace/schemas.ts";
import { getActor, requireCurated, requireVerified } from "./_shared/auth.ts";
import { serviceDb, userDb } from "./_shared/db.ts";
import { json, readJson } from "./_shared/http.ts";
import { transactionalMutation } from "./_shared/mutations.ts";

const uuid = z.string().uuid();
const modes = z.enum(["skill_exchange", "barter", "paid"]);
const availability = z.enum(["available", "limited", "unavailable"]);
const boundedText = (max: number) => z.string().trim().min(1).max(max);
const taxonomyId = z.string().trim().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80);

type DatabaseError = { message?: string };

function serviceRpcFailure(error: DatabaseError): never {
  const message = error.message ?? "";
  if (message.startsWith("verification_required:")) {
    throw new MarketplaceError(403, "verification_required", "Current verified adult eligibility is required");
  }
  if (message.startsWith("brief_not_found:")) {
    throw new MarketplaceError(404, "brief_not_found", "Brief not found");
  }
  if (message.startsWith("forbidden:")) {
    throw new MarketplaceError(403, "forbidden", "This action is not available to your account");
  }
  if (message.startsWith("invalid_transition:")) {
    throw new MarketplaceError(409, "invalid_transition", "This action is not valid for the current status");
  }
  if (message.startsWith("invalid_submission:")) {
    throw new MarketplaceError(422, "invalid_submission", "The submission does not meet the agreement");
  }
  throw new MarketplaceError(500, "database_error", "The request could not be completed");
}

function validatedParams(request: Request, allowed: string[]) {
  const params = new URL(request.url).searchParams;
  const seen = new Set<string>();
  for (const key of params.keys()) {
    if (!allowed.includes(key) || seen.has(key)) {
      throw new MarketplaceError(422, "validation_failed", "Query parameters are invalid or duplicated");
    }
    seen.add(key);
  }
  if (params.getAll("action").length !== 1) {
    throw new MarketplaceError(422, "validation_failed", "Exactly one action is required");
  }
  return params;
}

function requiredParam(params: URLSearchParams, name: string, schema: z.ZodTypeAny): string {
  const parsed = schema.safeParse(params.get(name) ?? "");
  if (!parsed.success) {
    throw new MarketplaceError(422, "validation_failed", `${name} is invalid`);
  }
  return parsed.data;
}

function idParam(request: Request, name: "brief_id" | "profile_id"): string {
  return requiredParam(validatedParams(request, ["action", name]), name, uuid);
}

export async function briefCreate(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const input = await readJson(request, briefInputSchema);
  const result = await transactionalMutation(request, actor.id, "marketplace_brief_create", input);
  const body = result.body as { brief: Record<string, unknown> };
  return json({ ...body, brief: toBrief(body.brief) }, result.status, request);
}

export async function briefInvite(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const input = await readJson(request, z.object({ briefId: uuid, userId: uuid }).strict());
  const result = await transactionalMutation(request, actor.id, "marketplace_brief_invite", input);
  return json(result.body, result.status, request);
}

export async function briefList(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const params = validatedParams(request, ["action", "city", "language", "role", "skill", "mode"]);
  let query = userDb(request).from("briefs").select("*")
    .eq("status", "published").order("created_at", { ascending: false }).order("id").limit(50);
  const city = params.has("city") ? requiredParam(params, "city", boundedText(100)) : null;
  const language = params.has("language") ? requiredParam(params, "language", boundedText(60)) : null;
  const role = params.has("role") ? requiredParam(params, "role", taxonomyId) : null;
  const skill = params.has("skill") ? requiredParam(params, "skill", taxonomyId) : null;
  const mode = params.has("mode") ? requiredParam(params, "mode", modes) : null;
  if (city) query = query.eq("city", city);
  if (language) query = query.contains("languages", [language]);
  if (role) query = query.contains("role_ids", [role]);
  if (skill) query = query.contains("skill_ids", [skill]);
  if (mode) query = query.eq("collaboration_mode", mode);
  const { data, error } = await query;
  if (error) throw new MarketplaceError(500, "database_error", "The request could not be completed");
  return json({ ok: true, briefs: (data ?? []).map(toBrief) }, 200, request);
}

export async function briefGet(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const id = idParam(request, "brief_id");
  const { data, error } = await userDb(request).from("briefs").select("*").eq("id", id).maybeSingle();
  if (error) throw new MarketplaceError(500, "database_error", "The request could not be completed");
  if (!data) throw new MarketplaceError(404, "brief_not_found", "Brief not found");
  return json({ ok: true, brief: toBrief(data) }, 200, request);
}

export async function briefProviders(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const briefId = idParam(request, "brief_id");
  const { data, error } = await serviceDb().rpc("marketplace_brief_providers", { p_actor: actor.id, p_brief_id: briefId });
  if (error) serviceRpcFailure(error);
  const rows = (data ?? []) as Array<{ profile: Record<string, unknown>; roles: string[]; skills: string[] }>;
  return json({
    ok: true,
    providers: rows.map(({ profile, roles, skills }) => ({
      ...toTalentProfile({ ...profile, roles, skills }),
      userId: String(profile.user_id),
    })),
  }, 200, request);
}

export async function profileList(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const params = validatedParams(request, ["action", "city", "language", "role", "skill", "mode", "availability"]);
  const city = params.has("city") ? requiredParam(params, "city", boundedText(100)) : null;
  const language = params.has("language") ? requiredParam(params, "language", boundedText(60)) : null;
  const role = params.has("role") ? requiredParam(params, "role", taxonomyId) : null;
  const skill = params.has("skill") ? requiredParam(params, "skill", taxonomyId) : null;
  const mode = params.has("mode") ? requiredParam(params, "mode", modes) : null;
  const status = params.has("availability") ? requiredParam(params, "availability", availability) : null;
  if (status === "unavailable") return json({ ok: true, profiles: [] }, 200, request);
  let select = "*,profile_roles!left(role_id),profile_skills!left(skill_id)";
  if (role) select = select.replace("profile_roles!left", "profile_roles!inner");
  if (skill) select = select.replace("profile_skills!left", "profile_skills!inner");
  let query = userDb(request).from("talent_profiles").select(select)
    .eq("visibility", "public")
    .in("availability_status", status ? [status] : ["available", "limited"])
    .order("updated_at", { ascending: false }).order("id").limit(50);
  if (city) query = query.eq("city", city);
  if (language) query = query.contains("languages", [language]);
  if (mode) query = query.contains("collaboration_modes", [mode]);
  if (role) query = query.eq("profile_roles.role_id", role);
  if (skill) query = query.eq("profile_skills.skill_id", skill);
  const { data, error } = await query;
  if (error) throw new MarketplaceError(500, "database_error", "The request could not be completed");
  const profiles = (data ?? []).map((row) => {
    const links = row as unknown as Record<string, unknown> & {
      profile_roles?: Array<{ role_id: string }>;
      profile_skills?: Array<{ skill_id: string }>;
    };
    return toTalentProfile({
      ...links,
      roles: (links.profile_roles ?? []).map((link) => link.role_id).sort(),
      skills: (links.profile_skills ?? []).map((link) => link.skill_id).sort(),
    });
  });
  // The tile shows the same still the one-sheet opens with. One RPC for the page rather than a read per
  // card, and it runs on the caller's own connection so RLS decides: a profile the viewer cannot read
  // simply comes back with no art.
  const keyArt = new Map<string, string>();
  if (profiles.length) {
    const { data: art, error: artError } = await userDb(request)
      .rpc("marketplace_profile_key_art", { p_profile_ids: profiles.map((profile) => profile.id) });
    if (!artError) {
      for (const row of (art ?? []) as Array<{ profile_id: string; storage_path: string }>) {
        keyArt.set(String(row.profile_id), row.storage_path);
      }
      for (const profile of profiles) profile.previewPath = keyArt.get(String(profile.id)) ?? null;
    }
  }
  return json({ ok: true, profiles }, 200, request);
}

export async function portfolioList(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireCurated(actor);
  const db = userDb(request);
  const profileId = idParam(request, "profile_id");
  // The owner of a listing has to see what a reviewer decided about their own work — that is the only way
  // a pending sample can be acted on before approval exists. RLS keeps this read to rows the caller may
  // already see (0006:139 own rows, 0006:147 approved rows on a visible profile), and every non-owner read
  // stays behind an approved identity.
  const { data: listed } = await db.from("talent_profiles").select("user_id").eq("id", profileId).maybeSingle();
  if (String(listed?.user_id ?? "") !== actor.id) requireVerified(actor);
  const { data, error } = await db.from("portfolio_items").select("*")
    .eq("profile_id", profileId)
    .order("sort_order", { ascending: true }).order("created_at", { ascending: true }).order("id")
    .limit(50);
  if (error) throw new MarketplaceError(500, "database_error", "The request could not be completed");
  return json({ ok: true, items: (data ?? []).map(toPortfolioItem) }, 200, request);
}
