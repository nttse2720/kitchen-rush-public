# kitchen-rush
Web based cooking game to test clicking and typing multi tasking capabilities
- by Chong Bao

## How the project is laid out

| Path | What it is |
| --- | --- |
| `public/index.html` | The whole game (single file). Served as static assets. |
| `src/worker.js` | Cloudflare Worker: Google sign-in, unique chef names, cloud saves, round validation, leaderboards. Only `/api/*` and `/auth/*` run it. |
| `wrangler.jsonc` | Worker + static assets + D1 database config. The Worker name must stay `kitchen-rush-public`. |
| `test/` | Backend tests (`npm test`) using a SQLite stand-in for D1. |

## Leaderboard and accounts

- **Guests** play exactly as before; progress is kept in the browser's local storage and never appears on a board.
- **Signed-in players** (Google) get a unique chef name and a cloud save. The chef's outfit, hat stars, patches, upgrades, stats and round history are stored in the database, so signing in on any device restores the chef. The only thing a browser stores is an opaque login token cookie.
- If a device and the cloud save differ at sign-in, the player picks which to keep.
- Privacy: only a hash of the Google account id is stored (the sign-in asks for the `openid` scope only, so no email or profile). The chef name, outfit and stats are public.

### Boards

| Board | Ranked by |
| --- | --- |
| Rating | **Chef Rating** = prestige points (200 per rank, plus progress to the next rank, up to 1,000) + the average of your three best round scores |
| Prestige | Rank, then lifetime dishes served |
| Speed | Best orders per minute in a round |
| Typing | Best WPM in a round, only counted at 90%+ accuracy |
| Chopping | Best average taps per second in a round (15+ taps) |
| Multitask | Most orders in progress at once |
| Combo | Longest streak without a burn or lost order |

The round boards also have a **This week** view. **Round score** = dishes served x 10 + orders/min (max 12) x 25 + WPM x accuracy² x 1.2 + chop speed x 10 + most orders at once x 15 + stars x 40 - burns x 25 - lost orders x 30 - cold dishes x 15.

### Cheating

Scores are computed in the player's browser, so they cannot be fully trusted. The server rejects rounds that are not humanly possible (typing over 200 WPM, chopping over 13 taps/s, sub-quarter-second command responses, orders per minute that do not match dishes served, rounds submitted faster than they could be played, and so on) and clamps prestige to what the number of shifts played allows. A determined cheater can still submit believable numbers. To remove someone:

```sh
curl -X POST https://kitchen-rush-public.nttse2720.workers.dev/api/admin/ban \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"SomeChefName"}'          # add "banned": false to undo
```

## One-time Cloudflare setup

1. **Deploy settings.** In the Worker's **Settings → Build**, leave the build command empty and set the deploy command to `npx wrangler deploy`. `package.json` makes the build install a recent Wrangler.
2. **Database.** `wrangler.jsonc` declares a D1 database named `kitchen-rush-db` with no id, so Wrangler creates it on the first deploy and the Worker creates its tables on first use. If the deploy complains about the database, create it yourself (**Storage & databases → D1 → Create**, name `kitchen-rush-db`) and add `"database_id": "<id>"` to the `d1_databases` entry.
3. **Google sign-in.**
   1. In Google Cloud Console, create or pick a project. Open **APIs & Services → OAuth consent screen**, choose *External*, fill in the app name and a support email, and **publish the app to production** (no sensitive scopes are used, so no review is needed; while in "testing" only listed test users can sign in).
   2. **Credentials → Create credentials → OAuth client ID → Web application.** Add this authorized redirect URI (and one for any custom domain you add later):
      `https://kitchen-rush-public.nttse2720.workers.dev/auth/google/callback`
   3. Copy the client ID and client secret.
4. **Secrets.** In the Worker's **Settings → Variables and Secrets**, add `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and (optional, for banning) `ADMIN_TOKEN`. Use *Secret* for the last two. Redeploy once so they take effect.

Until the Google values exist, the game still works and the boards are browsable; the Sign in button is simply hidden.

## Sharing

The share button (bottom bar of the hub, and the end-of-shift screen) opens a sheet with Copy link, the device's own share menu where available, Email, Gmail, Telegram, Facebook, WhatsApp, X, Reddit, LinkedIn and Text. The message is personalised: signed-in chefs share their Chef Rating and position, guests share their rank, and after a shift the round's speed and WPM.

