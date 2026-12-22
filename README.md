<p align="center">
  <img src="docs/assets/banner.svg" alt="WA-BOT - Sassy Bot, one WhatsApp bot that runs a whole group" width="100%">
</p>

<p align="center">
  <img src="docs/assets/typing.svg" alt="Rotating commands: /skillson, /exporton, /sticker, /epicon, /roast, /tgmovie" width="78%">
</p>

<p align="center">

[![Node](https://img.shields.io/badge/node-%3E%3D22.19-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Baileys](https://img.shields.io/badge/baileys-7.2.3-25D366?logo=whatsapp&logoColor=white)](https://github.com/WhiskeySockets/Baileys)
[![MongoDB](https://img.shields.io/badge/mongodb-session%20%2B%20data-47A248?logo=mongodb&logoColor=white)](https://www.mongodb.com)
![License: ISC](https://img.shields.io/badge/license-ISC-blue)
[![Site](https://img.shields.io/badge/site-pronoob--dev.github.io%2FWA--BOT-25D366)](https://pronoob-dev.github.io/WA-BOT)

</p>

One WhatsApp bot that runs a whole group: movies with working download links, Instagram downloads, stickers (including audio stickers), tech news, GitHub trending, agent skills, export leads, Epic free games, resume roasts, trade alerts, and an LLM that answers DMs and writes the daily recap. Built on [Baileys](https://github.com/WhiskeySockets/Baileys) 7.2.3, Node.js 22, MongoDB. One live instance holds the WhatsApp session.

![WA-BOT in a chat — a hubcloud link is pasted, the bot replies with bypassed short links](docs/assets/chat-demo.svg)

**Site:** [pronoob-dev.github.io/WA-BOT](https://pronoob-dev.github.io/WA-BOT) · **Deploy:** [Render](DEPLOY.md) · [Koyeb](DEPLOY_KOYEB.md) (free tier, never sleeps) · **Agent rules:** [AGENTS.md](AGENTS.md)

<p align="center"><img src="docs/assets/divider.svg" alt="" width="100%"></p>

## How it is built

![Architecture — WhatsApp, Baileys socket, command registry, controllers, services, MongoDB](docs/assets/architecture.svg)

The flow is boring on purpose: WhatsApp → Baileys socket → command registry (routes + access rules) → one controller per area → services that do the work → MongoDB, which also stores the WhatsApp session, so a redeploy keeps the login.

## The bypasser

![Bypass pipeline — paste a link, detect the host, resolve it, mint a short link, reply](docs/assets/bypass-flow.svg)

Paste a hubcloud / hubdrive / gdflix link in a DM and it bypasses itself — no command needed. Groups work the same once a staff member runs `/bypasson`. Or `/bypass <link>` anywhere, up to 5 links at once.

- **Hubcloud TLDs rotate; the bot doesn't care.** Every successful fetch records the live TLD after redirects, and a failed fetch probes the other known TLDs. No more hand-editing links when hubcloud moves.
- **Short links are its own.** Every direct link gets a self-hosted `/d/` link that expires in 7 hours, so a leaked link dies on its own.
- **It can't get stuck.** Progress edits are fire-and-forget, every short-link mint is capped at 8 seconds, and a stalled result edit falls back to a fresh message. A hung edit or a slow database used to freeze the whole bypass; now the run always finishes.

Free users get daily limits on movie search and bypasses; premium and staff are unlimited.

## The LLM brain

![Two LLM routers — Assist (Gemini, Groq, NVIDIA, OpenRouter) and Trade (OrcaRouter first, then the same chain)](docs/assets/llm-router.svg)

This is the part most bots don't have: two real fallback routers, not one API key and a prayer.

| Router | Chain | What it powers |
|---|---|---|
| **Assist** | Gemini → Groq → NVIDIA → OpenRouter | `/assist` DM persona, group recaps, auto-chat greetings, resume roasts, agent-skill explanations, export deep dives |
| **Trade** | OrcaRouter (free DeepSeek V4 Flash) → Gemini → Groq → NVIDIA → OpenRouter | Trade alerts, `/tradenow`, `/swing`, `/expiry` |

On an error or a quota hit, the request falls through to the next provider; a dead provider cools down instead of being retried (one interview-question generation once took 163s retried against a dead provider — that's what the cooldown fixed). Bursts spread across providers through a per-provider rate gate instead of stampeding the first one.

## A day with the bot

![A day with the bot — chat opens at 09:00, jobs run all day, recap in the evening, chat closes at 23:55](docs/assets/schedule.svg)

## What it does

<p align="center">
  <img src="docs/assets/features.svg" alt="Features: stickers, agent skills, export, Epic games, resume roast, movies, moderation" width="100%">
</p>

| Area | What it does |
|------|----------------|
| **Courses** | Polls free courses and posts to activated groups (no duplicates per group) |
| **Movies** | `/movie` search with live progress, daily limits, premium, short links, TMDB upcoming / genre / trending; `/tgmovie <name> <quality>` searches a Telegram channel and returns direct links for every file of that quality |
| **Bypass** | Auto-bypass in DMs and `/bypasson` groups; hubcloud TLD auto-detect |
| **Instagram / X** | Download posts/reels (`/insta`, SaveReel first, snapsave fallback) and Twitter/X videos (`/tw`); auto-download in DMs and groups with `/instaon` |
| **Stickers** | Create/steal/convert stickers, pack/author options, RGB text stickers, audio stickers (`/astk` — sound plays on tap), Telegram pack import (`/tgstk`); auto-forward from WhatsApp channels into target groups |
| **News** | Scheduled Inshorts tech digests (`/newson`), daily AI updates (`/aiupdateson`), optional article photos (`/newsimgon`) |
| **GitHub** | Scheduled trending repos (`/githubon`) and awesome lists (`/awesomeon`) |
| **Agent skills** | Top 4 agent skills for Cursor / Claude / Gemini (2 most popular + 1 community trending 🔥 (Reddit r/claudeskills, Hacker News if Reddit blocks) + 1 GitHub trending 🔥), auto-posted Mon/Wed/Fri 10:17 AM IST (`/skillson`, no `/activate` needed); `/skills` anytime. Real GitHub + Reddit/Hacker News data (stars, links), English 2–3 line explanations, no repeats per group |
| **Export business** | Daily top export products from UN Comtrade India data + Monday buyers from ExportersIndia (`/exporton`, no `/activate` needed); `/export`, `/export buyers`, `/export watchlist`, `/export <product>` anytime. Daily post carries a rotating slice of the owner's product watchlist (HS codes + buyer-lead links); Monday buyers prioritise watchlist products. AI estimates are labelled as estimates |
| **Epic free games** | Checks Epic hourly and auto-posts each new free game with poster as soon as it drops, once per group (`/epicon`); `/epicfree` shows the current ones anytime |
| **Resume tools** | `/roast` AI resume roast with an improvement loop — resend the fixed PDF and it compares, re-scores, and loops till 85+ (recruiter-ready); `/resume` + `/tailor` + `/cover` tailor a CV to a JD |
| **Interview Q** | Interview question polls 3×/day with a weekly leaderboard (`/interviewqon`, `/iqboard`, `/tagme`) |
| **Group recap** | End-of-day AI summary (`/summaryon`) |
| **Auto chat** | Locks/unlocks group chat daily — opens 9 AM + short LLM greeting from the group title/description, closes 11:55 PM (`/autochat`) |
| **Trade** | NSE F&O alerts (`/tradelert`), on-demand `/tradenow`, `/swing` momentum setups, `/expiry` expiry-day index options, measured win rates via `/tradelert stats` |
| **Fun** | Horoscope (`/horo`), advice, fun facts, birthdays with AI wishes (`/birthday`), view-once reveal (`/vv`) |
| **Moderation** | Warns (auto-kick at 5), kick/ban with blacklist, message delete helpers, welcome messages, group invite link tools, and `/nosticker` — sticker senders get 10 seconds to delete it, 3 warnings and they're removed (nobody is exempt) |
| **Owner** | Premium/mods, group posts, Drive sources, `/assist` DM persona, `/cmdlog`, `/deploy` |
| **Dashboard** | Web admin panel (`/admin?token=…`) and a live dashboard |

Activation (`/activate`) mentions the bot owner with a tappable WhatsApp @mention (DM link). Asking "who is ur owner" (or similar) replies with owner info.

<p align="center"><img src="docs/assets/divider.svg" alt="" width="100%"></p>

## Quick start

```bash
git clone https://github.com/ProNoob-Dev/WA-BOT.git
cd WA-BOT
npm install
cp .env.example .env   # then edit values
npm start
```

1. Set at least `MONGODB_URI` and `OWNER_NUMBERS` in `.env`.
2. Run `npm start` and scan the QR from the terminal/logs with WhatsApp.
3. Auth is saved in MongoDB — redeploys keep the session if the same DB is used.

**Dev (auto-reload):** `npm run dev`

**Clear WhatsApp auth in MongoDB** (forces a fresh QR): `npm run clear-auth`

**Checks (offline self-checks):** `npm test`

<p align="center"><img src="docs/assets/divider.svg" alt="" width="100%"></p>

## Configuration

Copy [`.env.example`](.env.example) → `.env`. Important variables:

| Variable | Purpose |
|----------|---------|
| `MONGODB_URI` / `MONGODB_DB_NAME` | Required — data + WA session |
| `OWNER_NUMBERS` | Owner phones/LIDs (comma-separated, country code, no `+`) |
| `MODERATOR_NUMBERS` | Can activate/deactivate groups |
| `BOT_LOG_NUMBER` | Startup + movie search logs |
| `CHECK_INTERVAL` | Course poll interval (seconds, default `180`) |
| `NEWS_POST_TIMES` / `NEWS_TIMEZONE` | Tech news schedule |
| `GITHUB_TRENDING_*` | GitHub digest schedule |
| `STICKER_TARGET_GROUPS` / `STICKER_SOURCE_CHANNELS` | Sticker routing |
| `TMDB_API_KEY` | Upcoming / genre / trending movies |
| `TG_API_ID` / `TG_API_HASH` / `TG_SESSION` / `TG_MOVIE_CHANNEL` / `TG_LINK_BOTS` | Telegram movie search (`/tgmovie`) and sticker pack import |
| `GITHUB_TOKEN` | Optional — lifts GitHub API rate limits for agent skills / trending (a rejected token is dropped and retried without auth) |
| `GEMINI_API_KEY` / `GROQ_API_KEY` / `NVIDIA_API_KEY` / `OPENROUTER_API_KEY` | LLM features (trade, summary, assist, roast) |
| `ASSIST_OWNER_NAME` / `ASSIST_OWNER_ABOUT` | DM assist persona + bio |
| `ADMIN_TOKEN` | Web admin panel (`/admin?token=…`) |
| `PUBLIC_URL` | Optional custom domain for movie short links (auto on Render/Koyeb) |

Full list and comments: **`.env.example`**. Deploy notes: **[DEPLOY.md](DEPLOY.md)** (Render) / **[DEPLOY_KOYEB.md](DEPLOY_KOYEB.md)** (Koyeb — free tier, never sleeps) / **[QUICKSTART_RENDER.md](QUICKSTART_RENDER.md)**.

<p align="center"><img src="docs/assets/divider.svg" alt="" width="100%"></p>

## Roles

1. **Owners** (`.env` `OWNER_NUMBERS`) — full control
2. **Moderators** (env + `/addmod`) — activate groups, feature toggles
3. **Bot admins** (`/addadmin`) — staff tools
4. **WhatsApp group admins** — auto-detected in that group
5. **Anyone** — public commands (`/movie`, `/insta`, `/help`, …)

Exact checks live in `src/commands/registry.js` + `src/commands/access.js`. In-chat: `/help`.

<p align="center"><img src="docs/assets/divider.svg" alt="" width="100%"></p>

## Commands (summary)

Use `/help` on WhatsApp for the live list filtered by your role and chat type.

### Anyone
`/ping` · `/help` · `/movie` · `/tgmovie` · `/upcoming` · `/genre` · `/insta` · `/tw` · `/sticker` · `/astk` · `/steal` · `/toimg` · `/rgb` · `/news` · `/github` · `/awesome` · `/skills` · `/export` · `/epicfree` · `/roast` · `/resume` · `/tailor` · `/cover` · `/horo` · `/advice` · `/facts` · `/birthday` · `/ipo` · `/vv` · `/posted` · `/status` · `/checklimit`

### Bypass
`/bypass` · `/bypasson` · `/bypassoff`

### Group toggles (staff)
Most toggles need `/activate` first. Three are independent and work without it: `/exporton`, `/skillson`, `/nosticker`.

`/activate` · `/deactivate` · `/courson` · `/coursesoff` · `/newson` · `/newsoff` · `/epicon` · `/epicoff` · `/exporton` · `/exportoff` · `/skillson` · `/skillsoff` · `/nosticker on|off` · `/githubon` · `/githuboff` · `/awesomeon` · `/awesomeoff` · `/aiupdateson` · `/aiupdatesoff` · `/newsimgon` · `/newsimgoff` · `/interviewqon` · `/interviewqoff` · `/autochat` · `/instaon` · `/instaoff` · `/stickeron` · `/stickeroff` · `/movieon` · `/movieoff` · `/summaryon` · `/summaryoff` · `/summarynow` · `/trending` · `/tradelert`

### Admin trading (groups only)
`/tradenow` · `/index` · `/chainai` · `/svmkr` · `/swing` · `/expiry` · `/scalp` · `/sweep` · `/backtest`

### Admins / moderation
`/setwc` · `/link` · `/revokelink` · `/warn` · `/warns` · `/mywarns` · `/clearwarns` · `/kick` · `/ban` · `/unban` · `/banlist` · `/dellast` · `/delall` · `/groups` · `/pause` · `/resumecourses` · `/clear` · `/confirm` · `/cancel` · `/addadmin` · `/removeadmin` · `/admins` · `/increaselimit` · `/tgstk` · `/tgstop`

### Owner
`/addpremium` · `/removepremium` · `/premium` · `/addmod` · `/removemod` · `/assist` · `/addchannel` · `/removechannel` · `/channels` · `/grouppost` · `/driveurl` · `/tglink` · `/tgstickeron` · `/tgstickeroff` · `/scalpon` · `/scalpoff` · `/cmdlog` · `/deploy`

<p align="center"><img src="docs/assets/divider.svg" alt="" width="100%"></p>

## Typical group setup

1. Add the bot to the group (promote to admin if you need deletes/warns/kicks).
2. `/activate` — turns on default group features and shows owner @mention.
3. Optionally toggle: `/movieon`, `/newson`, `/githubon`, `/instaon`, `/epicon`, `/summaryon`, `/autochat on`, `/tradelert on`, `/setwc on …`.
4. Independent of `/activate`: `/exporton` (daily export products + Monday buyers), `/skillson` (agent skills Mon/Wed/Fri), `/nosticker on` (sticker control). Turning any of these on posts/confirms immediately.

<p align="center"><img src="docs/assets/divider.svg" alt="" width="100%"></p>

## Project layout

```
WA-BOT/
├── bot-new.js                 # Entry point
├── src/
│   ├── commands/              # Registry + access rules
│   ├── config/                # Env → config
│   ├── controllers/           # Commands (movie, trade, stickers, …)
│   │   └── handlers/          # Split command handlers
│   ├── dashboard/             # Web admin panel
│   ├── db/                    # Mongo connection
│   ├── models/                # Persistence (groups, auth, warns, …)
│   ├── prompts/               # LLM system prompts
│   ├── services/              # WA, scrapers, LLM routers, APIs
│   └── utils/                 # Messaging, schedulers, permissions
├── docs/                      # GitHub Pages site + diagrams
├── scripts/                   # Helpers (clear-auth, offline checks, …)
├── .env.example
├── DEPLOY.md
└── package.json
```

<p align="center"><img src="docs/assets/divider.svg" alt="" width="100%"></p>

## Scripts

| Command | Description |
|---------|-------------|
| `npm start` | Run bot (`bot-new.js`, 450MB heap) |
| `npm run dev` | Watch mode |
| `npm run clear-auth` | Wipe WhatsApp auth in MongoDB |
| `npm test` | Offline self-checks (`scripts/check-*.js`) |

<p align="center"><img src="docs/assets/divider.svg" alt="" width="100%"></p>

## Notes

- One live instance should hold the WhatsApp session (see instance lock in code) to avoid conflict logouts.
- The repo stays public so Koyeb can deploy straight from GitHub. Koyeb's service definition pins a `git.sha` — a plain redeploy or env change rebuilds that pinned commit, so bump the definition's SHA when you want new code live.
- Self-healing connection: zombie-socket detection (repeated send failures trigger a reconnect), a receive watchdog (no messages for 30 minutes triggers a reconnect), and QR recovery on auth errors.
- Scheduled posts dedupe per group, and the export/skills features fall back to bundled real-data snapshots when an upstream API rate-limits the host's shared IP — estimates are never passed off as real data.
- Movie search shows an in-chat progress bar, then deletes the loader before sending results.
- Agent coding conventions for this repo: **[AGENTS.md](AGENTS.md)** (Ponytail / lazy-senior rules).
- Diagrams and motion graphics in this README are generated from `docs/assets/build-*.py` (`build-motion.py` for the animated banner, typing line, feature strip, dividers and footer) — edit the script, not the SVG.

## License

ISC

<p align="center">
  <img src="docs/assets/footer.svg" alt="WA-BOT - Sassy Bot, made by Jaikishan, built on Baileys" width="100%">
</p>
