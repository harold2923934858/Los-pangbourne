# Los Pangbourne Online

This folder is the whole multiplayer game: a small Node.js server plus the game page it hands out.
Nothing to install apart from Node.js itself. The server uses plain WebSockets that are built into Node, so there's no Socket.io package to download or keep up to date.

The server keeps the official copy of everyone's position, health, money, kills, deaths, robberies and wanted level. It checks what each player's game tells it (how far you can move, how fast you can shoot, how much one robbery can pay) so nobody can simply cheat. Profiles (money, stats, cars, outfit, last position) are saved in the `data` folder under each username.

## The password
Everyone types the game password on the join screen. It's **FROSTY** (capitals don't matter).
To change it, set an environment variable called `GAME_PASSWORD` on your host (Render: Environment; Railway: Variables), or on your own computer run `GAME_PASSWORD=newword node server.js` (Mac) or `set GAME_PASSWORD=newword && node server.js` (Windows). Set it to nothing to let anyone in.

Your friends need nothing but the link and the password: no download and no account.

## 1. Play on your own computer

1. Install Node.js 18 or newer from https://nodejs.org (the "LTS" button).
2. Unzip this folder somewhere, for example your Desktop.
3. Open a terminal in the folder:
   - Windows: open the folder, click the address bar, type `cmd` and press Enter.
   - Mac: right-click the folder in Finder, choose "New Terminal at Folder".
4. Type `node server.js` and press Enter. You should see `Los Pangbourne server on http://localhost:3000`.
5. Open http://localhost:3000 in Chrome. Type a username and the password (FROSTY), choose a character and press **Join**.
6. To test with two players on one computer, open a second browser (or a private window) at the same address and join with a different username.
7. Friends on the same Wi-Fi can join too: find your computer's local IP address (Windows: `ipconfig`; Mac: System Settings, Wi-Fi, Details) and they open `http://THAT-ADDRESS:3000`.

Stop the server with Ctrl+C. Everyone's progress is saved first.

## 2. Host it for free so friends can join from home

You need a free GitHub account. Make a new repository, then upload everything in this folder (server.js, package.json, README.md and the `public` folder) with "Add file", then "Upload files".

### Render (free web service)
1. Sign up at https://render.com with your GitHub account.
2. New, then Web Service, then pick your repository.
3. Runtime: Node. Build command: leave empty (or `npm install`). Start command: `node server.js`. Instance type: Free.
4. Press Create. After a minute you get an address like `https://los-pangbourne.onrender.com`. Send that and the password to your friends.

Two things to know about Render's free plan: the server goes to sleep after 15 minutes with nobody on it (the first person to visit wakes it, which takes about 30 seconds), and its disk is wiped whenever it restarts, so saved profiles reset. To keep saves, add a Render Disk (paid), mount it at `/data`, and add an environment variable `DATA_DIR` = `/data`.

### Railway (free trial credit, then cheap)
1. Sign up at https://railway.app with your GitHub account.
2. New Project, then Deploy from GitHub repo, then pick your repository. Railway spots Node and runs `npm start`.
3. Settings, Networking, Generate Domain. That's the address for your friends.
4. To keep saves between restarts: right-click the service, Attach Volume, mount path `/data`, then add the variable `DATA_DIR` = `/data`.

## Settings (environment variables)
- `PORT`: the port to listen on (hosts set this for you; 3000 by default).
- `MAX_PLAYERS`: how many can join at once (32 by default; tested with 16).
- `DATA_DIR`: where profiles and the all-time leaderboard are saved (`./data` by default).

## What's shared online
Everyone sees each other walking, driving, getting in and out of cars, shooting, punching, robbing shops, wanted stars, the police cars chasing each player, deaths and respawns. Trains, buses and the time of day run off the server's clock, so everyone sees the same ones. Chat with T, hold Tab for the scoreboard, and the pause menu shows the all-time leaderboard.

Pedestrians, traffic and shopkeepers are run by each player's own game, so they won't be in exactly the same places for everyone.

Updating the game: replace `public/index.html` with a newer copy and restart the server.
