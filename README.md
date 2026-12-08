# Cashmint

A real get-paid-to site: accounts, balances, offer walls with postbacks, referrals and hand-approved cash outs.
Runs on **Cloudflare Pages** (the `public/` folder) with **Pages Functions** (`functions/api`) and a **D1** database.
Every push to `main` deploys automatically.

## One-time setup (about 5 minutes)

1. **Create the database.** Cloudflare dashboard → **Storage & Databases → D1 SQL Database → Create**. Name it `cashmint`.
2. **Connect it to the site.** **Workers & Pages →** your `cashmintt` project **→ Settings → Bindings → Add → D1 database**.
   Variable name: `DB` (exactly). Database: `cashmint`. Save.
3. **Make yourself admin.** Same project **→ Settings → Variables and Secrets → Add**.
   Name: `ADMIN_EMAILS`. Value: the email you'll sign up with (several? separate with commas). Save.
4. **Redeploy.** **Deployments →** newest deployment **→ ⋯ → Retry deployment**. Bindings only apply to new deployments.
5. Open your site, **sign up with that email**, and you'll see **Admin** in the menu.

Build settings stay as they are: framework **None**, build command empty, output directory `public`.
The database tables are created automatically on the first visit.

## Google sign-in (optional)
1. Go to console.cloud.google.com → create a project (e.g. "Cashmint").
2. **APIs & Services → OAuth consent screen**: choose External, fill in the app name, support email and your domain, then publish the app.
3. **APIs & Services → Credentials → Create credentials → OAuth client ID → Web application.**
   Under *Authorized redirect URIs* add `https://YOUR-DOMAIN/api/auth/google/callback`
   (and `https://cashmintt.pages.dev/api/auth/google/callback` if you also use that address).
4. Put the **Client ID** in `wrangler.toml` under `[vars]` as `GOOGLE_CLIENT_ID`.
5. Add the **Client secret** in Cloudflare → your project → **Settings → Variables and Secrets → Add**, type **Secret**,
   name `GOOGLE_CLIENT_SECRET`. Never put the secret in this repository.
6. Redeploy. The "Continue with Google" button appears once both are set.

## Adding an offer wall
Apply as a publisher with offer wall companies (for example BitLabs, CPX Research, AdGate, Lootably, Torox).
Once approved:
1. **Admin → Offer walls → Add offer wall.** Paste the wall link they give you and put `{uid}` where the user ID goes.
2. Set the currency value: what one unit of the wall's reward is worth in dollars
   (rewards in cents → `0.01`; "1000 coins = $1" → `0.001`).
3. Copy the **postback URL** shown for the wall into the company's dashboard, and replace the `{…}` parts with
   their own macro names (user ID, transaction ID, reward amount, status).
4. Every postback is logged under **Admin → Postback log**, including rejected ones.

Rewards are credited once per transaction ID. A postback with a status like `reversed`/`chargeback` or a negative
amount takes the reward (and any referral commission) back.

## Paying members
**Admin → Cash outs** lists waiting requests with the member, their earnings, and a warning if other accounts signed
up from the same network. Copy the address or open the QR code to pay from your wallet, then **Mark as paid**.
**Reject** returns the money to the member's balance.

## Settings (Admin → Settings)
Minimum cash out, referral share, daily bonus, welcome bonus, reward hold time (helps with chargebacks),
sign-up limit per network, and which payout methods are offered.

## Not included yet
- Email verification and password reset emails (members who forget their password email support).
- Automatic payouts. Payments are sent by you.

QR codes use the MIT-licensed encoder by Kazuhiko Arase (`public/qr.js`).
