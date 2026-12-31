import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const button = document.querySelector("#googleBtn");
const error = document.querySelector("#googleErr");
let client;

async function init() {
  const r = await fetch("/api/auth/config", { cache: "no-store" });
  const config = await r.json();
  if (!r.ok) throw new Error(config.error || "Google sign-in is not configured.");
  client = createClient(config.supabaseUrl, config.anonKey, { auth: { flowType: "pkce", persistSession: true, autoRefreshToken: false, detectSessionInUrl: true } });
}

button?.addEventListener("click", async () => {
  button.disabled = true;
  error.textContent = "";
  try {
    if (!client) await init();
    const signup = document.querySelector('#tabUp')?.getAttribute("aria-selected") === "true";
    const business = document.querySelector("#aBiz")?.value.trim() || "";
    if (signup && !business) throw new Error("Enter your business name first.");
    sessionStorage.setItem("clb_google_business", signup ? business : "");
    const { error: oauthError } = await client.auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo: `${location.origin}/oauth-callback`, queryParams: { prompt: "select_account" } },
    });
    if (oauthError) throw oauthError;
  } catch (e) {
    error.textContent = e.message || "Google sign-in failed. Please try again.";
    button.disabled = false;
  }
});

init().catch((e) => { if (button) button.disabled = true; if (error) error.textContent = e.message; });
