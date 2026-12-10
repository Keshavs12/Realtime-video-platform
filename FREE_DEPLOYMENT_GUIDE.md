# 🆓 Realtime Video Platform: 100% Free Deployment Guide
> Deploy this full-stack real-time video platform to production for **FREE** (Zero Cost, No Credit Card Required).

---

## 📌 The 100% Free Architecture Stack

| Layer | Recommended Free Cloud Provider | Free Tier Benefits | Cost |
| :--- | :--- | :--- | :--- |
| **Database** | **Supabase** or **Neon.tech** | 500MB PostgreSQL, connection pooling, always active | **$0 / month** |
| **Backend API + Sockets** | **Render.com** or **Koyeb** | Node.js runtime, native WebSocket support, free HTTPS URL | **$0 / month** |
| **Frontend App** | **Vercel** | Optimized Next.js 16 hosting, global edge CDN, custom domain | **$0 / month** |
| **WebRTC Relays (TURN/STUN)** | **Metered.ca** + Google STUN | 50GB/month free TURN bandwidth + unlimited Google STUN | **$0 / month** |

---

## 🚀 Step-by-Step Free Deployment

---

### Step 1: Create a Free PostgreSQL Database (Supabase)
*(Takes 2 minutes, no credit card required)*

1. Go to [https://supabase.com](https://supabase.com) and click **Start your project** (Sign in with GitHub).
2. Click **New Project**:
   - Name: `supercall-db`
   - Database Password: *(Choose a strong password and save it!)*
   - Region: Choose the region closest to your users (e.g., *Mumbai / Singapore / Frankfurt*).
3. Once the database is provisioned (approx. 60 seconds), go to **Project Settings** -> **Database**.
4. Under **Connection String**, choose **URI** mode and copy your connection string:
   ```text
   postgresql://postgres.[PROJECT_REF]:[YOUR_PASSWORD]@aws-0-[REGION].pooler.supabase.com:6543/postgres?pgbouncer=true
   ```
   *(Or direct connection port `5432`)*.

---

### Step 2: Push Prisma Database Schema to Cloud DB
Run this once from your local terminal to create the tables in your cloud database:

```bash
# In your local project directory:
DATABASE_URL="your_copied_supabase_connection_string_here" npx prisma db push --schema=apps/server/prisma/schema.prisma
```
*(You will see: `🚀 Your database is now in sync with your Prisma schema`)*.

> **Every release that changes `schema.prisma` must update the database too** (for example the
> `Session` table added for per-device logins). The Render build command in Step 3 runs
> `prisma db push` automatically. If you deploy another way, run `npm run db:push`
> (or `npm run db:deploy` for migration-based setups) in `apps/server` before switching traffic.
> Use Supabase's **direct** connection string (port `5432`) for schema changes; the pooled
> `6543/pgbouncer` URL can't run them.
>
> Safety net: if the schema is out of date, the server's `/health` endpoint returns `503` and
> names the missing tables, so a Render health check keeps the previous version live.

---

### Step 3: Deploy the Backend (Express + Socket.IO) on Render.com

1. Push your code to your GitHub repository:
   ```bash
   git push origin main
   ```
2. Go to [https://render.com](https://render.com) and sign in with GitHub.
3. Click **New +** -> **Web Service**.
4. Select your **Realtime-video-platform** repository.
5. Fill in the deployment details:
   - **Name**: `realtime-video-server`
   - **Region**: Same region as your database (e.g. *Singapore / Frankfurt*)
   - **Root Directory**: `apps/server`
   - **Runtime**: `Node`
   - **Build Command**: `npm install && npx prisma generate && npx prisma db push --skip-generate && npm run build`
     *(applies schema changes on every deploy; `db push` refuses destructive changes, so the build fails safely instead of dropping data)*
   - **Health Check Path** (Advanced): `/health`
   - **Start Command**: `node dist/server.js`
   - **Instance Type**: **Free** ($0/month)
6. Scroll down to **Environment Variables** and add:
   - `NODE_ENV` = `production`
   - `PORT` = `10000` *(Render default port)*
   - `DATABASE_URL` = *(Your Supabase connection string from Step 1)*
   - `JWT_SECRET` = *(a long random value: `openssl rand -hex 32`)*
   - `JWT_REFRESH_SECRET` = *(a different long random value: `openssl rand -hex 32`)*
   - `JWT_EXPIRES_IN` = `15m`
   - `JWT_REFRESH_EXPIRES_IN` = `7d`
   - `CORS_ORIGIN` = *(your Vercel URL from Step 4, e.g. `https://realtime-video-platform.vercel.app`; never `*`)*
   - `FRONTEND_URL` = *(same Vercel URL; used for join links in invite emails)*
   - `TRUST_PROXY_HOPS` = `2` *(Vercel proxy + Render load balancer, see Step 4)*
   - `METERED_DOMAIN` = *(your-app.metered.live)* and `METERED_API_KEY` = *(your **newly rotated** key, see Step 6)*
   - Optional: `GEMINI_API_KEY` (AI meeting summaries), `REDIS_URL` (only if you run more than one server instance)

   The server logs a `[Config]` warning at startup for any of these that are missing or unsafe.
7. Click **Create Web Service**.
8. Once deployment is complete, Render will give you your free HTTPS URL:
   👉 Example: `https://realtime-video-server.onrender.com`

---

### Step 4: Deploy the Frontend (Next.js 16) on Vercel

1. Go to [https://vercel.com](https://vercel.com) and sign in with GitHub.
2. Click **Add New...** -> **Project**.
3. Import your **Realtime-video-platform** repository.
4. In the configuration screen:
   - **Framework Preset**: `Next.js`
   - **Root Directory**: Click *Edit* and select **`apps/web`**
5. Expand **Environment Variables** and add:
   - `NEXT_PUBLIC_API_URL` = `/api/v1` *(the browser calls this app, which proxies to Render)*
   - `API_PROXY_TARGET` = `https://realtime-video-server.onrender.com` *(your Render backend URL from Step 3)*
   - `NEXT_PUBLIC_SOCKET_URL` = `https://realtime-video-server.onrender.com` *(WebSockets connect to Render directly)*

   **Why the proxy:** the login refresh token is an httpOnly cookie. If the browser talked to
   Render directly, Safari and other browsers that block third-party cookies would drop it and
   log users out every ~15 minutes. Through `/api` on your own Vercel domain the cookie is first-party.
   Do **not** add any `NEXT_PUBLIC_METERED_*` variables: the TURN key now lives only on the server.
6. Click **Deploy**.
7. Vercel will build your Next.js application and provide your free live URL:
   👉 Example: `https://realtime-video-platform.vercel.app`

---

### Step 5: Update CORS on Backend
Go back to your Render dashboard -> `realtime-video-server` -> **Environment**:
Update `CORS_ORIGIN`:
```text
CORS_ORIGIN=https://realtime-video-platform.vercel.app
```
Render will automatically redeploy in 30 seconds.

---

### Step 6: Rotate the Metered TURN key (one-time, required)
An earlier version shipped the Metered API key inside the web and mobile apps, and it is still in
the git history, so treat it as public:
1. In the [Metered dashboard](https://dashboard.metered.ca), create a new API key and delete the old one.
2. Put the new key in Render as `METERED_API_KEY` (with `METERED_DOMAIN`). Never in Vercel or the mobile app.
3. Check: `https://<your-render-url>/api/v1/rooms/ice-servers` should list `turn:` servers.

Without a TURN relay, calls still work on most networks but fail behind strict corporate/mobile NATs.

---

### Step 7: Rebuild the Android app
The mobile app now stores login tokens in the encrypted keystore (`expo-secure-store`, a native
module), so installed APKs must be rebuilt. Expo Go picks it up without a rebuild.
```bash
cd apps/mobile
eas build -p android --profile preview      # APK for direct install
# or: eas build -p android --profile production
```
Existing users stay logged in: their stored tokens are moved into the keystore on first launch.

---

## 🎯 Verification & Testing

1. Open your live Vercel URL on your laptop: `https://realtime-video-platform.vercel.app`.
2. Sign up and create a video room.
3. Open the same room link on your mobile phone or share it with a friend.
4. Test:
   - High-definition video and crisp audio.
   - Screen sharing (`🖥️`).
   - Host controls (`🔒 Lock`, `🔇 Mute All`, `❌ Kick`).
   - Hand raise (`✋`) and floating emoji reactions (`🚀 ❤️`).

---

## 💡 Important Free Tier Notes:
- **Render Free Web Service Sleep**: If no one visits your app for 15 minutes, Render spins down the backend container to save resources. When a new user opens the app, the first request takes ~30 seconds to wake up. Once awake, it runs at full speed with real-time WebSockets!
- **Supabase Free Database**: Active databases never sleep and have no monthly expiration.
- **Zero Cost**: This entire setup runs 24/7 at **$0.00 / month**.
