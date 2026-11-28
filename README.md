# Comment-to-DM Bot (with dashboard)

Run it, open the dashboard, follow the 5 steps on the Setup tab.

    node server.js
    # open http://localhost:3000

The first time you open it you create a dashboard password.
Settings, rules and the activity log are stored in the `data/` folder
(set DATA_DIR to move it). If you host on a service with a temporary disk,
attach a persistent disk or you will lose them on redeploy.

Meta must reach your server over public HTTPS:
- Testing from your computer: `npx localtunnel --port 3000` (or `cloudflared tunnel --url http://localhost:3000`) and open the dashboard through that URL so the callback URL shown is correct.
- Real use: Render, Railway, Fly.io or any VPS.

Rules: first matching rule wins; each person gets one DM per rule per 24 hours.
Meta limits: one private reply per comment within 7 days; follow-ups only if the person replies.

## Saving your data in Supabase (recommended)

Without this, data lives in local files and is erased whenever most hosts restart your app.

1. Create a free project at supabase.com.
2. Project Settings > API: copy the **Project URL** and the **service_role** key.
   (Keep the service_role key secret and only on the server. Never put it in a browser or commit it.)
3. Set these environment variables (copy `.env.example` to `.env`, or use your host's dashboard):

       SUPABASE_URL=https://YOUR-PROJECT-REF.supabase.co
       SUPABASE_SERVICE_KEY=your-service-role-key
       SUPABASE_BUCKET=dmbot        # optional, default "dmbot"

4. Start the server. It creates a **private** bucket automatically and saves three files in it:
   `config.json` (settings, tokens, rules, password hash), `log.json` (activity) and `state.json` (24h duplicate protection).
   The dashboard shows a green "Saving to Supabase" notice on the Setup tab.

The bucket holds your access tokens, so never make it public.
Changes are saved a couple of seconds after you make them, and again when the server shuts down cleanly.
If Supabase is unreachable at startup the app falls back to local files and the dashboard shows a warning.
