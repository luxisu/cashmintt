# Cashmint

A real get-paid-to site: accounts, balances, offer walls with postbacks, referrals and hand-approved cash outs.
Runs as a **Cloudflare Worker**: `worker.js` sends `/api/*` to the server code in `src/api.js` and serves everything
else from `public/`. Data lives in a **D1** database. All settings are in `wrangler.toml`.
Every push to `main` deploys automatically.

## Setup
- **Database:** the D1 database `cashmint` is connected in `wrangler.toml` (binding `DB`). Tables are created on the first visit.
- **Admin:** emails in `ADMIN_EMAILS` (in `wrangler.toml`) get the Admin panel after they sign up.
- **Google secret:** Cloudflare → Workers & Pages → `cashmintt` → **Settings → Variables and Secrets → Add**, type **Secret**,
  name `GOOGLE_CLIENT_SECRET`. Secrets set there are kept across deploys.

## Google sign-in (optional)
1. Go to console.cloud.google.com → create a project (e.g. "Cashmint").
2. **APIs & Services → OAuth consent screen**: choose External, fill in the app name, support email and your domain, then publish the app.
3. **APIs & Services → Credentials → Create credentials → OAuth client ID → Web application.**
   Under *Authorized redirect URIs* add `https://YOUR-DOMAIN/api/auth/google/callback`
   (and your `workers.dev` address with the same path, if you also use that).
4. Put the **Client ID** in `wrangler.toml` under `[vars]` as `GOOGLE_CLIENT_ID`.
5. Add the **Client secret** as the Secret described above. Never put the secret in this repository.
6. Redeploy. The "Continue with Google" button appears once both are set.

## Fraud protection
- **Linked accounts:** every sign-up and login records the network (IP), country and a browser ID. The cash out queue flags
  members who share a payout address, a browser/device or a network with other accounts, accounts linked to banned ones,
  country changes and brand-new accounts. **Details** shows linked accounts and login history, with one-click bans.
- **Cash out rules (Admin → Settings):** wait time for new accounts (default 1 day), cash outs per day (default 2),
  blocking payout addresses already used by another account (on), blocking temporary email services (on).
  Wait times are set in days (0.5 = 12 hours).
- **Postback IPs:** each offer wall can be limited to the IPs its postbacks come from (Admin → Offer walls → Edit).
- **Bot check (Cloudflare Turnstile, optional):** Cloudflare dashboard → **Turnstile → Add widget**, add your domain, mode
  *Managed*. Put the **site key** in `wrangler.toml` as `TURNSTILE_SITE_KEY`, and add the **secret key** as a Secret named
  `TURNSTILE_SECRET` (Settings → Variables and Secrets). The check appears on sign-up and log-in once both are set.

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

## Partner-grade fraud protection

All switchable in **Admin → Settings**:

- **VPN / proxy / data-center / Tor / iCloud Private Relay blocking** for opening offers, opening offer walls and cashing out. Detection uses Cloudflare's network data for each visitor (no extra service needed). For even better detection, create a free key at proxycheck.io and add it in Cloudflare as an encrypted secret named `PROXYCHECK_KEY`.
- **Country lock**: offers and cash outs only from the country a member signed up in (trusted members are exempt).
- **One account per device**: sign-ups are refused from a browser that already has an account. This applies to admin devices too, so turn it off briefly in Settings to make test accounts.
- **One sign-up per home network** every 30 days (IPv6 is grouped by /64). Both numbers are adjustable.
- **Device fingerprinting**: a browser-independent fingerprint (screen, graphics chip, fonts, time zone…) survives private mode and switching browsers. Accounts sharing a fingerprint *and* a network, a browser, or a payout address are linked.
- **Alt accounts are blocked**: the newer linked account can't open offers or cash out and sees a "Linked account" banner. **Allow this account** in its member details lifts it.
- **Auto-freeze withdrawals** on strong signs: sharing a device or payout address with another account, 3+ VPN attempts in 7 days, 3+ different-country attempts in 30 days, 2+ partner reversals in 30 days, or earning more than the fast-earnings limit in the first 24 hours.
- **Rewards without a click** (a postback for someone who never opened that wall on Cashmint) are logged as a fraud signal.
- Every signal is listed under **Fraud signals** in a member's details; members with recent signals get a red "risk" tag in the list.
- Offer walls without an IP allowlist or signing secret show an **Unprotected** warning.

## Automatic crypto payment detection

Every 2 minutes (Cloudflare cron trigger in `wrangler.toml`), the site looks at waiting Bitcoin, Litecoin, Ethereum, USDT (ERC-20) and Solana cash outs and checks the member's address on public block explorers (mempool.space, litecoinspace.org, Blockscout, Solana RPC; prices from CoinGecko). When it finds a payment made after the request whose USD value is within the tolerance (default 10%), it marks the cash out paid, saves the transaction link and notifies the member. Each transaction can only pay one cash out. In **Admin → Settings** you can turn it off, change the tolerance, and set your own ETH/USDT and Solana sending addresses so only payments from you count (recommended). **Admin → Cash outs → Check now** runs it immediately.
