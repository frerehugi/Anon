# Plan: Herkunft des ERC-8004-Feedbacks (Selbstbewertung und Verflechtung)

Stand: 2026-12-17. Status: **gebaut und getestet (115 Tests), noch kein bezahlter Lauf.** Bedienung: Abschnitt 8. Ziel: den Befund "7,788 Agenten haben Feedback, aber nur 27 von fünf oder mehr verschiedenen Clients" belastbarer machen. Bisher zählen wir verschiedene Clients. Wir wissen nicht, ob ein Client der Besitzer selbst, ein verbundener Agent oder eine frische Wegwerf-Adresse ist.

## 1. Fragen

1. Welcher Anteil der Feedback-Clients ist der **Besitzer** oder die **Agent-Wallet** des bewerteten Agenten (Selbstbewertung)?
2. Welcher Anteil sind **Besitzer anderer registrierter Agenten** (gegenseitige Bewertung unter Registrierten)?
3. Wie viele Clients sind **Verträge** und wie viele **Adressen**, und wie aktiv sind sie (Zahl ausgehender Transaktionen, `nonce`)?
4. Wie viele Agenten haben "unabhängiges" Feedback im engen Sinn: von mindestens 3 verschiedenen Clients, die weder Besitzer noch Agent-Wallet noch Besitzer anderer Agenten sind und mindestens 10 Transaktionen hinter sich haben?
5. Was steht in den Einträgen? (Tags wie `settled` oder `chainstack.celo` deuten auf **automatische Quittungen** statt Meinungen.)

"Nicht verbunden" heißt nicht "unabhängig": wer will, kann frische Adressen nutzen. Das Ergebnis ist eine **Untergrenze der Verflechtung**, kein Beweis der Unabhängigkeit. Das steht in jeder Aussage.

## 2. Was ich geprüft habe (nur Lesen, ohne Bezahlung)

Am 2026-11-29 auf Celo Mainnet über den öffentlichen Knoten abgefragt, Registry `0x8004BAa17C55a88189AE136b182e5fdA19dE9b63`:

- `readAllFeedback(uint256 agentId, address[] clientAddresses, string tag1, string tag2, bool includeRevoked)` **existiert** und liefert sieben parallele Listen (`clients`, `feedbackIndexes`, `values`, `valueDecimals`, `tag1s`, `tag2s`, `revokedStatuses`). Mit leerer Client-Liste kommen alle Einträge.
- Agent 9903: **214 Einträge, 75.776 Byte Antwort**, das sind rund **354 Byte pro Eintrag**. Erster Eintrag: Wert 100, Dezimalstellen 0, `tag1="settled"`, `tag2="chainstack.celo"`. Ein Agent ohne Feedback (9973) liefert 448 Byte.
- `getClients(agentId)` gibt die Adressen aller Clients zurück (haben wir in der Stufe A der Anreicherung schon einmal abgefragt, aber nur die Zahl gespeichert).

## 3. Zwei Stufen

**Stufe A: Clients klassifizieren (breit, billig).** Für alle Agenten mit Feedback (7.788):
1. `getClients(agentId)`: rund 190 Zeichen je Aufruf, etwa 580 Aufrufe je Batch (Grenze des Gateways: Body unter etwa 125.000 Zeichen, bei 150 KB antwortet es mit 413). Ergibt 14 bis 15 Batches.
2. Für die **eindeutigen** Client-Adressen: `eth_getCode` und `eth_getTransactionCount` (je rund 100 Zeichen). Bei angenommenen 8.000 verschiedenen Adressen sind das 16.000 Aufrufe, etwa 17 bis 20 Batches.
3. Abgleich **im Index, nicht per Aufruf:** Besitzer, Agent-Wallet und die Besitzer aller 10.169 Agenten stehen schon in der Datenbank (`agents.owner`, `agent_chain.owner_now`, `agent_chain.agent_wallet`).

**Stufe B: Einträge lesen (schmal, gezielt).** `readAllFeedback` nur für etwa 150 Agenten: alle mit fünf oder mehr Clients (27) plus eine Zufallsstichprobe der übrigen (etwa 120, geschichtet nach Zahl der Clients). Ergibt Tags, Werte, Widerrufe und die Verteilung über Zeit. Batches nach **geschätzter Antwortgröße** (354 Byte × erwartete Einträge, höchstens 3,5 MB je Batch) und nach Body-Größe (unter 110.000 Zeichen).

Nicht geplant: alle Einträge aller Agenten lesen. Bei etwa 354 Byte je Eintrag und mehreren zehntausend Einträgen wären das zweistellige MB und rund 58 Batches nur wegen der Body-Größe (jeder `readAllFeedback`-Aufruf ist etwa 800 Zeichen lang).

## 4. Kosten (Schätzung, Annahmen offen genannt)

| Teil | Batches | USDC (0,01 je Batch) |
|---|---:|---:|
| Stufe A, `getClients` | 14 bis 15 | 0,15 |
| Stufe A, Code und Nonce | 17 bis 20 | 0,20 |
| Stufe B, 150 Agenten | 3 bis 6 | 0,06 |
| **Summe** | **34 bis 41** | **0,35 bis 0,45** |

Die Zahl der eindeutigen Clients (hier 8.000) ist **geraten**. Sie steht erst nach `getClients` fest. Der Lauf bricht nach Stufe A 1 ab und zeigt die tatsächliche Zahl und die geschätzten Kosten, bevor Stufe A 2 bezahlt wird. Dazu eine eigene Freigabe mit Deckel **0,80 USDC** (`examples/approval-feedback.json`), unabhängig vom Verzeichnis-Deckel. Verbrauch bisher insgesamt: 1,67 USDC. Wallet: 2,13 USDC.

