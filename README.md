# Web Lobby (React + Express)

Echtzeit-Spiellobby mit **React** (Vite, TypeScript, Zustand) im Frontend und **Node.ts (TypeScript), Express 5 + WebSockets (`ws`)** im Backend.
Portierung von [Daweenci/Web_Lobby](https://github.com/Daweenci/Web_Lobby): Das Go-Backend wurde komplett in Node.js/TypeScript mit Express neu geschrieben, das React-Frontend und das WebSocket-Protokoll sind unverändert.

## Features (WebSockets mit React)

| Anforderung | Umsetzung |
|---|---|
| Echtzeit-Updates von Daten | Lobby-Liste (`lobby_list`) und Lobby-Zustand (`lobby_updated`: Spieler, Bereit-Status) werden an alle Clients gepusht |
| Live-Benachrichtigungen bei neuen Einträgen | Freundschaftsanfragen (`friend_request_received`), Lobby-Einladungen (`invite_received`), Online-/Offline-Status von Freunden, neue private Nachrichten (`private_message`) |
| Kollaboratives Bearbeiten | Gemeinsamer Lobby-Chat und privater Chat zwischen Freunden, jeweils mit „schreibt gerade…“-Anzeige (`player_typing`, `private_typing_status`), gemeinsamer Bereit-Status |
| Live-Aktualisierung ohne Neuladen | Alles läuft über eine dauerhafte WebSocket-Verbindung (`/ws`), REST nur für Login/Registrierung |

## Struktur

```
client/            React-Frontend (Vite)
server/
  schema.sql       SQLite-Schema
  tsconfig.json    TypeScript-Konfiguration (nodenext / ES2022)
  tests/           Automatisierte Integrations- und Unit-Tests
  src/
    types.ts              Domänen-, Protokoll- und Worker-Typen
    index.ts              Express-5-App, HTTP-Server, statische Auslieferung des Builds
    middleware/logger.ts  HTTP-Logging-Middleware ohne Body-/Cookie-Ausgabe
    auth.ts               POST /login, /register, /auth/refresh, /auth/logout
    session.ts            Cookies setzen/lesen, erlaubte Origins
    refreshTokenStore.ts  Refresh-Tokens (gehasht in SQLite, Rotation)
    websocket.ts          WebSocket-Server, Authentifizierung, Message-Routing
    handlers.ts           Lobby-, Freundes-, Chat- und Einladungs-Logik
    broadcasting.ts       Push an Lobby-Mitglieder / alle Clients
    state.ts              In-Memory-Zustand (Lobbys, aktive Spieler, Einladungen)
    database.ts           async DB-Zugriff (läuft im Datenbank-Worker)
    passwords.ts          bcrypt-Hashing (läuft im Passwort-Worker-Pool)
    workers/              WorkerPool, dbWorker.ts, passwordWorker.ts (worker_threads)
    db.ts, playerStore.ts, friendsStore.ts  synchrone SQLite-Zugriffe, nur im Datenbank-Worker
    jwt.ts, util.ts, messageTypes.ts
```

## Setup

Voraussetzung: Node.js 22+

```bash
npm install
npm run install:all
cp server/.env.example server/.env   # JWT_SECRET setzen, ggf. ALLOWED_ORIGINS
```

## Starten & Testen

Entwicklung (TypeScript-Server auf :4000 mit `tsx watch`, Vite auf :5173):

```bash
npm run dev
```

Produktion (Backend-TypeScript und React-Client bauen, Express liefert alles auf :4000 aus):

```bash
npm run build
npm start
```

Tests (kompiliert Backend-TypeScript und führt die Testsuite in `server/tests/` eigenständig ohne vorherigen Client-Build aus):

```bash
npm test
```

## WebSocket-Protokoll

Login und Registrierung setzen zwei `HttpOnly`-Cookies (`SameSite=Strict`, in Produktion `Secure`): ein Access-Token (JWT, 15 min, `Path=/`) und ein Refresh-Token (zufällig, 14 Tage, bei jeder Erneuerung verlängert, `Path=/auth`, gehasht in SQLite). Der Client-Code sieht die Tokens nie. Beim WebSocket-Handshake auf `/ws` prüft der Server `Origin` (sonst 403) und das Access-Token (sonst 401) und schickt danach sofort `welcome` (Spieler, Lobbys, Freunde, offene Anfragen). Ist das Access-Token abgelaufen, ruft der Client `POST /auth/refresh` auf (rotiert das Refresh-Token; Wiederverwendung eines alten Tokens sperrt die Sitzung) und verbindet sich neu. `POST /auth/logout` sperrt die Sitzung und schließt ihre Verbindung (Code 4000). In der Entwicklung leitet Vite `/login`, `/register`, `/auth` und `/ws` an den Server weiter, damit Client und API denselben Origin haben.
Alle weiteren Nachrichten sind JSON mit einem `type`-Feld; die Liste steht in `server/src/messageTypes.ts` bzw. `client/src/structs.tsx`.
