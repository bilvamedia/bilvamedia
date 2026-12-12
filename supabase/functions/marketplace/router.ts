import { MarketplaceError } from "../../../marketplace/domain/errors.ts";
import { z } from "npm:zod@3.25.76";
import { corsHeaders, errorResponse, json, readJson, withRequestContext } from "./_shared/http.ts";
import { getActor } from "./_shared/auth.ts";
import { transactionalMutation } from "./_shared/mutations.ts";
import { enforceRateLimit } from "./_shared/rate-limit.ts";
import {
  accessDecide, accessList, accessRequest, invitationAccept, invitationCreate,
  invitationRevoke, invitationStatus,
} from "./invitations.ts";
import {
  profileGet, profileMe, profilePublish, profileUpsert, taxonomyList,
  verificationCreate, verificationStatus,
} from "./profiles.ts";
import {
  portfolioAdd, portfolioModerate, portfolioRemove, portfolioReorder, signDownload, signPreviews, signUpload, verificationAttach,
} from "./media.ts";
import {
  briefCreate, briefGet, briefInvite, briefList, briefProviders, portfolioList, profileList,
} from "./briefs.ts";
import { messageList, messageSend } from "./messages.ts";
import { requestCreate, requestGet, requestList, requestTransition } from "./requests.ts";
import {
  agreementAmend, agreementGet, agreementSign, requestComplete,
  submissionCreate, submissionList, submissionReplace,
} from "./agreements.ts";
import {
  blockWrite, reportCreate, reviewCorrectionRequest, reviewCreate, reviewList, reviewMine,
} from "./trust.ts";
import {
  deletionCancel, deletionRequest, exportDownload, exportRequest, exportStatus, privacySession,
} from "./privacy.ts";
import {
  contentTakedown, disputeResolve, jobEnqueue, jobRequeue, messageGrant, messageGrantRevoke,
  portfolioDecide, queueList, reportResolve, reviewCorrectionDecide, statsRead, userSuspend,
  verificationDecide, verificationReset,
} from "./admin.ts";

export async function handleMarketplace(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request) });
  return withRequestContext(request, async () => {
    try {
      const action = new URL(request.url).searchParams.get("action") ?? "health";
      if (action === "health") return json({ ok: true, service: "takeok-marketplace" }, 200, request);
      if (action === "session") {
        const actor = await getActor(request);
        return json({ ok: true, user: actor }, 200, request);
      }
      if (action === "account.attestAdult") {
        // Attested through the RPC so the timestamp and policy version are server-owned; auth
        // user_metadata is user-editable and can never grant marketplace access.
        const actor = await getActor(request);
        const body = await readJson(request, z.object({ accepted: z.literal(true), policyVersion: z.literal("2026-11-26") }));
        await enforceRateLimit(request, actor.id, "account.attestAdult", 10, 3600);
        const result = await transactionalMutation(request, actor.id, "marketplace_account_attest_adult", body);
        return json(result.body, result.status, request);
      }
      if (action === "access.request") return await accessRequest(request);
      if (action === "access.list") return await accessList(request);
      if (action === "access.decide") return await accessDecide(request);
      if (action === "invitation.create") return await invitationCreate(request);
      if (action === "invitation.accept") return await invitationAccept(request);
      if (action === "invitation.status") return await invitationStatus(request);
      if (action === "invitation.revoke") return await invitationRevoke(request);
      if (action === "taxonomy.list") return await taxonomyList(request);
      if (action === "profile.upsert") return await profileUpsert(request);
      if (action === "profile.me") return await profileMe(request);
      if (action === "profile.get") return await profileGet(request);
      if (action === "profile.publish") return await profilePublish(request);
      if (action === "verification.create") return await verificationCreate(request);
      if (action === "verification.status") return await verificationStatus(request);
      if (action === "media.signUpload") return await signUpload(request);
      if (action === "media.signDownload") return await signDownload(request);
      if (action === "media.signPreviews") return await signPreviews(request);
      if (action === "portfolio.add") return await portfolioAdd(request);
      if (action === "portfolio.remove") return await portfolioRemove(request);
      if (action === "portfolio.reorder") return await portfolioReorder(request);
      if (action === "verification.attach") return await verificationAttach(request);
      if (action === "portfolio.moderate") return await portfolioModerate(request);
      if (action === "brief.create") return await briefCreate(request);
      if (action === "brief.invite") return await briefInvite(request);
      if (action === "brief.list") return await briefList(request);
      if (action === "brief.get") return await briefGet(request);
      if (action === "brief.providers") return await briefProviders(request);
      if (action === "profile.list") return await profileList(request);
      if (action === "portfolio.list") return await portfolioList(request);
      if (action === "request.create") return await requestCreate(request);
      if (action === "request.list") return await requestList(request);
      if (action === "request.get") return await requestGet(request);
      if (action === "request.transition") return await requestTransition(request);
      if (action === "message.list") return await messageList(request);
      if (action === "message.send") return await messageSend(request);
      if (action === "agreement.get") return await agreementGet(request);
      if (action === "agreement.sign") return await agreementSign(request);
      if (action === "agreement.amend") return await agreementAmend(request);
      if (action === "submission.create") return await submissionCreate(request);
      if (action === "submission.replace") return await submissionReplace(request);
      if (action === "submission.list") return await submissionList(request);
      if (action === "request.complete") return await requestComplete(request);
      if (action === "review.create") return await reviewCreate(request);
      if (action === "review.mine") return await reviewMine(request);
      if (action === "review.list") return await reviewList(request);
      if (action === "review.correctionRequest") return await reviewCorrectionRequest(request);
      if (action === "report.create") return await reportCreate(request);
      if (action === "block.create") return await blockWrite(request, "create");
      if (action === "block.remove") return await blockWrite(request, "remove");
      // Privacy actions answer even a locked or pending-deletion account, so they authenticate
      // through getPrivacyActor rather than getActor and never pass through requireVerified.
      if (action === "privacy.session") return await privacySession(request);
      if (action === "privacy.exportRequest") return await exportRequest(request);
      if (action === "privacy.exportStatus") return await exportStatus(request);
      if (action === "privacy.exportDownload") return await exportDownload(request);
      if (action === "privacy.deletionRequest") return await deletionRequest(request);
      if (action === "privacy.deletionCancel") return await deletionCancel(request);
      // Moderation queue actions. The actor is resolved from the session inside each
      // handler and passed to the atomic RPC as p_actor; no route reads it from the body.
      if (action === "admin.queue.list") return await queueList(request);
      if (action === "admin.stats") return await statsRead(request);
      if (action === "admin.verification.decide") return await verificationDecide(request);
      if (action === "admin.verification.reset") return await verificationReset(request);
      if (action === "admin.portfolio.decide") return await portfolioDecide(request);
      if (action === "admin.report.resolve") return await reportResolve(request);
      if (action === "admin.dispute.resolve") return await disputeResolve(request);
      if (action === "admin.correction.decide") return await reviewCorrectionDecide(request);
      if (action === "admin.content.takedown") return await contentTakedown(request);
      if (action === "admin.message.grant") return await messageGrant(request);
      if (action === "admin.message.grantRevoke") return await messageGrantRevoke(request);
      if (action === "admin.user.suspend") return await userSuspend(request);
      if (action === "admin.job.enqueue") return await jobEnqueue(request);
      if (action === "admin.job.requeue") return await jobRequeue(request);
      throw new MarketplaceError(400, "unknown_action", "Unknown marketplace action");
    } catch (error) {
      return errorResponse(error, request);
    }
  });
}
