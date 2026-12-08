# Cashmint

The Cashmint rewards site. Everything lives in `public/`; there is no build step.

## Hosting (Cloudflare Pages)
1. Cloudflare → **Workers & Pages → Create → Pages → Connect to Git** → pick `cashmintt`.
2. Framework preset: **None**. Build command: *(empty)*. Build output directory: `public`.
3. **Save and Deploy**. Every push to `main` redeploys automatically.
4. **Custom domains → Set up a domain** → enter your domain. Cloudflare adds the DNS for you.

## Note
This is still a demo: accounts and balances are saved in each visitor's browser, not on a server.
The chat only works when the page is opened on claude.ai, so it is hidden here.
