# Anime Exchange Bot 🎁

A Discord bot that runs an **Anime Exchange**: every participant signs up with a
link to their **MAL/AniList**, gets secretly matched to another participant, and
**recommends anime tailored to them** — each participant says at sign-up how
many they want to receive (1–3, a maximum) — while their own Secret Santa
picks for *them*. A pick can be sent back ("Skip") up to a manager-set number of
times; once every pick is locked in ("Thank you!😊"), the exchange launches:
everyone watches their full season and writes a review in a Google Doc by a
deadline. Matches form circular loops — one big loop over everyone by default,
or several smaller loops if the manager splits participants into **groups**.
The Santa's identity stays secret until the reveal.

**[MANUAL.md](MANUAL.md) is the day-to-day user guide** (managers &
participants); this README covers architecture and deployment.

Implements **Specification v3** (the *match → recommend → launch* rework of
v2 rev. 3) — one event per guild, all state in Cloudflare **D1**, all Google
artifacts in the **manager's own Drive** (OAuth, `drive.file` scope only),
designed to fit the **Workers Free plan** budget.

## The v3 flow (what changed from v2)

v2 collected an anime pick *at signup* and matching simply routed those picks.
v3 flips the direction — you pick **for the person you're matched with**, after
seeing who they are:

```
SIGNUP_OPEN ─→ MATCHING ─→ PREPARING ─→ RECOMMENDING ─→ LAUNCHING ─→ RUNNING ─→ CLOSING ─→ REVEALED
              (unchanged)  (threads +   (Santas pick;   (unchanged from here on)
                            missions)    giftees approve
                                         or decline ×N)
```

- **Signup**: no anime search anymore. The form's built-in item is
  **"Link of your MAL/AniList"** (validated; `myanimelist.net` / `anilist.co`,
  with a red **⚠ Proceed anyway** escape hatch for lists hosted elsewhere),
  plus up to 8 custom items (each with an optional description). The form's
  **first** field is **how many anime you want (1–3)** — a maximum, not a quota.
- **Matching** (unchanged tools): 🧩 Grouping, 🔀 Shuffle, hand-tuning in
  the sheet (type new numbers into **Row #** or drag whole rows; the Group
  column; **Anime wanted**), ✅ Validate. Instead of Launch, the manager presses
  **🎯 Start Recommending** — assignments lock.
- **Preparing** (new batched job): each participant's private thread is created
  *now*, with a task card: who they're the Secret Santa of, that person's
  list link + 👁-visible answers, and a **🎯 Recommend an anime** button.
- **Recommending**: each thread carries ONE consolidated status panel — the
  Santa's mission (giftee, list, 👁 answers, their own send history with
  ✅/⏳/😞 marks), the anime they themselves accepted, and their controls, all
  in ONE embed — edited in place on every change. The Santa sends up to the
  giftee's own maximum (`signups.max_recos`, 1–3) via the MAL search wizard,
  with an optional **note** (`recos.note`) that rides on the pick; each pick
  lands as a transient card with **[Thank you!😊]** / **[Skip]**.
  Accepting removes the card (the anime moves into the panel) and can still
  be undone through the panel's **[I'll change my mind😞]** until Launch.
  Declining spends the per-person budget (**0–9**, Set Basics), keeps the
  title as un-re-pickable history, and re-opens a slot. Because the count is a
  maximum, **one accepted pick per person is enough to launch**. Manager
  tools: 🔄 Refresh, 📣 Remind Now, ⏰ Auto-stop (locks pending picks at the
  recommendation deadline), **👥 Apply Sheet Edits** (kick or add
  participants by deleting/adding sheet rows, see below), ↩ Back to Matching;
  per-person detail lives in the sheet, linked in every panel body.
- **Roster edits mid-phase** (v7.2, `roster.ts`): the sheet is the
  interface — delete a row to remove someone, add a row carrying a Discord
  User ID to bring someone in, edit **Anime wanted** to change a maximum. The
  planner diffs the sheet against D1, lists every assignment the change
  breaks (the loop is a chain, so removing or inserting a link re-pairs its
  neighbours), and applies on confirm: picks that crossed a changed link are
  removed rather than re-attributed, the receiver's decline budget resets,
  and the Discord fan-out (stale cards, notices, new threads, panel
  refreshes) rides the batched prepare job.
- **Launch onward**: identical to v2, except Launch refuses only while a Santa
  hasn't sent a pick, locks any still-pending picks itself (after a bold
  **‼️The pending picks will be locked** warning), creates **one review doc per
  accepted anime** (not per participant), posts the assignment card into the
  already-existing thread, and
  the reveal/gallery show who picked for whom. Closing always posts the
  gallery.

