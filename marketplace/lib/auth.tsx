import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { marketplaceConfig } from "../config";
import { supabase } from "./supabase";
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
    const { data } = await supabase.auth.getSession();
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
    const { data: listener } = supabase.auth.onAuthStateChange((_event, session) => {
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
    sendOtp: async (email) => { await supabase.auth.signInWithOtp({ email, options: { emailRedirectTo: `${marketplaceConfig.siteUrl}/talent/auth` } }); },
    verifyOtp: async (email, token) => { await supabase.auth.verifyOtp({ email, token, type: "email" }); },
    attestAdult: async () => { await marketplaceApi("account.attestAdult", { method: "POST", body: { accepted: true, policyVersion: "2026-11-26" }, idempotencyKey: crypto.randomUUID() }); await refresh(); },
    signOut: async () => { await supabase.auth.signOut(); setUser(null); },
    refresh,
  }), [user, loading]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error("useAuth must be used inside AuthProvider");
  return value;
}