Link previews (Facebook, Telegram, WhatsApp, etc.) come from the Open Graph tags in `public/index.html` and the card image `public/og.png`. The image URL there is absolute and currently points at `https://kitchen-rush-public.nttse2720.workers.dev/og.png`; if you add a custom domain, update the `og:image` and `twitter:image` tags.

## Daily challenge

The **Daily** tab serves one long recipe per UTC day (a lasagna, pot pie, pad thai and so on, 24 in rotation) and every chef gets the same one. For the run every tool in the kitchen is unlocked, there is a single order and no timer: the clock stops when the dish is served. Each burn adds 10 seconds and each cold dish adds 8, and the lowest final time wins. Recipes are written by hand in `DAILY` in `public/index.html` using the same step builders as the normal dishes (`chop`, `prep`, `cook`, plus a final "build" stage that unlocks once every ingredient is prepped).

Signed-in chefs submit their best time per day to the `daily` table. The board can be switched between everyone and friends. Friends are one-way follows added by exact chef name (`friends` table), and tapping a row compares your run with theirs (time, penalties, chop speed, typing, actions per minute). Guests can play; their time stays on the device and is sent once they sign in. Times are plausibility-checked on the server (minimum time, speed limits, penalties computed server-side) but come from the browser, so like the other boards it is friendly competition.

## Tests

```sh
npm test
```

## Kitchen colours

The whole UI and the chef's kitchen use a stainless-steel palette by default. Extra kitchen colours (black, navy, mint, rose, violet, yellow, wood, gold) are bought in the Shop tab. The choice is stored in `cfg.kitchen`, owned colours as `own["kitchen:<id>"]`, and both sync with the account. Themes are CSS variables on `:root` / `[data-kitchen="<id>"]`.

## Past daily challenges and the late leaderboard

Any of the last 14 daily challenges (the history window is kept shorter than the 24-day rotation used before 2026-12-14, so no recipe shows up twice in it) can be played from the Daily tab (use the arrows). A run submitted on the day (with a 20 minute grace after UTC midnight) goes on the original board. Anything after that goes on a separate **Late** board for that day (stored in the `daily_late` table, `GET /api/daily?day=&board=late`), so original rankings never change. Each board keeps a player's best time.

## Licence, credits and privacy

Code is MIT licensed (see `LICENSE`). Art and sounds are original (SVG and Web Audio generated in code); the Fredoka font is under the SIL OFL 1.1. `public/privacy.html` (linked from the Shop tab) explains what is stored for signed-in players. Before promoting the game, search app stores and trademark databases for existing games named "Kitchen Rush".

## Daily recipes never repeat

Days before 2026-12-14 use the original 24 recipes. From that day on, each daily challenge is a generated variant (base recipe + flavour + extra part + twist, see `dailyVariant` in `public/index.html`). Days step through every one of the 7,680 combinations exactly once before any repeats (about 21 years), so no day ever reuses an earlier recipe. Recipe ids look like `lasagna_a3e7t2`. To extend the cycle, add flavours/extras/base recipes (any change to the pools reshuffles future days, so only do it before the first generated day, or move `DAILY_CUT`).

## Menu Planner and profitability

Once every dish is unlocked, the Shop sells a Menu Planner ($400). It adds On/Off toggles in the Menu tab so players choose which dishes customers order (minimum 2, no maximum). The Stats tab has a "Menu profitability" section: per dish average pay, hands-on time and profit per minute (measured after 3 cooks, estimated from the recipe before that), the profit of the current menu, and the best menu for every menu size (exact, via Dinkelbach iteration). Saved as `save.menu` plus per-dish `dn`/`de`/`ds` counters, all synced by the worker.

## Daily dishes on the menu

After finishing a daily challenge (result screen, or the Daily tab for that day), players can add the dish to their normal menu. The recipe is rebuilt by `menuDish`: chops/repeats are capped, the last optional parts are dropped while the estimated hands-on time is above 38s, and price/patience/stars are derived from the remaining work. Needs the stations the (simplified) recipe uses. Saved as `save.dx` (`d<YYYYMMDD>` ids), included in Menu Planner/profitability, and removable from the Menu tab.