## Architecture

- **One Worker**, HTTP-only Discord app (Interactions Endpoint). No gateway.
  - `POST /interactions` — Ed25519-verified via **native WebCrypto** (never pure JS)
  - `GET /google/oauth/start` + `/google/oauth/callback` — manager OAuth
- **D1** for all state; a **single minute cron** drives everything else.
- Every participant-scaling fan-out (prepare, launch, close, status sync,
  reminders, finish) is a **batched job**: at most `JOB_BATCH` units per cron
  tick, with per-unit completion markers — a redeploy mid-job loses nothing, and
  each invocation stays inside the free plan's 10 ms CPU / 50 subrequest budget.
  Recommend/approve/decline are single-user interactions (a couple of Discord
  posts + one sheet write), so they run inline in `waitUntil`.
- Raw `fetch` REST everywhere (Discord v10, Drive v3, Sheets v4, Docs v1,
  Jikan v4, official MAL API v2). **Zero runtime dependencies.**

```
src/
  index.ts      entry: /interactions + OAuth routes + cron
  cron.ts       minute dispatcher: reminders → jobs; banner/auto-stop/auto-close; periodic sync
  jobs.ts       batched prepare / launch / close / sync / finish engine
  cards.ts      thread-card builders (Santa mission, pick, assignment, reveal)
  handlers/     router, /setup, manager panel, signup wizard, recommending phase
  panels.ts     pure render(state) → panel payloads for both pinned panels
  validate.ts   sheet↔D1 reconciliation; Row # / positions + Group column = the loops
  roster.ts     RECOMMENDING roster edits: sheet diff → plan (pure) → apply; fan-out via the prepare job
  sheet.ts      sheet layout; input columns found by header name; derived Santa + per-slot blocks
  google.ts     OAuth token cache + Drive/Sheets/Docs REST
  mal.ts        official MAL / Jikan search + EN/JP re-ranking + 24 h cache
  discord.ts    REST client + component/response builders
  util.ts       WebCrypto (Ed25519, AES-GCM), Intl-based tz conversion, loop math, list-URL validation
```

## Deploy

Prereqs: Node 20+, a Cloudflare account, `npm install`.

### 1. Discord application

1. <https://discord.com/developers/applications> → **New Application**.
2. Copy **Application ID** and **Public Key** (General Information).
3. **Bot** tab → copy the **Token**. No privileged intents needed.

### 2. Cloudflare resources

```sh
npx wrangler d1 create anime-exchange     # put the database_id into wrangler.toml
```

Edit `wrangler.toml`: set `DISCORD_APP_ID`, `DISCORD_PUBLIC_KEY`, the D1
`database_id`, and `GOOGLE_REDIRECT_URI` (your workers.dev URL +
`/google/oauth/callback`).

```sh
npm run migrate                            # apply migrations remotely
wrangler secret put DISCORD_TOKEN
wrangler secret put GOOGLE_CLIENT_ID
wrangler secret put GOOGLE_CLIENT_SECRET
wrangler secret put TOKEN_ENC_KEY          # openssl rand -base64 32
wrangler secret put MAL_CLIENT_ID           # https://myanimelist.net/apiconfig
wrangler secret put DIAG_KEY                # optional; enables /diag/search
npm run deploy
```

