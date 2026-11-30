# Call desk concept: a shared inbox and call queue on simulated Twilio

Live demo: https://theaipipe.com/demos/jco-call-desk/

A working shared inbox and ranked call queue for a small team that buys houses for cash in Metro Detroit.
A seller fills in the form, calls from a number typed another way, nobody picks up, and the missed call
lands on every rep's desk, on the right house, until one rep claims it. The page opens at that moment (9:12);
"Replay from 8:40" plays the morning from the start. Calls and texts are simulated;
the webhooks follow Twilio's documentation and are signed and checked exactly as Twilio's own SDK does.
Every seller, number and street is fictional. No AI model is called at runtime.

Built by Frederic de Lavenne de Choulot with Claude Code.

## What is in here

| Path | What it does |
| --- | --- |
| `src/desk.js` | Everything that decides: matching a caller, opening a missed call, claiming, closing, the next-calls rule |
| `src/schema.js` | One SQLite schema, used by the live Durable Object and by the tests |
| `src/signature.js` | `X-Twilio-Signature` check, on the public URL |
| `src/sim.js`, `src/scene.js` | The simulated morning: fictional sellers, and the webhooks a real Twilio account would send |
| `src/lab.js` | The live replays behind the page's buttons |
| `src/do.js`, `worker.js` | Cloudflare Worker and one Durable Object per visit (SQLite + WebSockets) |
| `test/` | One file per failure the page names |
| `tools/mutants.mjs` | Removes each defense in turn and checks the tests catch it |
| `BLUEPRINT.md` | What a production build would look like, and where I would push back |

## Commands

```sh
npm install
npm test               # the whole suite (node:test, node:sqlite; Node 24 or newer)
npm run bench          # 50,000 fictional leads; p95 of the next-calls list and the inbox
npm run bench -- 200000
npm run mutants        # removes each defense (28) one at a time; exits 1 if any removal goes unnoticed
npm run proof          # on a committed tree: runs the tests, the benchmark and the mutants, writes site/proof.json
npx wrangler deploy    # needs a Cloudflare account and route; serves site/ and the Durable Object
```

`npm run proof` refuses to run with uncommitted code, so the page always names the commit that was tested.

## What is simulated, and what is not

- Simulated: the phone network. A small "fake Twilio" (`src/sim.js`) builds the webhooks a Twilio number would send
  (voice request, `<Dial>` action with `DialCallStatus` and `DialBridged`, call progress with `SequenceNumber`,
  `<Record>` action and recording callback, inbound SMS, message status with `ErrorCode`), signs them with a demo
  token, and posts them through the same validation path a real request takes.
- Not simulated: the decisions. Matching, missed calls, claims, the version check on closing, ordering rules and
  the queue all run in the Durable Object, on the same code the tests run.
- Times are shown in Detroit time (`America/Detroit`), daylight saving included.
- The demo token in `src/runner.js` is public on purpose. It proves the validation path; it connects to nothing.

## Sources

- https://www.twilio.com/docs/voice/twiml/dial (action parameters, default timeout of 30 seconds)
- https://www.twilio.com/docs/voice/api/call-resource (status callbacks may arrive out of order; `SequenceNumber`)
- https://www.twilio.com/docs/voice/twiml/record (action and `recordingStatusCallback` parameters)
- https://www.twilio.com/docs/messaging/guides/track-outbound-message-status (no guarantee of callback order)
- https://www.twilio.com/docs/usage/webhooks/webhooks-security (signature)
- https://www.twilio.com/docs/api/errors/30034 (unregistered 10DLC number)

MIT license.
