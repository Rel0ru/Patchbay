# Tests

Two suites. The Worker's own routes, driven directly in Node; and the features
that live entirely in the browser — the on-device editing session and gallery
(IndexedDB) and the prompt undo history — driven in real browsers, because they
are about what a browser keeps.

```
npm test              # worker, then chromium, then webkit
npm run test:webkit   # worker, then one engine
npm run test:worker   # worker only — no Playwright needed
```

The Worker suite runs first. It needs no browser and finishes in under a second,
so a broken password gate does not cost a full Playwright run to discover.

Playwright is needed and is **not** a dependency of this repo:

```
npm i -g playwright && playwright install chromium webkit
```

`npm install` here runs before every `wrangler deploy`, and Playwright pulls
browser binaries on install — hundreds of megabytes to publish a static front
end. So the tests are opt-in; without Playwright they refuse to run and say so,
and nothing else is affected. On Linux the WebKit build also needs system
libraries: `npx playwright install-deps webkit`.

## Run WebKit, not just Chromium

Patchbay is used on an iPhone. A Chromium-only run of this suite once reported
the session restore working while Safari's engine was silently failing to store
the uploads: WebKit aborts the whole IndexedDB transaction with
`UnknownError: Error preparing Blob/File data to be stored in object store` for
any value containing a Blob — a `File`, a slice of one, even a Blob built from
bytes already in memory — while Chromium accepts all of them. Because the session
record is written in two halves, the prompt, model and options restored and the
photo did not.

The fix was to fall back to storing raw ArrayBuffers, which every engine accepts.
The suite now has a test that reproduces the refusal in *any* engine by aborting
the transaction the way WebKit does, so that fallback stays covered even where
Blobs would work — but run both engines anyway.

## Shape

- **`worker.test.mjs`** imports `src/worker.js` and calls its fetch handler with
  a fake `env`. No browser, no network, no keys: the Workers globals these routes
  need — `Request`, `Response`, `crypto.subtle`, `btoa` — are all in Node 18+.
  This is the only place the real media-token signing can be tested, because the
  browser suite runs against a stub of that same file.
- **`run.mjs`** runs the Worker suite, starts the stub server, runs
  `session.test.mjs` once per engine in its own process, and stops the server.
- **`server.mjs`** stands in for the Worker: serves the real `public/` files and
  the real catalogue from `src/models.js`, and answers the API routes with fixed
  replies. A stub rather than `wrangler dev` because these tests are about what
  the browser does with a response — they must not need API keys, must not cost
  anything, and must not fail because a provider is slow. Routes under `/__` are
  the test's own window into what the browser sent.
- **`session.test.mjs`** is the suite: plain `check(name, condition)` calls, no
  test framework, exit code 1 if anything fails. Probes that open IndexedDB
  directly call `indexedDB.open("patchbay")` with no version, so a schema bump
  in the app does not turn every probe into a `VersionError`.
- **`playwright.mjs`** finds Playwright locally or globally, or explains how to
  install it.

Port 8788, so `wrangler dev` can stay up on 8787 alongside. Override with `PORT`.

## What it asserts

The Worker: `/api/config` answering ahead of the gate; the gate refusing a
missing or wrong password; a token minted only behind the header; the token
accepted on `/api/result` and rejected once expired, when its expiry is pushed
out, when it was signed under a different password, when it is malformed, and on
every other route; the old `?pw=` query param no longer being accepted at all;
and an unknown model id refused by `/api/generate`.

A2E, in the Worker suite, with `fetch` answered in the live API's own shapes: a
request carrying only declared fields under the names and types the spec gives;
every catalogue entry well formed and none able to send `minor_suspected_skip`;
inputs accepted only from A2E's own storage; refusals put in words; each task
family's result read from its own field; quotes made without an upload; uploads
under a random name and without the key; and each provider's key sent to that
provider alone. In the browser: fields swapping with the version, nothing
uploaded until Generate and the same file not twice, a run the balance cannot
cover stopped first, limits by version, clips and text shown as what they are,
and choices read from the account surviving a reopen.

The gallery: a result reaching the strip; the split across the three stores (a
metadata record with no media and no thumbnail, the media as an `ArrayBuffer`
under the same id in one store, the thumbnail in another); surviving a reopen;
the full-screen viewer with every setting the run was made with; Reuse
parameters putting the prompt back as one Undo step; naming, albums, and use as
an input from the viewer; search by word, name, `setting:value`, numeric
comparison, album and `-word`; sort by name; the album filter; a setting's 🔍
searching for its value; selecting several into an album; eviction by count
under a set limit, with a named item past the limit kept; nothing removed for
its age by default, and an age limit removing unnamed items only; Clear from
the gallery's ⚙; and the three schema upgrades — a version-1 database keeping
its session, and a version-2 item having its image and thumbnail moved out
rather than dropped, then still opening.