## 5. Datenhaltung und Veröffentlichung

- **Nur Aggregate je Agent speichern**, keine Client-Adressen: Migration `0005_feedback_stats.sql`, Tabelle `agent_feedback_stats(agent_id, checked_at, clients, owner_or_wallet_clients, other_owner_clients, contract_clients, fresh_clients, independent_clients, entries_sampled, tag_json)`. Die Adressen verlassen den Lauf nicht (unsere Regel: Aggregate ja, Adressen nie).
- Worker: `GET /v1/feedback-targets` (Lesetoken, liefert Agent, Besitzer, Wallet, Zahl der Clients) und `POST /v1/ingest/feedback-stats` (Schreibtoken, streng geprüft), wie bei `/v1/ingest/agent-chain`.
- `directoryStats` und `/stats` bekommen einen Block `provenance` mit den Anteilen. Die Landing-Seite nennt sie nur mit Hinweis auf "Untergrenze".
- **Veröffentlichung erst nach Rücksprache mit dem Celo-Team** (wie bei den Kreislauf-Befunden). Namen oder Adressen einzelner Agenten oder Anbieter erscheinen nie. Bei Tags (`settled`, `chainstack.celo`) nennen wir die Schreibweise nur als Muster, ohne den Absender.

## 6. Umsetzung (Reihenfolge)

1. Migration, Index-Routen, `directoryStats`-Block, Tests mit Fixtures. (kein Geld)
2. `src/buyjobs/feedback.ts` (Batch-Bau, Parser für `getClients`, `eth_getCode`, `eth_getTransactionCount`, `readAllFeedback`; Aufteilung nach Body- und Antwortgröße) und `feedbackRun.ts` (wie `enrichRun.ts`, mit Teilspeicherung bei Abbruch). Tests mit nachgebildetem Executor.
3. Kommandozeile `executor feedback --stage a1|a2|b [--sample N] [--live]`, Trockenlauf zuerst.
4. Lauf am Laptop: A1, Zahl prüfen, A2, B. Danach Auswertung und Bericht (`loop/audits/`), Aktualisierung von `docs/directory-findings.md`.

## 7. Risiken

| Risiko | Gegenmaßnahme |
|---|---|
| Antwort eines Batches zu groß oder abgeschnitten | Aufteilung nach geschätzter Größe, Obergrenze 3,5 MB, Teilspeicherung, vor dem Parsen prüfen (wie bei den bisherigen Läufen) |
| `eth_getCode` liefert bei Verträgen sehr große Antworten | nur die Länge verwenden, Obergrenze je Antwort, Verträge zählen nur als Verträge |
| Zahl der Clients viel größer als geschätzt | Abbruch nach A1 mit Kostenanzeige, Stichprobe statt Vollständigkeit |
| Falsche Schlüsse ("nicht verbunden" gleich "unabhängig") | Formulierung "Untergrenze", Methodenseite mit Regeln und Version |
| Der Knoten antwortet inkonsistent (bekannt bei Forno) | nur Zahlungswege über buy/Chainstack, Fehlerzähler wie bei der Anreicherung |

## 8. Bedienung (gebaut am 2026-12-17)

Voraussetzungen: Migration `0005_feedback_stats.sql` und `wrangler deploy` (neue Routen `GET /v1/agent-addresses`, `POST /v1/ingest/feedback-stats`), Freigabe in `loop/decisions/` (`cp examples/approval-feedback.json loop/decisions/`, Deckel 0,80 USDC, Ablauf anpassen), `INDEX_READ_TOKEN` und `INDEX_WRITE_TOKEN`.

```sh
# Trockenlauf: Plan, geschätzte Kosten von A1, Prüfung durch die Richtlinie. Zahlt nichts.
npm run cli -- executor feedback
# Bezahlter Lauf (AGENT_PRIVATE_KEY unsichtbar eingeben): A1 Client-Listen, dann A2 nur wenn die Kosten unter --a2-max liegen, dann Stufe B.
npm run cli -- executor feedback --live --a2-max 0.30 --sample 120
```

- **Stufe A1** holt die Client-Listen (alle Agenten mit Feedback). **Stufe A2** schlägt die Adressen nach, die weder Besitzer noch Wallet eines registrierten Agenten sind. Liegt A2 über `--a2-max`, hält der Lauf an (`a2_over_budget`) und nennt die Kosten; ein neuer Lauf mit höherem `--a2-max` macht ohne Neukauf weiter.
- **Stufe B** liest die Einträge für alle Agenten mit fünf oder mehr Clients und eine gesetzte Stichprobe (`--sample`, Standard 120; `--no-stage-b` lässt sie weg).
- Bezahlte Antworten werden nach **jedem Batch** in `loop/work/feedback-cache.json` gespeichert (nicht im Git, enthält Client-Adressen). Ein abgebrochener oder wiederholter Lauf zahlt nur, was dort fehlt. Die Datei nach dem Lauf löschen, wenn sie nicht mehr gebraucht wird.
- Zum Index gehen nur Zählwerte je Agent. Der Bericht (`loop/audits/…-feedback-provenance-….json`) enthält Summen, Tag-Zähler der Stichprobe und die Zahlungen, keine Adressen.
- Ein nicht abgerechneter Batch (`uncertain`) stoppt den Lauf, es wird nie automatisch wiederholt.
