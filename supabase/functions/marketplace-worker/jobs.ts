import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

export type Job = {
  id: number;
  type: string;
  payload: Record<string, unknown>;
  attempts: number;
  dedupe_key: string | null;
};

// Every transition is bound to the token that claimed the row, so a worker whose lock
// has been recovered as stale can neither complete nor fail the job somebody else now
// owns. A claim helper that dropped the token would make that impossible.
export async function claimJobWithToken(db: SupabaseClient, token: string): Promise<Job | null> {
  const { data, error } = await db.rpc("claim_marketplace_job", { p_token: token });
  if (error) throw error;
  const row = data as Partial<Job> | null;
  // A function returning a composite type reports an empty queue as an all-null object rather than
  // JSON null, so a missing id means "nothing to claim" and must not be read as a malformed job.
  if (row && (row.id === null || row.id === undefined)) return null;
  const job = (row ?? null) as Job | null;
  // A bigint job id beyond Number.MAX_SAFE_INTEGER would silently alias to another row
  // when echoed back through an RPC argument, so it is refused before any call.
  if (job && (!Number.isSafeInteger(job.id) || job.id <= 0)) throw new Error("invalid_job_id");
  return job;
}

export async function completeJob(db: SupabaseClient, id: number, token: string): Promise<void> {
  const { data, error } = await db.rpc("complete_marketplace_job", { p_id: id, p_token: token });
  if (error) throw error;
  if (data !== true) throw new Error("lock_lost");
}

export async function deferJob(db: SupabaseClient, id: number, token: string, availableAt: string): Promise<void> {
  const { data, error } = await db.rpc("defer_marketplace_job", { p_id: id, p_token: token, p_available_at: availableAt });
  if (error) throw error;
  if (data !== true) throw new Error("lock_lost");
}

export async function failJob(db: SupabaseClient, id: number, token: string, errorType: string): Promise<void> {
  const { data, error } = await db.rpc("fail_marketplace_job", { p_id: id, p_token: token, p_error_type: errorType });
  if (error) throw error;
  if (data !== true) throw new Error("lock_lost");
}
