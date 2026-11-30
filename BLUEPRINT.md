# Blueprint

Two things are described here and kept apart: what runs on the demo page, and what a production build for an
8-person office would run. The demo proves the logic. The production build would reuse that logic on a plainer stack.

## 1. What the demo runs

- One Cloudflare Worker serves the page. Each visit gets its own Durable Object: a private SQLite database,
  the WebSockets of both desks, and a timer that plays the simulated morning. "Reset" wipes that visit only.
- Each desk on the page is a separate client with its own WebSocket. Nothing is shared in the browser.
- The replays in section 2 of the page run in a second, throwaway Durable Object per visit.

## 2. What production would run

- **Stack**: the existing Next.js front end, one Node server process, one Postgres database. No queue service,
  no separate realtime vendor. Everything in the company's own accounts (repository, hosting, database, Twilio).
- **Realtime**: Postgres `LISTEN/NOTIFY` wakes the server, which pushes to browsers over one WebSocket or
  Server-Sent Events channel. Every change is also a row in an `events` table with a sequence number; a screen
  that reconnects asks for "everything after N". That cursor, not the socket, is what guarantees nothing is lost.
- **Phones**: Twilio Voice SDK in the browser for calling, Twilio Programmable Messaging for texts.

## 3. Data model

| Table | Holds | Why separate |
| --- | --- | --- |
| `contacts` | people | A house often has several (heirs, spouses). |
| `phones` | one row per number per person, stored E.164, with what was typed | Two people may share a landline; the desk shows both instead of merging. |
| `houses` | the property, matched on a normalized address | The form asks for the address first; heirs calling separately are the same deal. |
| `leads` | one per house: source, assigned rep, attempts, promised callback | Source is read from the number that was called (`To`). |
| `calls`, `messages` | history, as Twilio reported it | History is never what a rep acts on. |
| `tasks` | what a rep must do: missed call, text to answer, text not delivered, caller to match | Opened by an event, closed only by a person, with who and when. |
| `webhook_keys` | one key per webhook already applied | A retry or duplicate is answered the same way and applied once. |
| `events` | every change, numbered | The reconnect cursor. |

Indexes, both partial so they only hold live work:
`idx_leads_rep_active ON leads (assigned_rep) WHERE status = 'active'` for the next-calls list, and
`idx_tasks_open ON tasks (opened_at) WHERE state = 'open'` for the shared inbox
(plus `idx_tasks_lead_open` to find a lead's open work). The benchmark (`npm run bench`) fails the build if
either goes unused or if the p95 passes its budget on 50,000 leads.

## 4. Webhooks

- **Signature**: `X-Twilio-Signature` is checked on the public URL Twilio was configured with, never on the
  URL the server sees. Behind a proxy, a load balancer or a path prefix those differ (`http` vs `https`, a missing
  `/demos/...`), and every real request would fail, or someone "fixes" it by turning the check off.
  CI compares the implementation with `twilio.validateRequest` from Twilio's Node SDK.
- **Missed call**: born only from the `<Dial>` action, when `DialCallStatus` is `no-answer`, `busy` or `failed`,
  or `DialBridged` is `false`. The caller then goes to `<Record>`; the recording attaches to the missed call once.
  The parent call ending (`completed`) never closes it.
- **Order**: Twilio says status callbacks may arrive out of order. Call progress moves forward only
  (`SequenceNumber` when present; terminal states never move back). Text status has no sequence number, so it is
  ranked (`queued < sending < sent < delivered/undelivered/failed`). "Delivered" never closes a task.
- **Rep offline**: if the assigned rep has no live connection, the call goes straight to voicemail and lands in
  everyone's inbox. A browser-only phone system needs this path on day one.

## 5. Background jobs (production)

- Every 10 minutes, compare the last hour of calls and messages from Twilio's REST API with what webhooks
  delivered, and open a task for anything missing. Not tested here: the demo has no real Twilio account.
- Every minute, raise promised callbacks that came due (the demo does it in the query itself).
- Nightly: database backup, plus a check that 10DLC brand and campaign are still approved.

## 6. Backups and recovery

- Point-in-time recovery on the managed Postgres, plus a nightly logical dump to storage in another account.
- A restore drill once a month to a scratch database, with the row counts compared. A backup nobody has restored is a hope.

## 7. Roles

Owner, manager, rep. Reps see every lead (a shared inbox has to), act on their own, and claim from the inbox.
Managers reassign and close for others. Every close records who and when.

## 8. The next-calls rule (demo weights, to replace with the written spec)

1. A promised callback that has come due, oldest first.
2. Leads with open work (missed call, text to answer, bounced text), oldest first.
3. New leads never called, newest first.
4. Everyone else: fewest attempts, then longest since last touch.

Every row shows its reason in words ("Promised callback 9:30", "Missed call 9:12, Google Ads line, 0 attempts").
These weights are hypotheses for the demo; the real ones belong to the product spec.

## 9. Where I would push back

- **A shared inbox with no filters needs a claim.** Otherwise two reps call the same seller back within the same
  minute. The demo's "I've got it" is one conditional write: one winner, and the others see who.
- **Calls only in the browser need a path for when nobody is logged in.** Calls to an offline rep go to voicemail
  and the inbox; production should also ring a cell phone after hours.
- **Register 10DLC first, in the company's name.** Twilio blocks texts from a 10DLC number that is not associated
  with an approved A2P 10DLC campaign (error 30034, https://www.twilio.com/docs/api/errors/30034). Start brand and
  campaign registration before any texting code is written; the demo shows what a bounced text looks like.

## 10. What is not proven here

- A webhook that never arrives (only the reconciliation job in section 5 catches it).
- The Durable Object restarting between saving and pushing is tested in Node on the same schema and code
  (`test/missed-calls.test.js`), not by killing a Cloudflare instance.
- Real Twilio latency, the Voice SDK in a browser, call recording storage and transcription.
- Timings on Cloudflare: a Worker's clock does not advance during CPU work, so the p95 comes from the Node
  benchmark; the live replay only shows that the live database plans both queries on their indexes.

## 11. Written by hand

None; reviewed and corrected:
- The mutation run showed that two ordering guards each hid the other's absence; each now has its own test.
- The first next-calls query failed its own benchmark budget (28 ms at the 95th percentile); open work is now grouped once, then joined.
- The benchmark's random generator was skewed (far too many fictional leads came out active); it is now a seeded mulberry32.
- A form with a number already on file but another name was merged into the first person; it is now kept separate.
- A second heir's form overwrote the lead's latest source, so the queue said "Website form" for a missed call; fixed.
