# Velora-Server (NAS)

Gemeinsame Bibliothek für Workouts und Strecken, Nutzerprofile mit FTP, Favoriten pro Nutzer und Fahrtenspeicher.
Die Weboberfläche läuft im Browser, die Tablet-App synchronisiert sich mit diesem Server.

**Kein Passwortschutz.** Nur im Heimnetz betreiben, keinen Port ins Internet freigeben.

## Starten (Docker auf der ThinkStation)
```bash
git clone https://github.com/<DEIN-NAME>/velora-server.git
cd velora-server
docker compose up -d --build
```
Dann im Browser `http://<IP-der-ThinkStation>:18420` öffnen. Die Daten liegen im Ordner `data/` neben der Compose-Datei. Dieser Ordner ist dein Backup.

Ohne Docker (Node.js 18 oder neuer): `node server.js` (Port per `PORT` (Standard 8080, im Container auf 18420 veröffentlicht, änderbar mit `RT_PORT`), Datenordner per `DATA_DIR`).

## Tests
`npm test`.

## Hinweise
- **Workouts aus FIT-Dateien:** Im Reiter Workouts mit „FIT importieren“ lassen sich mehrere Garmin-Workout-Dateien auf einmal wählen. Prozent-Ziele werden übernommen, Watt-Ziele mit der FTP des gewählten Nutzers umgerechnet, Wiederholungen aufgelöst. Aufgezeichnete Fahrten (Aktivitäten) werden abgelehnt.
- Zwei Nutzer sind vorab angelegt („Fahrer 1“, „Fahrer 2“). Umbenennen unter **Profil**.
- Die Routenberechnung ruft vom Server aus brouter.de auf. Der Server braucht dafür Internet.
- Die Karte der Weboberfläche lädt Kacheln und das MapLibre-Skript aus dem Internet.
- Update: `git pull` und `docker compose up -d --build`. Die Daten im Ordner `data/` bleiben erhalten.

## App-Update über GitHub

Die App kann sich selbst aktualisieren. Der Server holt dafür die neueste APK aus den GitHub-Releases des (privaten) Repos `user231231/velora-app` und reicht sie an die App weiter; das Token liegt nur auf dem Server.

1. GitHub: Einstellungen → Developer settings → Fine-grained personal access token. Nur das Repo `velora-app`, Berechtigung „Contents: Read-only“.
2. Auf dem NAS neben der `docker-compose.yml` eine Datei `.env` mit `GITHUB_TOKEN=<token>` anlegen, dann `docker compose up -d --build`.
3. Endpunkte: `GET /api/app/latest` (Build-Nummer, Größe) und `GET /api/app/apk` (Datei, wird einmal geladen und unter `data/app/` zwischengespeichert).

## Workout-Kategorien

Die Weboberfläche zeigt Workouts als Kategorie-Kacheln (Favoriten, Dauer, Art des Trainings). Eigene Kategorien lassen sich anlegen, umbenennen, löschen und Workouts manuell zuordnen. API: `GET/POST /api/categories`, `PUT/DELETE /api/categories/:id` (Körper `{name, workoutIds}`), gespeichert in `data/categories.json`.

Workouts und Kategorien lassen sich einzeln oder per Mehrfachauswahl löschen (`POST /api/workouts/bulk-delete`, `POST /api/categories/bulk-delete`, Körper `{ids:[…]}`); eingebaute Workouts bleiben geschützt. Der FIT-Import erkennt Duplikate am Inhalt (gleiche Abschnitte, unabhängig vom Namen) und akzeptiert `?category=<id>`, um importierte Workouts direkt einer Kategorie zuzuordnen.

## Einordnung der Workouts

Die Regeln stehen allein in `classify.js`; Weboberfläche und App zeigen nur an. `GET /api/workout-categories` liefert Titel, Farben und Icon-Namen, `GET /api/workouts` je Workout `type` (wirksame Trainingsart), `autoType` (Regel), `pinned` (manuell festgelegt) und `durationCat`. Trainingsarten: Regeneration, Ausdauer, Tempo & Sweet Spot, Schwelle, VO2max & Sprint, jedes Workout hat genau eine. Dazu die rein manuelle Art "Sonstige Workouts" (other): wird nie automatisch vergeben, diese Workouts erscheinen in keiner Dauer-Kategorie. Sweet Spot und Schwelle brauchen zusammenhängende Blöcke (Sweet Spot 76 bis 97 % FTP, mindestens 6 Minuten am Stück, zusammen 12 Minuten; Schwelle 95 bis 106 % FTP, 5 Minuten am Stück, zusammen 10 Minuten). `PUT /api/workouts/:id/type` legt die Art manuell fest (`{type: null}` = automatisch). Ein FIT-Import mit `?category=<Trainingsart>` legt sie ebenfalls fest.

## Trainingspläne

Ein Plan ist eine geordnete Abfolge vorhandener Workouts (`plans.json`), für alle Nutzer sichtbar. Der Fortschritt (aktiver Plan, erledigte Einträge) gehört dem jeweiligen Nutzer (`planprogress.json`). Einträge haben eine feste ID, daher bleibt der Fortschritt beim Bearbeiten erhalten; wird ein Workout gelöscht, bleibt der Eintrag als „Workout fehlt“ stehen.

API: `GET/POST /api/plans`, `PUT/DELETE /api/plans/:id` (Körper `{name, description, entries:[{workoutId, note, section}]}`), `POST /api/plans/parse` (Textliste → Vorschau mit Treffern), `GET /api/users/:id/plan-progress`, `PUT /api/users/:id/active-plan` (`{planId|null}`), `PUT /api/users/:id/plan-progress/:planId/:entryId` (`{done}`), `DELETE /api/users/:id/plan-progress/:planId`.

Textformat für den Import: optional am Anfang Kopfzeilen `Name:`, `Untertitel:`, `Beschreibung:`, `Tags:` (mit Komma getrennt), `Stufe:`, `Wochen:`, `Stunden pro Woche:` (werden in die Felder übernommen; Pläne speichern `subtitle`, `tags`, `level`, `weeks`, `hoursPerWeek`), danach pro Zeile ein Workout-Name, optional ` | Notiz`; Zeilen mit `#` setzen einen Abschnitt (z. B. `# Woche 1`), Leerzeilen werden ignoriert. Die Weboberfläche zeigt vor dem Anlegen eine Vorschau, in der Zeilen ohne Treffer zugeordnet oder übersprungen werden können.

## Erfolge und Level

Die App berechnet Erfolge und Level selbst aus den Einheiten und gleicht sie über das NAS zwischen Geräten ab. Der Server vereinigt nur: `GET /api/users/:id/achievements` liefert den Stand, `POST` mit `{sessions, awards, shown, ftpEvents, catalogVersion}` führt ihn mit dem gespeicherten zusammen und gibt das Ergebnis zurück. Einheiten und Vergaben werden nie überschrieben oder entzogen. Ablage: `data/achievements/<nutzer>.json`, beim Löschen eines Nutzers wird die Datei mit entfernt.
