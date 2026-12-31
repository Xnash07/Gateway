# Colombus Autopay Gateway — Vercel edition

Multi-merchant UPI checkout with a Vercel Serverless Function backend and Supabase storage. Includes email/password authentication and Google OAuth sign-in/sign-up.

## 1. Supabase database

1. Open your existing Supabase project.
2. In SQL Editor, run `supabase.sql` **once**. It uses `CREATE TABLE IF NOT EXISTS` and is safe to re-run, but it does not need to be run for every deployment. Do not delete existing tables or data.
3. In Project Settings → API Keys, copy:
   - Project URL → `SUPABASE_URL`
   - Secret key (`sb_secret_...`) → `SUPABASE_SECRET_KEY` (server-only)
   - Publishable key (`sb_publishable_...`) → `SUPABASE_ANON_KEY` (public auth client key)

Never put the secret key in frontend code or commit it to GitHub.

## 2. Enable Google sign-in in Supabase

1. Create OAuth 2.0 credentials in Google Cloud Console. Choose **Web application**.
2. In Supabase → Authentication → Sign In / Providers → Google, enable Google and paste the Google Client ID and Client Secret.
3. Add this exact Supabase callback URL to the Google OAuth client's **Authorized redirect URIs**:
   `https://YOUR_PROJECT_REF.supabase.co/auth/v1/callback`
4. In Supabase → Authentication → URL Configuration, set Site URL to your production domain, for example `https://colombusapi.online`.
5. Add this Redirect URL: `https://colombusapi.online/oauth-callback`. Also add your Vercel preview URL only if you intend to test OAuth on previews.
6. Save the provider settings. Google OAuth will not work until these provider settings are complete.

## 3. Deploy to Vercel

1. Upload this folder to a **private** GitHub repository.
2. Import the repository in Vercel. Framework Preset: **Other**. Root Directory: the folder containing `vercel.json`.
3. Add these Environment Variables for **Production** (and Preview if needed):
   - `SUPABASE_URL`
   - `SUPABASE_SECRET_KEY`
   - `SUPABASE_ANON_KEY`
   - `SESSION_SECRET` — generate with `openssl rand -hex 32`; do not change it after launch because it encrypts stored Gmail credentials.
   - `BASE_URL` — exact production URL, e.g. `https://colombusapi.online` (no trailing slash).
   - `CRON_SECRET` — a separate long random value.
   - `SIGNUP_OPEN=true`
4. Redeploy after saving environment variables.
5. Set your custom domain in Vercel → Project → Settings → Domains. Update DNS at Hostinger to the records Vercel displays.

## 4. Cron endpoint

Call `https://YOUR_DOMAIN/api/cron` every minute with header `Authorization: Bearer YOUR_CRON_SECRET`. This checks pending Gmail alerts and retries failed webhooks. Use a trusted cron service or Vercel Cron on a plan that supports the required schedule.

## 5. First test

1. Open `/dashboard` and test email/password sign-up.
2. Test **Continue with Google** after completing the Google and Supabase OAuth configuration above.
3. Add your UPI ID in Settings.
4. Configure Gmail auto-verification only if you want that feature.
5. Create a low-value test payment and verify the result manually in your UPI app.

## Environment variables

| Name | Purpose |
|---|---|
| `SUPABASE_URL` | Supabase project URL |
| `SUPABASE_SECRET_KEY` | Server-only Supabase database key |
| `SUPABASE_ANON_KEY` | Supabase publishable/anon key used to verify OAuth sessions |
| `SESSION_SECRET` | Encrypts stored Gmail app passwords and protects session data |
| `BASE_URL` | Canonical deployed URL |
| `CRON_SECRET` | Protects the cron endpoint |
| `SIGNUP_OPEN` | Set `false` to close new registrations |

## Important limitations

- Payment verification is based on Gmail alerts and is not a direct bank/NPCI payment API. Delayed or changed alert emails may require manual review.
- Google sign-in requires a configured Google OAuth client and Supabase Google provider; adding Vercel environment variables alone is not sufficient.
- Do not claim production is error-free until deployment and live auth/payment tests pass.
- Keep all secrets private. If a secret key was previously shared or exposed, rotate it in Supabase and update Vercel.
