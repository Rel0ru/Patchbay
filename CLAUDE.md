# Patchbay

A web front end for image, video and audio generation across Pruna AI, xAI, A2E
and Cloudflare Workers AI. One Cloudflare Worker (`src/worker.js`) proxies the
providers and hides their keys; the browser app is static files in `public/`.
There is no build step and no framework.

Live: https://patchbay.reloru.workers.dev (password gate: `APP_PASSWORD`).

## Checks

```
npm run test:worker   # Worker routes in Node, no browser, under a second
npm test              # worker, then the browser suite in Chromium and WebKit
```

The browser suite needs Playwright with Chromium and WebKit (see
`test/README.md`). Run WebKit as well as Chromium: the app is used on an
iPhone, and the two engines have differed here before. There is no typecheck
or lint step.

## Deploy

Manual, from the repo root, on Node 22.19+ (wrangler's floor), with
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` set:

```
npm run deploy        # wrangler deploy
```

Secrets are set with `wrangler secret put` and are never in the repo:
`PRUNA_API_KEY` (required), `XAI_API_KEY`, `A2E_API_KEY`, `APP_PASSWORD`,
`CF_ACCOUNT_ID`, `CF_ANALYTICS_TOKEN`. After a deploy, confirm the live Worker serves the new
version, e.g. `curl -s https://patchbay.reloru.workers.dev/api/config` and
check the change is in it.

## Conventions

- `src/models.js` is the single source of truth for the catalogue: the Worker
  allow-lists model ids from it and serves it to the browser via `/api/config`.
- A2E's catalogue is `src/a2e.js` (its extra field properties are described at
  the top) and its Worker side is `src/a2e-api.js`: `FAMILIES` maps each task
  family to its routes and result fields, `SHAPES` holds what a request needs
  beyond one field per parameter. Its spec is
  https://video.a2e.ai/dev/openapi-spec. `POST /v1/generation/quote` prices a
  request without running it but does not validate it; an invalid enum value on
  a start route is refused before anything is charged. `api.a2e.ai` answers 403
  to a request with no User-Agent, which only shows on Cloudflare: Node adds one.
- A field's `default` is what the UI shows; `apiDefault` is what the provider
  does when the field is omitted, where that differs. `buildInput()` in
  `public/app.js` omits any value equal to `apiDefault` (or `default` when
  there is none), so a wrong `default` means the UI shows one value while the
  provider uses another.
- Turbo switches and content-moderation filters are `hidden` and sent off.
  `moderationFilter()` covers the `disable_*` parameters, `safetyFilterOff()`
  the `enable_safety_filter` ones, `COPYRIGHT_FILTER_OFF` the
  `enable_copyright_filter` one. Filters carry `alwaysSend`, so they go out on
  every request even where off is Pruna's default. Give a model exactly the
  filter names its spec entry and model page document. Since about 2026-12-19
  the live API refuses undocumented filter names on almost every model, but a
  passing probe still does not show a name does anything (wan-image-small and
  p-image-rmbg accept an undocumented `enable_safety_filter`).
  `DOCUMENTED_FILTERS` in `test/worker.test.mjs` pins the list.
- Pruna failure bodies carry `moderation` (set only on a moderation block) and
  `status_code` (422 block, 400 input, 503 moderation unavailable, 500 other,
  499 canceled). `failureText()` in `public/app.js` reads them; only a 503 is
  sent again.
- The app password is in the session environment as `PATCHBAY_PW`, for the
  probes below (header `x-app-password`). `wrangler versions upload
  --preview-alias <name>` gives a preview URL running new code with the live
  secrets, for probing a model the deployed Worker does not list yet.
- Check parameter changes against the live API without running anything: send
  the value under test plus an unknown key such as `zz_probe` through
  `/api/generate`. Pruna validates properties in schema order and unknown keys
  last, and reports only the first error, so "additional properties forbidden,
  found zz_probe" means the tested value was accepted.
- A field with `maskFor: "<image field>"` (p-image-2's `mask_image`) gets a
  Draw mask button. `openMaskEditor()` in `public/app.js` paints on that
  field's first picture and attaches a white-on-black PNG of the picture's own
  size (long edge capped at 4096), tagged with its source so it is dropped when
  that picture changes. Masked edits need the Quality recipe, which the editor
  sets. Run live 2026-12-20 (four p-image-2 runs through the deployed Worker,
  about $0.03 at list prices): a 320x240 mask on a 640x480 photo ran, so the
  size need not match; a photo with EXIF orientation 6 came back in its
  displayed (rotated) shape and took a mask drawn in that shape, which is what
  the editor makes; and with a mask covering only part of the object the prompt
  named, the whole object changed, so the mask guides rather than clips.
- Pruna's validation errors come back as HTTP 400 `{"message": …}`, not the
  422 `{title, detail}` its OpenAPI spec documents.
- Comments record what was verified live and when. Keep that habit: say what was
  observed, not what a doc claims, when the two differ.