## Tutorial

`runTour` is a small spotlight engine (dimmed screen, highlighted element, step card). `startHubTour` walks through the header and every tab on first launch; `startGameTour` runs paused on the first shift(s) and explains the HUD, orders, ingredients, stations, chopping, actions, burning and plating (wording differs for touch vs keyboard). The **?** button opens a menu to replay either tour or read the quick rules. Existing players with 3+ shifts do not get the kitchen tour automatically.

## Fitting the kitchen on every phone

`fitKitchen()` (phones, and any window up to 600px wide or 520px tall) measures the real free space under the order rail and picks the column count that gives the biggest cells, so the whole kitchen is always on screen with no scrolling. It then sets `data-d` (1 roomy, 2 compact, 3 tiny) to shrink station content, and adds `.tight` to shrink the HUD, order tickets and action tray when needed. It re-runs on rotation and when the Safari toolbars change the viewport. Checked at the visible sizes (CSS px, with Safari bars) of: SE 1 (320x454), SE 2/3 and 8 (375x553), X/12 mini (375x640), 12/13/14/16e (390x664), 14 Pro/15/16 (393x660), 16 Pro/17 (402x690), XR/11/Plus (414x712), Air (420x720), Pro Max (430-440 wide).

Touch controls: hold an ingredient for a moment to grab it, then tap a glowing station to place it; a short tap sends it to a free station. Every station action is a gesture done right on the station, and its icon shows which: ↻ circle (stir, whisk, rotate, assemble, roll…), ↕ wiggle up and down (shake, sauté, knead, stack), ↔ swipe sideways (flip, layer), 👆 tap (mash, mince), 👆👆 double tap (fry, grill, toast, bake, roast, rest) and 👇 press and hold for a quarter second (sear). With 4 or more open orders the tickets shrink to icons so they all fit on screen. Finished orders: swipe the ticket up to serve it. Nothing is dragged, so there is no conflict with the iOS edge gestures.

The order rail is sized for the tallest ticket the current menu can produce (`railFit` inside `fitKitchen`), so ingredients and tickets are never clipped and the kitchen below does not jump when orders come and go. When space is short the chef scene is hidden first, then the HUD, tickets and tray tighten.

## Daily day follows the player's clock

"Today" for the daily challenge is the player's own calendar day, so someone in the US never sees tomorrow's challenge early. The client sends its timezone offset (`tz`, minutes) with daily requests; the server uses it to decide which day is "today" (on-time board) and which are late, and still refuses days that have not started anywhere yet. Recipes are chosen from the date string, so everyone on the same date gets the same dish.

## More to buy (endless progression)
- **Performance upgrades** after the equipment: Combo Coach, Ninja Knives and Premium Pricing.
- **Michelin Stars** unlock once every upgrade is maxed: up to 25, each +3% on every payout, each costing more than the last.
- **Cosmetics**: premium colours, new hats and accessories, wall décor and kitchen pets. Some need Michelin stars.
- A **Next goal** banner at the top of Shop and Style always shows the cheapest thing you can't afford yet.


## Restaurants (tycoon mode)

The **Venues** tab lets you buy extra restaurants (up to 24, each one pricier). Each plot of land fits 8 restaurants, arranged in a ring in the Visit view; you start with one plot and can buy two more. Each has its own menu (from dishes you own; equipment upgrades add slots), an executive chef you can hire and upgrade, and equipment that wears down. A restaurant with a chef earns money in real time, even while you are away, and stores up to 8 hours of income until you collect it. Mishaps (fire, inspector, broken freezer, burst pipe) pause income until you pay the fee or work a shift there yourself, which also adds condition. Everything is stored in the normal save (`rest`), validated server-side by `cleanRest`, and timers are computed from timestamps when the game opens, so nothing runs on a server.

### Locations and marketing

Each restaurant is built in a location (downtown, beachfront, farmland, desert highway or mountain lodge). Location sets the build price, base customer demand, menu price level and wear. Customers also depend on advertising: with no ads a restaurant earns about 60 percent of its potential, and five ad channels (flyers, social media, radio, billboard, street festival) add demand with diminishing returns when stacked. Each channel's strength depends on the location, and ad cost scales with the restaurant's earning power, so the best mix differs per place. Each location also has an amenity upgrade (3 levels) with a small perk.

