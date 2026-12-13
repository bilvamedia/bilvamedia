import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { hrefFor } from "@/lib/router";
import { marketplaceConfig } from "../config";
import { getSupabase } from "./supabase";
import { ApiError, marketplaceApi } from "./api";
import type { SessionUser } from "../types";

type AuthValue = {
  user: SessionUser | null;
  loading: boolean;
  sendOtp: (email: string) => Promise<void>;
  verifyOtp: (email: string, token: string) => Promise<void>;
  attestAdult: () => Promise<void>;
  signOut: () => Promise<void>;
  refresh: () => Promise<void>;
};

const AuthContext = createContext<AuthValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<SessionUser | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = async () => {
    const { data } = await getSupabase().auth.getSession();
    if (!data.session) {
      setUser(null);
      return;
    }
    try {
      const result = await marketplaceApi<{ user: SessionUser }>("session");
      setUser(result.user);
    } catch (cause) {
      if (!(cause instanceof ApiError) || !["account_unavailable", "account_suspended"].includes(cause.code)) throw cause;
      setUser(null);
    }
  };

  useEffect(() => {
    let active = true;
    refresh().finally(() => { if (active) setLoading(false); });
    const { data: listener } = getSupabase().auth.onAuthStateChange((_event, session) => {
      if (!session) setUser(null);
      else refresh();
    });
    return () => {
      active = false;
      listener.subscription.unsubscribe();
    };
  }, []);

  const value = useMemo<AuthValue>(() => ({
    user,
    loading,
    // supabase-js reports a failed OTP send or verify as { error } rather than throwing, so the
    // wrapper has to convert it: otherwise the caller's success branch runs and the sign-in page
    // promises "Check your email" for a code the provider never sent.
    sendOtp: async (email) => {
      // The magic-link target is an absolute url, so it has to be built the same way the router
      // prints hrefs or it lands on a doubled /talent path on the portal's own host.
      const { error } = await getSupabase().auth.signInWithOtp({ email, options: { emailRedirectTo: `${marketplaceConfig.siteUrl}${hrefFor("/talent/auth")}` } });
      if (error) throw new ApiError(400, "otp_send_failed", error.message || "The code could not be sent. Try again in a minute.");
    },
    verifyOtp: async (email, token) => {
      const { error } = await getSupabase().auth.verifyOtp({ email, token, type: "email" });
      if (error) throw new ApiError(400, "otp_verify_failed", error.message || "That code was not accepted. Request a new one.");
    },
    attestAdult: async () => { await marketplaceApi("account.attestAdult", { method: "POST", body: { accepted: true, policyVersion: "2026-11-26" }, idempotencyKey: crypto.randomUUID() }); await refresh(); },
    signOut: async () => { await getSupabase().auth.signOut(); setUser(null); },
    refresh,
  }), [user, loading]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error("useAuth must be used inside AuthProvider");
  return value;
}