> **Upgrading a v2 deployment:** migration `0004_recommend.sql` rebuilds the
> `events`/`signups`/`jobs` tables for the new flow. Rows survive, but v2
> signup-time anime picks are dropped (v3 has no such pick) — **finish or
> 🛑 Abort any in-flight event before running `npm run migrate`**, then deploy.
> `0005`–`0007` are additive (username, item descriptions, Theme and the
> recommendation deadline). `0008` adds the `recos` table for multi-pick
> events and moves the per-recommendation columns (and ⭐ score) off
> `signups`; in-flight recommendations carry over as slot 1, so `max_recos`
> defaults to 1 and existing events behave exactly as before. `0009` moves the
> pick maximum onto each participant, turns declined picks into history rows
> (`recos.status = DECLINED`) and adds the consolidated status panel's message
> ids — in-flight picks carry over untouched. `0010` moves the review-doc
> columns from `signups` onto `recos` (one doc per anime) and caps every pick
> maximum at **3**: an already-launched participant's doc becomes the doc of
> their first live pick, and the launch job creates the missing ones on its
> next tick. `0011` records the gallery message ids for Abort. `0012` adds
> `recos.note` (the Santa's note); the sheet gains an **Anime wanted** column
> at the same time — an existing sheet picks the new layout up on its next
> rewrite, and until then the bot reads its columns by header name. `0013`
> records which manager deadline pings were sent; also give the bot's role
> **Mention @everyone** so they notify. `0014` adds the review channel setting, `0015` the thread keep-alive marker, `0016` recipients' requests, `0017` the review folder link and exchange history, `0018` the shows in that history, `0019` the blacklist, `0020` Drive folders and backups, `0021` linked anime lists.

### 3. Google Cloud OAuth client

1. Google Cloud console → APIs & Services → enable **Drive API**, **Sheets API**,
   **Docs API**.
2. OAuth consent screen: External, add yourself as a test user (or publish).
3. Credentials → **OAuth client ID** → Web application → authorized redirect URI
   = exactly your `GOOGLE_REDIRECT_URI`.
4. That client's id/secret are the two secrets above.

### 4. Wire up Discord

1. `DISCORD_TOKEN=... DISCORD_APP_ID=... npm run register` — registers
   `/setup init` + `/setup repair` and prints the **invite URL** (Manage
   Channels, Manage Threads, Create Private Threads, Send Messages
   (+ in Threads), Embed Links, Read Message History, Manage Messages).
   No Manage Roles — the bot creates no roles.
   The bot never pings @everyone — announcing an open sign-up is the
   manager's own call.
2. In the app's **General Information**, set **Interactions Endpoint URL** to
   `https://<worker>/interactions` (Discord sends a PING — the deployed Worker
   must be live first).
3. Invite the bot, then run **`/setup init`** in the server (Administrator only).

`/setup init` creates the private `#anime-exchange-manager` channel, the
read-only `#anime-exchange` channel, and pins one panel message in each.
`/setup repair` re-creates anything missing.

**Who can manage:** whoever can see `#anime-exchange-manager`. The channel is
hidden from @everyone, so that starts as the admins; add a manager by giving
them access to the channel (Edit Channel → Permissions), remove one by taking
it away. There is no bot-managed role — Discord will not deliver a button
click from a channel a member cannot see, so channel access *is* the
permission, checked against the signed `channel_id` on every interaction.

## Running an event

Everything happens on the two pinned panels:

1. **Connect Google** (manager panel) → **New Event** → **Set Basics**
   (**Session** name, optional **Theme** — shown to participants everywhere —
   and the **number of skips (0–9)**; how many anime each person wants is
   entirely their own call at sign-up, the sign-up deadline and timezone come
   with 📨 Open Sign-Ups, and auto-stop is a ⏰ toggle on the sign-up,
   recommending and running panels) → add up to 8 custom form items (fill-in or MCQ, optional
   description shown under the question, each 👁 visible-to-recommender or 🔒
   hidden) → **Open Sign-Ups** (creates the spreadsheet in the manager's
   Drive and flips the participant panel; announce it yourself however you
   like — the bot posts no @everyone ping).
2. Participants press **Sign Up/Edit** (one button for both): **how many anime
   you want (1–3)** first, then the built-in **MAL/AniList link** field and
   items 1–3, an optional second modal for items 4–8, then a summary card to
   confirm. Re-press to edit, or withdraw, any time while sign-ups are open.
3. **Stop Sign-Ups** → arrange the loops → **Validate** → **🎯 Start
   Recommending**. The matching tools are unchanged from v2:
   - **🧩 Grouping** (step 1) splits everyone into G random loops of
     near-equal size (G ≤ ⌊n/2⌋; G = 1 is the classic single loop). Re-roll
     freely.
   - **🔀 Shuffle** (step 2) re-draws the order *within each group
     independently*, preserving membership.
   - **Manual control = three sheet levers**: the **Row #** column (type new
     numbers — decimals slot between rows — or drag whole rows), the
     **Group** column (loop membership; blank = 1) and **Anime wanted**
     (each participant's pick maximum). Each row's Secret Santa is simply the
     next row *within its group's block* — that person picks FOR this row.
   - **Validate** takes the order from the Row # numbers when any differ
     from what the bot last wrote (else from the row positions, so drags
     keep working), parses the Group column (positive integers, normalized
     to 1..G by first appearance), blocks on any 1-member group
     (self-assignment), warns on 2-member groups (mutual pair — fine if
     intended), then re-sorts rows into contiguous group blocks and adopts
     order + membership (+ Anime wanted) into D1. Input columns are located
     by header name, so a sheet from an older layout still reads correctly.
   - **🎯 Start Recommending** asks for the **recommendation deadline**
     (modal), validates once more, **locks the assignment**, and runs the
     batched prepare job: one private thread + Santa mission card per
     participant (~`JOB_BATCH`/min). The deadline is display-only (panels,
     cards, nudges, plus a "passed" banner) — consistent with the rest of the
     bot, it never transitions state by itself.
4. **RECOMMENDING**: Santas fill every slot via the MAL wizard; giftees accept
   (**Thank you!😊** — reversible via the red **I changed my mind to decline
   it😞** until Launch) or decline (**Skip**, at most the drafted budget;
   declined titles can't be re-picked; a spent budget removes the decline
   buttons). The sheet's **Recommendation / Rec. Status** columns update live;
   the panel shows both totals — **participants** with an accepted anime and
   **picks** accepted out of everything asked for — and **🔄 Refresh** queues a
   repaint. Manager levers: **📣 Remind Now** (nudges Santas
   who owe a pick + giftees who owe a reply), **👥 Apply Sheet Edits** (kick
   or add participants by deleting/adding sheet rows; the review lists every
   assignment it changes before you confirm) and **↩ Back to Matching** (wipes
   all picks; threads are reused later). **🚀 Launch** refuses only while some
   Santa hasn't sent a pick; ⏳ pending picks are locked by the launch itself
   after a bold **‼️The pending picks will be locked** warning.
5. Launch runs as a batched job: **one review doc per accepted anime**
   (`Review of {Anime} by {name}`; header "given to `Display(@username)`",
   anyone-with-link **editor**), then the assignment as a short sequence of
   thread messages — **🎁 Your pick** (bulleted) + **🎬 Your anime** + the
   deadline, then one panel per anime carrying its own
   **[📝 Review: …] [⭐ Rate: …]** pair (a Discord message renders every embed
   before any button, so per-anime buttons need per-anime messages). The batch
   is measured in messages; the panel counts docs and cards separately and
   flips to RUNNING by itself.
6. During RUNNING: wrote-detection every 30 minutes and on every **🔄 Refresh**
   click (chars written beyond each doc's template; the sheet — linked from the
   panel at all times — carries a **Rating** + **Review Link** + **Review
   Length** trio per pick), progress panel counting participants started and
   reviews under way, **Remind Now** for laggards (thread ping, optional DM
   mirror — the only reminder the bot sends; nothing is scheduled),
   **⏰ Auto-stop** (ON closes reviews by itself at the review deadline),
   rating out of 10 until 🧹 Finish (ratings changed after the reveal update the
   sheet and gallery).
7. **Close Reviews**: one confirm — final status sync, all docs flip to
   anyone-with-link **viewer** *before* any reveal link is posted, then reveal
   cards — "X was your Secret Santa. They picked the anime for you." with a
   bullet per anime, then what the giftee made of your picks, each with its own
   **(review)** link — plus the public gallery (always posted): one
   "🎁 X was the Secret Santa of Y" header per pair and a bullet per anime.
8. **Finish**: deletes threads and the bot's event data, then re-posts fresh
   IDLE panels at the bottom of both channels. **The sheet and docs stay in the
   manager's Drive** — nothing to export. (Abort is the opposite: it deletes
   them.)