Environment is per plot of land: the first restaurant you open picks the environment for plot 1, and buying more land means choosing that plot's environment (land price also varies by environment). All 8 restaurants on a plot share it.

### Steaming

A Bamboo Steamer (shop item, 2 levels) is a new cooking station. Steamed dishes: Pork Bao, Lotus Leaf Rice, Soup Dumplings, Steamed Fish and Dim Sum Basket. Type or double tap `steam` to start, then `vent` (swipe) on the delicate ones to release steam before it overcooks.

### Viewing other chefs' venues
Open a chef from the leaderboard and tap **View venues** to tour their restaurants: a land map (when they own more than one plot), the town view and the live kitchen cam. It is read-only and never touches your own save.

### Health grades and food poisoning
Each restaurant has a health grade (A to F) from its condition. An unpaid Health Inspector fine turns into a **Food poisoning outbreak** after 3 hours (bigger fee, extra damage). Diners at D and F places, and sometimes the chef, throw up in the town view and kitchen cam.

### Cartoon animation pass
The kitchen cam chef now has outlines, blinking, moods (happy, worried, panicked, sick), squash and stretch and a wobbling toque. At a pop-up prep table the chef actually makes each dish: slicing fish, shaping nigiri and rolling maki, tossing pizza dough, stacking burgers, pleating dumplings, flipping food in a flaming pan, stirring a pot, loading the oven and lifting the steamer lid. Customers hop up to the window, town walkers bounce, buildings squash when tapped and doors glow when people go in.

### Tacos
**Street Taco** is free from the start (also granted to existing saves). Four variations are bought from the Menu tab: Black Bean ($80), Carne Asada ($130), Baja Fish ($220, needs the Fryer) and Al Pastor ($260, needs the Grill).

## Menu variations
Dishes can be variations of a base dish. The four taco types carry `par:'taco'`, and a daily-challenge dish added to the menu is matched to a base dish by name keywords (`FAM_RE`) (`dxParent`). The Menu tab and the restaurant menu picker list each variation under its base dish. A daily variation can be used even when the base dish is still locked. When a menu holds only one dish, its owned variations are mixed into the orders, like the cheeseburger extras. The restaurant menu picker updates its buttons in place so it keeps its scroll position.

## Restaurant town look
Each restaurant's name plate is a neon sign in a colour picked from its id, and the side "EAT" sign is gone. Behind each building is a painted scenic backdrop (`SCN` in `restVisit`): five scenes per environment, picked per restaurant with a sky (day, sunset, dusk, dawn) so neighbours differ.

## Dishes
Taco types (`hid:1`) are not on any menu. They are served as orders only when Street Taco is the only item on a menu, as long as the kitchen has the needed stations. Players who had bought them were refunded. Other variations come from daily-challenge dishes (`FAM_RE`).

## Island map
Up to 5 plots (`LAND_MAX`, 40 restaurants) sit on an island drawn by `islandMap`. The visit map, the land-buy picker and the move picker all use it. Buying land previews the chosen landscape on the next plot, and the picker flags environments you already own. "Move restaurants" changes a plot's environment for a fee (`moveFee`) with a truck animation. The worker caps match (5 plots, 40 restaurants).

## Plot ground
Inside a plot the whole ground is painted with the same landscape as that plot's region on the island map (city blocks, beach sand and palms, fields, dunes, snow and pines). Each restaurant's lot is painted per environment (paving, boardwalk, dirt, sand, rock path) and the per-restaurant scenic backdrops are gone.

## Desserts
Nine new dessert dishes (donuts, brownies, cupcakes, cookies, churros, cheesecake, crepes, tiramisu, creme brulee). Daily-challenge dishes with matching names are grouped under them as variations. Toasts now show above modals.

## Menu sections
The Menu tab and the restaurant menu picker group dishes into Appetizers, Entrees, Sides and Desserts. Variations sit under their parent; unmapped daily dishes are sorted by name.

## Island outline
The island coastline follows the outline of a real island (Sri Lanka), smoothed and roughened. Plots are carved out of that shape.
