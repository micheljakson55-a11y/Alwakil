# WhatsApp + Telegram connectors — owner setup (official, dormant)

Both foundations are deployed and **dormant**: status shows "after
owner setup", webhooks return 503, and Fteen never claims it can read
or send messages until you finish this. Official APIs only — no
unofficial WhatsApp Web automation (ban risk, against Meta policy).
Enter every secret directly in Cloudflare as type **Secret** (not
Text), never in chat. Sending always additionally needs the user's
explicit approval in Fteen; webhooks never auto-reply.

## Telegram (Bot API) — free, minutes

1. In Telegram, talk to **@BotFather** → `/newbot` → name it Fteen →
   copy the bot token.
2. Invent a long random webhook secret (e.g. 32+ characters).
3. Cloudflare Pages → alwakil → Settings → Variables and secrets
   (Production), add individually as **Secret**:
   - `TELEGRAM_BOT_TOKEN`
   - `TELEGRAM_WEBHOOK_SECRET`
4. Redeploy, then register the webhook once (from your own terminal,
   token stays with you):
   `https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://alwakil.pages.dev/api/connectors/telegram&secret_token=<SECRET>`
5. Verify `/api/config` shows `connectors.telegram.enabled: true`.

## WhatsApp (Meta Cloud API) — needs a Meta app + number

1. developers.facebook.com → create an app → add **WhatsApp**.
2. WhatsApp → API Setup: note the **Phone number ID**; create a
   permanent access token via a System User with
   `whatsapp_business_messaging` (temporary tokens expire in 24h).
3. App settings → Basic: copy the **App secret**.
4. Invent a long random verify token.
5. Cloudflare (Production, **Secret**, one by one):
   - `WHATSAPP_ACCESS_TOKEN`
   - `WHATSAPP_PHONE_NUMBER_ID`
   - `WHATSAPP_VERIFY_TOKEN`
   - `WHATSAPP_APP_SECRET`
6. Redeploy. In the Meta app → WhatsApp → Configuration → Webhook:
   callback `https://alwakil.pages.dev/api/connectors/whatsapp`,
   verify token = the one above; subscribe to `messages`.
7. Verify `/api/config` shows `connectors.whatsapp.enabled: true`.

Notes: WhatsApp Business messaging has Meta pricing/templating rules
outside the 24-hour customer window; a personal number cannot be
used as-is — plan a dedicated number. Until configured, both rows in
Profile → Connected apps stay honestly dormant.