## Operational notes

- **Free-plan budget:** `JOB_BATCH=5` default (a launch unit ≈ 7 external
  subrequests; a prepare unit ≈ 3; D1 ops may also count toward the
  50/invocation cap). On the paid plan raise `JOB_BATCH`/`REMINDERS_PER_TICK`
  freely.
- **Restart-safe by construction:** panels re-render from D1; jobs re-enter on
  per-unit markers (`reco_card_posted`, `assignment_posted`, …); duplicate
  enqueues are blocked by a partial unique index; every state transition is a
  conditional `UPDATE … WHERE state = ?`; every approve/decline/send is a
  conditional `UPDATE … WHERE reco_status = ?` — double-clicks and races
  produce a harmless ephemeral, never a duplicate side effect.
- **Wrong-thread clicks:** thread-card buttons carry the owner's user id
  (`ax:reco*:{uid}`), so a moderator clicking inside someone else's private
  thread is told whose buttons they are instead of acting on their own row.
- **🛑 Abort:** every non-IDLE state has a red Abort button, and it is a full
  teardown — it cancels any in-flight job, purges unsent reminders, deletes the
  threads and the reveal gallery (batched), **permanently deletes the sheet and
  every review doc from the manager's Drive**, and resets both panels to IDLE.
  The confirmation says so; **🧹 Finish** is the variant that keeps the files.