Reuse with inputs: each item recording its input by name and hash, one image
behind two runs stored once, Reuse parameters switching back to the model and
putting the image back as a real `File`, re-encoded for the provider, and
inputs nothing refers to being dropped once their items are deleted.

Video: a video result rendering as a player and being archived with `kind` set;
its bytes landing in the other store; the settings and the source clip riding
along; the strip counting and badging it; and the viewer opening it as a
`<video>` rather than an `<img>`. Also that the per-kind caps hold — forty
seeded clips prune to a limit of twenty-five without costing the images beside
them anything.

The stub answers a video model with PNG bytes under a video content type: it has
no encoder, and that is enough for everything above. It also puts the poster
frame through `videoThumb`'s "will not decode" branch, which has to leave the
archive intact rather than fail it — worth covering in its own right.

Reuse parameters: switching back to the model that produced a result, restoring
the prompt and a changed option (marked as changed in the viewer), keeping that
option's deliberately-set flag, and then sending the same payload the original
run did. The flag is the point — it alone decides whether a value equal to the
default is still sent.

Jobs: Generate free again once the provider has the job; the job record
carrying the prompt and settings; a second job running beside the first; the
tray listing both with Check now and Forget; Forget dropping that job's record;
the job left running picked up on the next load with its prompt and settings
kept in the gallery; a single record from an earlier version picked up and
moved off the old key; and two failed status checks retried rather than ending
the run. The stub hands out a fresh job id per generation for this.

Judge: that scoring a generation re-reads nothing through `/api/result`. The
bytes were captured when the result rendered and then never used, so every
scoring paid for a second transfer and failed outright once the delivery URL had
expired.

Clear during a run: the status line left alone, the run continuing, the
gallery emptying, and a result that finishes after the Clear still being kept.

Describe: a caption seeding the prompt and never being given the prompt; a
question reaching the Worker with the prompt alongside it, named in the note
line first, answered in its own panel with the prompt box left untouched;
`Use as prompt` and `Dismiss`; and Enter in that box running Describe rather
than submitting the form, which was starting a paid generation.

The per-model payloads are checked in the Worker suite instead, against a fake
AI binding that records what the model was handed — Moondream taking a question
through its `query` task rather than `caption`, which ignores one outright, and
the prompt being composed in for a question but never for a caption.

Progress: a synchronous model reporting a rising elapsed count *while* it runs
rather than only at the end, worded as Generating; the ticker stopping once the
run settles; on a polled model, the count never restarting when polling takes
over from submitting; and the count keeping up while a poll hangs, within two
seconds of real time, where it used to sit frozen at whatever the last poll
said. `/__delay` holds `/api/generate` open to make that window exist — a
synchronous model has no other, since the run *is* that one request — and
`/__statusdelay` hangs each poll, standing in for a slow provider, a stalled
connection, or a suspended iOS tab where `setTimeout` stops firing at all. The stub also answers Workers AI and xAI image models with a finished
image rather than a job id, because returning an id for them would let the
polling loop cover a path production does not have.

Eviction by count seeds items straight into both stores rather than generating
them: two hundred round trips through the UI would dominate the runtime, and
what is under test is the pruning that runs at boot.

The viewer leak test counts live object URLs through an instrumented
`createObjectURL`/`revokeObjectURL` — the technique PR #33 used: opening and
closing the viewer four times must leave the count where it was.

The viewer stepping test covers ‹ ›, the arrow keys, a swipe, Delete moving on
to the neighbour, and the browser's Back closing the viewer.

The prompt library: a prompt saved with a name, its whole text shown, filed in
a new folder; a folder showing only its own; search reading the text; editing
moving a prompt between folders; surviving a reload; deleting a folder keeping
its prompts; and the old flat list moved into the library.

Reuse as an input: the label for each target case, landing on the current model,
switching to the editing model and carrying the image, a full slot falling
through to that switch, the Options panel opening when the field lives there,
and a reused image surviving a reopen.

Session restore: model, prompt, numeric/enum/bool options, which options were
deliberately set (that flag decides what `/api/generate` actually sends, so the
payload is compared field-for-field before and after a reopen), the Options panel
state, single and multi-file uploads, a file in a mode-dependent field, a
restored upload's `File` identity and fresh provider encoding, Reset and a stale
model id clearing the snapshot, the ArrayBuffer fallback, blocked IndexedDB
leaving the app fully usable, and persistence across a browser restart rather
than just a new tab.

Prompt history: typing grouped per burst, Improve/Describe/saved-prompt/Reset as
single entries, redo cleared by a new edit, survival across a model switch, a
promptless model holding the history, and the desktop keyboard chords.

Plus: all 48 models render with sane undo state, and the phone-width layout has
no horizontal overflow.
