import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
const status = document.querySelector("#oauthStatus");
const errorBox = document.querySelector("#oauthError");
const back = document.querySelector("#back");

async function finish() {
  const configResponse = await fetch("/api/auth/config", { cache: "no-store" });
  const config = await configResponse.json();
  if (!configResponse.ok) throw new Error(config.error || "Google sign-in is not configured.");
  const supabase = createClient(config.supabaseUrl, config.anonKey, { auth: { flowType: "pkce", persistSession: true, autoRefreshToken: false, detectSessionInUrl: false } });
  const code = new URL(location.href).searchParams.get("code");
  if (!code) throw new Error("Google did not return an authorization code. Please try again.");
  const { data, error } = await supabase.auth.exchangeCodeForSession(code);
  if (error) throw error;
  const token = data.session?.access_token;
  if (!token) throw new Error("Google session was not created. Please try again.");
  const response = await fetch("/api/auth/google/session", { method: "POST", headers: { "content-type": "application/json" }, credentials: "same-origin", body: JSON.stringify({ access_token: token, business: sessionStorage.getItem("clb_google_business") || "" }) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Could not create your Colombus session.");
  sessionStorage.removeItem("clb_google_business");
  location.replace("/dashboard");
}

finish().catch((e) => { status.textContent = "We couldn't complete Google sign-in."; errorBox.textContent = e.message || "Please try again."; back.hidden = false; });