- **Stalls self-heal:** after 5 consecutive failing ticks the manager panel
  shows the job's last error (e.g. the Google reconnect prompt); the dispatcher
  retries every minute, so fixing the cause is sufficient.
- **Privacy caveat:** members with *Manage Threads* (admins/mods) can open
  private threads — missions and picks are hidden from ordinary members, not
  from moderators. Review-doc URLs are capabilities: they only ever appear
  inside the owner's private thread until Close flips docs read-only.
- **Left-server participants:** the row is kept and the loop stays intact. If a
  vanished Santa never picks, the manager's levers are 📣 Remind, deleting
  their sheet row + **👥 Apply Sheet Edits** (the loop closes around them,
  their thread goes, their giftee gets a new Santa), or waiting them out;
  giftees who never reply are covered by the launch sweep (pending picks lock
  at Launch). Apply is capped at 10 additions and 10 removals per press —
  each addition costs a member lookup and each removal a thread deletion,
  inline, inside one invocation's subrequest budget.
- Refresh tokens are AES-GCM encrypted at rest (`TOKEN_ENC_KEY`); OAuth `state`
  is random with a 10-minute TTL; every manager action is role-checked
  server-side.

## Platform assumptions (spec §17, verified at implementation time)

| Assumption | Status |
|---|---|
| Ed25519 in Workers WebCrypto (`crypto.subtle` with `"Ed25519"`) | Supported; legacy `NODE-ED25519` fallback included |
| Select menus inside modals via the **Label** component (type 18) | GA since Sept 2025; all modals here use Label wrappers. If Discord ever rejects a modal, fall back to plan B in spec §5.2 (MCQs as ephemeral selects between modal steps) |
| Private threads without boosts; `Manage Threads` visibility caveat | Yes (documented above) |
| `drive.file` scope for Sheets/Docs/Drive calls on app-created files | Yes — creation + all follow-up calls are on app-created files; the connected email comes from `drive/v3/about` (no extra scope) |
| Free plan: 10 ms CPU, 50 subrequests, 1-min cron; D1 ops may count | Designed with headroom (`JOB_BATCH=5`); tune upward on paid |
| Jikan v4 availability (~3 req/s) | Two-source chain: official MAL API v2 (primary when `MAL_CLIENT_ID` set) → Jikan (UA + backed-off retries); 24 h D1 cache; every outcome logged; `/diag/search` probes both from the Worker. The spec's AniList fallback (§9.4) was removed — graphql.anilist.co blocks Workers traffic outright |

## Troubleshooting search ("Try a different keyword…")

The search now runs in the **recommending phase** (Santas picking for their
giftees), but the machinery — and its failure modes — are unchanged. That
message means **every** search source failed. The usual cause on Workers:
Jikan (`api.jikan.moe`) sits behind Cloudflare bot protection, which often
403-challenges traffic from Workers' shared egress IPs — no header fixes
that. (AniList blocks Workers traffic outright, which is why it is not used
at all.)

1. **Set `MAL_CLIENT_ID`** (the real fix). Register a free client id at
   <https://myanimelist.net/apiconfig> (Create ID → app type "other"), then
   `wrangler secret put MAL_CLIENT_ID` and redeploy. It is a **secret**, not a
   `[vars]` entry: it is account-bound and quota-limited, so anyone holding it
   can spend the quota and the throttling surfaces as "search unavailable" in
   every guild. The bot then talks to the official, authenticated MAL API v2
   first, which is not subject to those bot walls; Jikan remains the fallback.
2. **Probe from the Worker itself**:
   `https://<worker>/diag/search?q=frieren&k=<DIAG_KEY>` returns per-source
   `ok/error` + timing, plus the running build id — this shows exactly which
   upstream is failing with what status. The route is disabled (404) unless
   `DIAG_KEY` is set, because it drives outbound requests on the bot's quota.
3. **Check logs**: `npx wrangler tail` — every search logs one line per source
   attempt (`jikan:ok(20)`, `mal-official:MAL 403`, …).
4. The health route `/` shows the deployed build id — confirm your deploy
   actually went out.

## Development

```sh
npm run typecheck   # tsc --noEmit
npm test            # vitest (tz conversion, re-ranking, loop math, layout, link validation)
npm run dev         # wrangler dev (local)
npm run migrate:local
```
