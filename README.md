# 🎱 MC Tambola Plus

Multiplayer Housie (Tambola/Bingo) for Android. The host runs a local HTTPS server directly on their phone via Node.js Mobile — players join from their own phones over Wi-Fi using any browser. No internet, no accounts, no cloud.

---

## Features

- **Host on your phone** — Node.js server runs inside the Android app, no external server needed
- **Players join via browser** — any phone on the same Wi-Fi opens the game URL
- **Real-time gameplay** — WebSocket-based sync across all devices
- **Manual & auto number calling** — call one at a time or set a timer (1–30 seconds)
- **Full prize system** — Early Five, Top Line, Middle Line, Bottom Line, Corners, Full House
- **Prize claim validation** — server verifies claims against called numbers before notifying the host
- **Ticket generation** — valid Tambola tickets auto-generated for each player
- **Player management** — assign tickets, kick or ban players
- **Cast / TV mode** — open `cast.html` on any TV browser or Chromecast to show the live number board on a big screen
- **Rejoin support** — host and players can reconnect if they drop
- **Game persistence** — state saved to disk, survives server restarts
- **HTTPS + WSS** — encrypted local connections, self-signed certificate included

---

## How It Works

```
┌─────────────────────────────────────────────────────────────┐
│  Host's Android Phone                                        │
│  ┌─────────────────┐    ┌──────────────────────────────┐    │
│  │  Capacitor      │    │  Node.js Mobile (port 3443)  │    │
│  │  WebView        │◄──►│  HTTPS + WebSocket server    │    │
│  │  (caller.html)  │    │  Serves game HTML + API      │    │
│  └─────────────────┘    └──────────────┬─────────────┘    │
└────────────────────────────────────────│──────────────────┘
                                         │  Wi-Fi (LAN)
              ┌──────────────────────────┼──────────────────┐
              │                          │                    │
        Player 1                    Player 2             TV / Cast
    (phone browser)             (phone browser)       (cast.html)
```

---

## Getting Started

### Prerequisites

- Android Studio (Hedgehog or later)
- JDK 21
- Node.js 18+
- Android SDK 35

### Build

```bash
# Install dependencies
npm install

# Sync web assets + Node.js server into the Android project
npm run build:android

# Open in Android Studio
npx cap open android
```

Then build and run the debug APK from Android Studio, or:

```bash
cd android
./gradlew assembleDebug
# APK → android/app/build/outputs/apk/debug/app-debug.apk
```

---

## Usage

### Hosting a Game

1. Open the app → tap **Host Game**
2. Wait ~10 seconds for the Node.js server to start
3. Enter a game name and PIN → tap **Create Game**
4. Share your IP with players (tap **📋 Copy IP**)
5. Assign tickets, start the game, call numbers

### Joining as a Player

1. Open the app → tap **Join Game**
2. Enter the host's IP address (shown on the host's screen)
3. Select the game from the list → enter your nickname

### Cast / TV Mode

1. On the host dashboard, tap **📺 Cast URL** to copy the cast link
2. Open the link on a TV browser, Chromecast, or any second screen
3. The cast page shows the live number board, current number, and prizes

> **First time on a player/cast device:** the browser will show a certificate warning (self-signed cert). Tap **Advanced → Proceed** to continue. This happens once per browser session.

---

## Project Structure

```
├── server.js              # Node.js game server (HTTPS + WebSocket)
├── public/
│   ├── launch.html        # App entry — Host / Join / Rejoin
│   ├── caller.html        # Host dashboard
│   ├── index.html         # Player view
│   └── cast.html          # TV / cast display
├── nodejs/
│   ├── server.js          # Copy of server.js bundled into APK
│   └── public/            # HTML files served by Node.js server
├── android/               # Capacitor Android project
├── capacitor.config.json
└── package.json
```

---

## Tech Stack

| Layer | Technology |
|---|---|
| Android wrapper | [Capacitor 5](https://capacitorjs.com/) |
| In-app server | [Node.js Mobile](https://github.com/nodejs-mobile/nodejs-mobile) via [capacitor-nodejs](https://github.com/hampoelz/capacitor-nodejs) |
| Transport | HTTPS + WebSocket (WSS) — built-in Node.js modules only, no external deps |
| Frontend | Vanilla HTML / CSS / JS |
| Android build | AGP 8.5.2 · Gradle 8.7 · SDK 35 · JDK 21 |

---

## Prizes

| Prize | Condition |
|---|---|
| Early Five | First to mark any 5 numbers |
| Top Line | All numbers on the top row |
| Middle Line | All numbers on the middle row |
| Bottom Line | All numbers on the bottom row |
| Corners | All 4 corner numbers of the ticket |
| Full House | All 15 numbers on the ticket |

---

## License

MIT
