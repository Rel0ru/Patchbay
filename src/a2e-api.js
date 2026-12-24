// The Worker's side of A2E (see a2e.js for the catalogue): building each
// request, uploading inputs, quoting a price, polling, and the live lists some
// fields choose from.
//
// A2E starts every task with a POST that returns a record, and finishes it on a
// detail route of the same family. Families differ in route and in which field
// holds the result, which is all FAMILIES records; anything a family's request
// needs beyond "each field under its own name" is a function in SHAPES.
import { A2E_MODELS } from "./a2e.js";

const BASE = "https://api.a2e.ai/v1";
const SPECS = new Map(A2E_MODELS.map((m) => [m.id, m]));

// Where uploads and results live: seen live on 2026-12-24 (downloadaivideo.com
// for uploads, results and speech, avatar2everyone.com for avatars) or named in
// the spec (makefun.ai, and CloudFront for uploads A2E puts on S3).
export const A2E_MEDIA_HOST = /(^|\.)(a2e\.ai|makefun\.ai|downloadaivideo\.com|avatar2everyone\.com|cloudfront\.net)$/;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

// Something wrong with what was filled in, found before anything is sent.
class InputError extends Error {}

// out: result fields in order of preference; the first one filled is used.
// Several families echo their inputs as image_url or video_url, so a field that
// can hold an input is never listed for them.
const task = (route, out, extra = {}) => ({ start: `${route}/start`, detail: (id) => `${route}/${id}`, out, ...extra });
const listed = (route, out = ["image_urls", "image_url"], extra = {}) => ({ start: `${route}/start`, detail: (id) => `${route}/detail/${id}`, out, ...extra });

const FAMILIES = {
  t2i: task("userText2Image", ["image_urls", "layer_images"]),
  nb: listed("userNanoBanana", ["image_urls", "layer_images"]),
  gpt: listed("userGptImage"),
  flux: listed("userFlux2"),
  grokimg: listed("userGrokImage"),
  qwen: listed("userQwen2Image"),
  wan26img: listed("userWan26Image"),
  wan27img: listed("userWan27Image"),
  klingimg: listed("userKlingImage"),
  photobook: task("userPhotobook", ["result_image_urls", "split_image_urls", "edited_collage_url"]),
  product: task("productAvatar", ["result_image_url"]),
  tryon: task("virtualTryOn", ["result_image_url", "result_video_url", "result_url"]),
  faceswap: { start: "userFaceSwapTask/add", detail: (id) => `userFaceSwapTask/${id}`, out: ["result_url"] },
  headswap: task("headSwap", ["result_url"], { unnamed: true }),
  upscale: task("userUpscale", ["result_url", "result_video_url", "result_image_url"]),
  watermark: { start: "watermark/start", sync: true, out: ["result_url"], unnamed: true },
  i2v: task("userImage2Video", ["result_url", "result_video_url"]),
  wan25: task("userWan25", ["result_url", "result_video_url"]),
  wan26r2v: task("userWan26R2V", ["result_url", "result_video_url"]),
  wan30: task("userWan30", ["result_url", "result_video_url"]),
  wanspicy: task("userWanSpicy", ["result_url", "result_video_url"]),
  happywan: task("happyWanVideo", ["result_url", "result_video_url"]),
  happyhorse: task("userHappyhorseVideo", ["result_url", "result_video_url"]),
  veo: task("veoVideo", ["result_url", "result_video_url", "hd_video_url"]),
  kling: task("klingVideo", ["result_url", "result_video_url"]),
  omni: task("klingOmni", ["result_url"]),
  grokvid: task("grokVideo", ["result_url", "result_video_url"]),
  hailuo: task("hailuoVideo", ["result_url", "result_video_url"]),
  h3: task("minimaxH3Video", ["result_url", "result_video_url"]),
  pixverse: task("pixverseV7Video", ["result_url", "result_video_url"]),
  seedance15: task("seedanceVideo", ["result_url", "result_video_url"]),
  seedance2: task("seedance2Video", ["result_url", "result_video_url"]),
  talkphoto: task("talkingPhoto", ["result_url", "result_video_url"]),
  talkvideo: task("talkingVideo", ["result_url", "result_video_url"]),
  motion: task("motionTransfer", ["result_video_url", "result_url"]),
  actor: task("actorSwap", ["result_url", "result_video_url"]),
  captions: task("userCaptionRemoval", ["result_url", "result_video_url"]),
  dubbing: { start: "userDubbing/startDubbing", detail: (id) => `userDubbing/${id}`, out: ["result_url", "result_video_url"] },
  thinksound: task("thinkSound", ["result_url"]),
  avatar: { start: "video/generate", detail: (id) => `video/detail?video_id=${id}`, out: ["result", "result_url", "video_url"], unnamed: true },
  twin: { start: "userVideoTwin/startTraining", detail: (id) => `userVideoTwin/${id}`, out: ["preview_result_url", "image_result_url"], done: "The avatar is ready. Pick it in Avatar Video." },
  twineyes: { detail: (id) => `userVideoTwin/${id}`, out: ["eyecontact_result_url"], waitForOutput: true },
  tts: { start: "video/send_tts", sync: true, unnamed: true },
  voice: { start: "userVoice/training", detail: (id) => `userVoice/${id}`, out: ["preview_url"], done: "The voice is ready. Pick it in A2E Speech, under My cloned voices." },
  seedaudio: task("seedAudio", ["result_url"], { read: readSeedAudio, unnamed: true }),
  suno: task("suno", [], { read: readSuno }),
  klingasset: { start: "klingAssets/elements", list: "klingAssets", out: [], done: "Saved. Pick it in Kling 4.0 Video or Kling Omni." },
};
// The same task as Veo's, finished only once its 1080p version is there.
FAMILIES.veohd = { ...FAMILIES.veo, hd: (id) => `veoVideo/${id}/1080p` };

// ── Building a request ──────────────────────────────────────────────────────
const isFile = (f) => f.type === "image";
const seconds = (list) => (list || []).reduce((n, m) => n + (Number(m && m.sec) || 0), 0);
const list = (v) => (v == null || v === "" ? [] : Array.isArray(v) ? v : [v]);

function fit(rw, rh, shortSide) {
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  return rw >= rh ? [even((shortSide * rw) / rh), shortSide] : [shortSide, even((shortSide * rh) / rw)];
}

// The width:height to aim for. "auto" takes the first attached picture's shape,
// held inside the 21:9 the API accepts.
function ratioOf(input, media) {
  const asked = input.aspect_ratio || "1:1";
  if (asked === "custom") return [Number(input.width) || 1080, Number(input.height) || 1080];
  if (asked !== "auto") return asked.split(":").map(Number);
  const first = (media.input_images || [])[0];
  if (!first || !first.w || !first.h) return [1, 1];
  const r = Math.min(21 / 9, Math.max(9 / 21, first.w / first.h));
  return r >= 1 ? [r, 1] : [1, 1 / r];
}

const SHORT_SIDE = { "1K": 1024, "1080P": 1080, "2K": 1440 };
const SEEDREAM_SQUARE = { "2K": 2048, "3K": 3072, "4K": 4096 };

const references = (input, media, types) =>
  Object.entries(types).flatMap(([field, type]) => list(input[field]).map((url, i) => ({ type, url, sec: Number(((media[field] || [])[i] || {}).sec) || 0 })));

const SHAPES = {
  // Every text-to-image version. Quotes on 2026-12-24 put a short side up to
  // 1080 in the cheap tier and 1200 in the next, so the sizes below stay on
  // the tier that was asked for.
  t2i(body, input, media) {
    const ratio = ratioOf(input, media);
    if (body.model_type === "seedream") {
      body.aspect_ratio = input.aspect_ratio || "1:1";
      const side = SEEDREAM_SQUARE[body.resolution];
      if (side && (body.model_version === "4.5" || body.model_version === "5.0")) {
        const k = side / Math.sqrt(ratio[0] * ratio[1]);
        [body.width, body.height] = ratio.map((n) => Math.round((n * k) / 16) * 16);
      }
      return { body };
    }
    if (body.model_type === "a2e-v3" && !["auto", "custom"].includes(input.aspect_ratio)) {
      body.aspect_ratio = input.aspect_ratio || "1:1";
      return { body };
    }
    [body.width, body.height] = input.aspect_ratio === "custom" ? ratio : fit(ratio[0], ratio[1], SHORT_SIDE[body.resolution] || 1080);
    return { body };
  },
  layers(body, input) {
    if (input.engine === "seedream-5.5") {
      return {
        family: "t2i",
        body: {
          name: body.name,
          prompt: body.prompt || "Separate the main elements of the picture",
          model_type: "seedream",
          model_version: "5.5",
          input_images: body.input_images,
          resolution: body.resolution,
          output_format: body.output_format,
          layer_decomposition_options: { max_images: Number(input.max_layers) || 5, text_recognition: Boolean(input.text_recognition) },
        },
      };
    }
    return { body: { ...body, model: "nano-banana-3-layer-decomposition", num_layers: Number(body.num_layers) || 4 } };
  },
  wanImage(body, input) {
    if (body.model === "wan2.6-image") {
      delete body.model;
      return { family: "wan26img", body };
    }
    if (input.bbox && list(body.input_images).length) {
      const perImage = String(input.bbox).split("|");
      body.bbox_list = body.input_images.map((_, i) =>
        String(perImage[i] || "")
          .split(";")
          .map((s) => s.split(/[\s,]+/).filter(Boolean).map((n) => Math.round(Number(n))))
          .filter((b) => b.length)
      );
      if (body.bbox_list.some((boxes) => boxes.length > 2 || boxes.some((b) => b.length !== 4 || b.some((n) => !Number.isFinite(n))))) {
        throw new InputError("Area to change needs four numbers per area (left, top, right, bottom), and at most two areas per picture.");
      }
    }
    return { body };
  },
  pair: (body, input) => ({ body: { ...body, image_urls: [input.first, input.second] } }),
  product(body, input, media) {
    const product = (media.first || [])[0] || {};
    const person = (media.second || [])[0] || {};
    const scale = Number(input.rect_scale) || (product.w && person.w ? person.w / 3 / product.w : 1);
    const width = Math.round((product.w || 1) * scale);
    const height = Math.round((product.h || 1) * scale);
    const at = (v, room) => (v === undefined || v === "" ? Math.max(0, Math.round(room / 2)) : Number(v));
    return {
      body: {
        ...body,
        image_urls: [input.first, input.second],
        product_rect: { x: at(input.rect_x, (person.w || 0) - width), y: at(input.rect_y, (person.h || 0) - height), width, height, rotation: Number(input.rect_rotation) || 0, scale },
      },
    };
  },
  watermark(body, input) {
    if (body.watermark_type === "text") {
      const hex = /^#?([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(String(input.color || "#ffffff").trim());
      if (!hex) throw new InputError("Text color has to look like #ffffff.");
      body.fontcolor = (hex[1] + (hex[2] || "ff")).match(/../g).map((h) => parseInt(h, 16));
    }
    return { body };
  },
  a2eVideo(body, input, media) {
    const mode = input.task || "image";
    body.generation_mode = mode === "text" ? "text-to-video" : mode === "reference" ? "reference-to-video" : "image-to-video";
    if (body.generation_mode === "image-to-video") body.model_type = body.end_image_url ? "FLF2V" : "GENERAL";
    if (!body.easy_mode || body.model_version !== "a2e") delete body.easy_mode;
    if (mode === "text" || mode === "reference") body.generation_params = { aspect_ratio: input.aspect_ratio || "16:9" };
    if (mode === "reference") {
      const refs = references(input, media, { ref_images: "image", ref_videos: "video", ref_audios: "audio" });
      if (!refs.length) throw new InputError("Attach at least one reference image, video or sound.");
      if (refs.length > 12) throw new InputError("At most 12 references in all.");
      const count = {};
      body.generation_params.reference_assets = refs.map((r) => {
        count[r.type] = (count[r.type] || 0) + 1;
        return { asset_id: `${r.type}_${count[r.type]}`, type: r.type, url: r.url, ...(r.sec ? { duration_seconds: r.sec } : {}) };
      });
    }
    return { body };
  },
  wanVideo(body, input, media) {
    if (body.model !== "wan2.7-i2v") delete body.task_type;
    const mode = body.task_type || "first_frame";
    if (mode === "reference_image") {
      body.reference_media = list(input.refs).map((url, i) => {
        const m = (media.refs || [])[i] || {};
        const video = String(m.type || "").startsWith("video/");
        return { type: video ? "reference_video" : "reference_image", url, ...(video && m.sec ? { duration: m.sec } : {}) };
      });
    }
    if (mode !== "first_frame" && mode !== "first_last_frame") delete body.audio_url;
    return { body };
  },
  wanR2v: (body, input, media) => ({ body: { ...body, reference_durations: list(input.reference_urls).map((_, i) => Number(((media.reference_urls || [])[i] || {}).sec) || 0) } }),
  wan3(body, input, media) {
    const items = references(input, media, { first_frame: "first_frame", last_frame: "last_frame", ref_images: "reference_image", ref_videos: "reference_video", ref_audios: "reference_audio" });
    if (input.ref_link) items.push({ type: "link", url: input.ref_link, sec: 0 });
    if (body.mode === "reference" && !items.length) throw new InputError("Attach at least one reference image, video, sound or link.");
    const { prompt, ...rest } = body;
    return { body: { ...rest, input: { prompt, ...(items.length ? { media: items.map(({ sec, ...m }) => ({ ...m, ...(sec ? { duration: sec } : {}) })) } : {}) }, parameters: pick(input, ["resolution", "ratio", "duration", "audio", "prompt_extend", "seed", "watermark"]) } };
  },
  happyWan(body, input, media) {
    const items = references(input, media, { first_frame: "first_frame", last_frame: "last_frame", ref_videos: "reference_video", ref_images: "reference_image", ref_audios: "reference_audio" });
    const mode = input.task || "text";
    if (mode !== "text" && !items.length) throw new InputError("Attach at least one file for this mode.");
    if ((mode === "edit" || mode === "extend") && !list(input.ref_videos).length) throw new InputError("Attach the video first.");
    const parameters = pick(input, ["resolution", "ratio", "duration", "audio"]);
    if (mode === "reference" || mode === "edit" || mode === "extend") parameters.reference_task_type = mode;
    if (mode === "edit") delete parameters.duration;
    const { prompt, ...rest } = body;
    return { body: { ...rest, model: "happy-wan", input: { prompt, ...(items.length ? { media: items.map(({ type, url }) => ({ type, url })) } : {}) }, parameters } };
  },
  happyhorse(body, input, media) {
    if (body.mode === "video-edit" && seconds(media.edit_video_url)) body.input_video_seconds = seconds(media.edit_video_url);
    return { body };
  },
  kling4(body, input) {
    if (body.mode !== "text-to-video") {
      const frames = [
        ...list(input.first_frame).map((url) => ({ type: "first_frame", url })),
        ...list(input.middle_frames).map((url) => ({ type: "middle_frame", url })),
        ...list(input.last_frame).map((url) => ({ type: "last_frame", url })),
      ];
      if (frames.length) body.keyframes = frames;
      if (body.mode === "image-to-video" && !frames.length) throw new InputError("Attach at least one picture.");
      const others = ["reference_image_urls", "reference_video_urls", "base_video_url", "element_ids", "voice_ids"].some((k) => list(body[k]).length);
      if (body.mode === "reference-to-video" && !frames.length && !others) throw new InputError("Attach at least one reference.");
    }
    if (body.version === "4.0-flash") {
      body.resolution = "720p";
      if (Number(body.duration) > 20) throw new InputError("Kling 4.0 Flash makes at most 20 seconds.");
    }
    return { body };
  },
  omni(body, input) {
    const shots = input.shots || "one";
    body.multi_shot = shots !== "one";
    if (body.multi_shot) body.shot_type = shots;
    if (shots === "customize") {
      const rows = String(body.prompt || "").split("\n").map((l) => l.trim()).filter(Boolean).map((l) => /^(\d+)\s*s?\s*[:.)-]\s*(.+)$/.exec(l));
      if (!rows.length || rows.length > 6 || rows.some((r) => !r)) throw new InputError("Write 1 to 6 shots, one per line, each starting with its seconds: 3: she stands up and waves");
      body.multi_prompt = rows.map((r) => ({ prompt: r[2], duration: r[1] }));
      const total = rows.reduce((n, r) => n + Number(r[1]), 0);
      if (total < 3 || total > 15) throw new InputError(`The shots add up to ${total} seconds; the total has to be 3 to 15.`);
      body.duration = String(total);
      delete body.prompt;
    }
    return { body };
  },
  seedance2(body, input, media) {
    if (body.mode === "reference") {
      const n = (k) => list(body[k]).length;
      if (!n("reference_urls") && !n("video_urls") && !n("audio_urls")) throw new InputError("Attach at least one reference image, video or sound.");
      const v2 = ["mini", "fast", "standard"].includes(body.model_version);
      if (v2 && !n("reference_urls") && !n("video_urls")) throw new InputError("Seedance 2.0 needs a picture or a video beside the sound.");
      if (body.omni_reference_task_type === "edit") {
        if (n("video_urls") !== 1) throw new InputError("Editing takes exactly one video.");
        body.duration = -1;
      }
      if (["edit", "extend"].includes(body.omni_reference_task_type)) body.aspect_ratio = "adaptive";
      const secs = seconds(media.video_urls);
      if (secs >= 2 && secs <= 45.5) body.input_video_duration = secs;
    }
    return { body };
  },
  veo(body, input) {
    if (body.generationType === "FIRST_AND_LAST_FRAMES_2_VIDEO") body.imageUrls = [...list(input.first_frame), ...list(input.last_frame)];
    if (input.hd && body.aspectRatio !== "16:9") throw new InputError("The 1080p version needs the 16:9 aspect ratio.");
    return { body, ...(input.hd ? { pollAs: "veohd" } : {}) };
  },
  talking(body, input, media) {
    const secs = seconds(media.audio_url);
    if (secs) body.duration = Math.min(300, Math.max(1, secs));
    // V1 and Talking Video require both prompts; these are the spec's examples.
    if (body.product_version !== "v2") {
      body.prompt = body.prompt || "The person speaks naturally to the camera";
      body.negative_prompt = body.negative_prompt || "blurry, distorted";
    }
    return { body };
  },
  avatar(body, input) {
    const [type, id] = String(input.avatar || "").split(":");
    if (body.isCaptionEnabled) body.captionAlign = { language: input.caption_language || "en" };
    return { body: { ...body, title: "Patchbay", anchor_type: Number(type) || 0, anchor_id: id } };
  },
  twin(body, input) {
    if (input.task === "train") return { path: "userVideoTwin/continueTraining", body: { _id: body._id }, id: body._id };
    if (input.task === "eyes") return { path: "userVideoTwin/eyeContact", body: { _id: body._id }, id: body._id, pollAs: "twineyes" };
    return { body: { ...body, name: input.title || body.name } };
  },
  tts(body, input) {
    const [country, region] = String(input.locale || "en-US").split("-");
    return { body: { ...body, country, region } };
  },
  voice: (body, input) => ({ body: { ...body, name: String(input.title || body.name).slice(0, 60) } }),
  seedAudio(body, input, media) {
    if (body.mode !== "generate") body.model_version = "seed-audio-1.5";
    if (body.mode === "dubbing") {
      body.text_prompt = "";
      body.references = [{ video_url: input.dub_video }];
      body.dubbing_config = { dialogue_enhancement: input.dialogue_enhancement || "off" };
    } else if (body.mode === "separate") {
      body.references = [{ audio_url: input.source_audio }];
    } else {
      const refs = [
        ...list(input.ref_audios).map((audio_url) => ({ audio_url })),
        ...list(input.speaker).map((speaker) => ({ speaker })),
        ...list(input.ref_video).map((video_url) => ({ video_url })),
      ];
      if (input.ref_image && refs.length) throw new InputError("Use a picture, or sounds and a speaker, not both.");
      if (input.ref_video && body.model_version !== "seed-audio-1.5") throw new InputError("A reference video needs version 1.5.");
      if (body.model_version === "seed-audio-1.0" && refs.length > 3) throw new InputError("Version 1.0 takes up to 3 sounds and speakers.");
      body.references = input.ref_image ? [{ image_url: input.ref_image }] : refs;
    }
    const cfg = pick(input, ["speech_rate", "loudness_rate", "pitch_rate"]);
    if (Object.values(cfg).some(Boolean)) body.audio_config = cfg;
    return { body };
  },
  suno(body, input) {
    let { operation, name, ...fields } = body;
    operation = operation || input.operation;
    const [taskId, audioId] = String(input.song || "").split("|");
    if (operation === "separate_made") operation = "separate_vocals";
    if (input.song) {
      fields.audio_id = audioId;
      // Extending names the track alone; every other follow-up names both.
      if (operation !== "extend") fields.source_task_id = taskId;
    }
    if (input.split) fields.source_task_id = input.split;
    if (operation === "lyrics") fields.prompt = input.prompt;
    if (operation === "boost_style") fields.content = input.prompt;
    if (fields.persona_id) fields.persona_model = "voice_persona";
    if (operation === "generate") {
      if (fields.custom_mode && !fields.style) throw new InputError("With your own lyrics and style, fill in at least Style.");
      if (!fields.custom_mode && !fields.prompt) throw new InputError("Describe the song in the prompt.");
      if (fields.custom_mode && list(fields.audio_urls).length) throw new InputError("Reference audio works only without your own lyrics and style.");
    }
    if (operation === "mashup" && list(fields.upload_url_list).length !== 2) throw new InputError("A mashup needs exactly two songs.");
    const need = { mashup: ["style", "title"], add_vocals: ["title", "style", "negative_tags"], add_instrumental: ["title", "tags", "negative_tags"], replace_section: ["prompt", "title", "tags"] }[operation] || [];
    const label = { title: "Title", style: "Style", tags: "Style", negative_tags: "Styles to avoid", prompt: "Prompt" };
    const missing = need.filter((k) => !fields[k]).map((k) => label[k]);
    if (missing.length) throw new InputError(`This needs: ${missing.join(", ")}.`);
    return { body: { name, operation, input: fields } };
  },
  klingimg(body) {
    const n = list(body.input_images).length;
    if (body.output_type === "ecommerce" && (n < 1 || n > 3)) throw new InputError("A shop page needs 1 to 3 pictures.");
    if (body.output_type === "webpage" && n > 2) throw new InputError("A web page takes at most 2 pictures.");
    return { body };
  },
  klingAsset(body, input) {
    const title = String(input.title || "").slice(0, 60);
    if (input.task === "voice") return { path: "klingAssets/voices", body: { name: title, voice_url: body.voice_url } };
    return { body: { ...body, name: title, reference_type: input.task === "video" ? "video_refer" : "image_refer" } };
  },
};

function pick(from, keys) {
  const out = {};
  for (const k of keys) if (from[k] !== undefined && from[k] !== "") out[k] = from[k];
  return out;
}

// Only fields the catalogue declares are read, under the names it gives them,
// so nothing else in the browser's request can reach A2E. `media` is what the
// browser measured about each attached file: {field: [{type, sec, w, h}]}.
export function buildA2eRequest(spec, input, media = {}) {
  const fam = FAMILIES[spec.a2e.family];
  const body = {};
  if (!fam.unnamed) body.name = (typeof input.prompt === "string" && input.prompt.trim().slice(0, 40)) || spec.label;
  for (const f of spec.fields) {
    const v = input[f.name];
    if (v === undefined || v === null || v === "" || f.local) continue;
    body[f.key || f.name] = f.asString ? String(v) : v;
  }
  Object.assign(body, spec.a2e.fixed || {});
  const shape = SHAPES[spec.a2e.shape || spec.a2e.family];
  const made = shape ? shape(body, input, media) : { body };
  const family = made.family || spec.a2e.family;
  return { family: made.pollAs || family, path: made.path || FAMILIES[family].start, body: made.body, id: made.id || null };
}

// Files reach A2E only as links this Worker's own upload route handed out.
function checkMedia(spec, input) {
  for (const f of spec.fields.filter(isFile)) {
    for (const v of list(input[f.name])) {
      let u = null;
      try {
        u = new URL(v);
      } catch {
        /* not a URL */
      }
      if (!u || u.protocol !== "https:" || !A2E_MEDIA_HOST.test(u.hostname)) throw new InputError(`${f.label}: upload the file first.`);
    }
  }
}

// ── Talking to A2E ──────────────────────────────────────────────────────────
// A Worker's fetch sends no User-Agent of its own, and api.a2e.ai answers a
// request without one with a 403 web page (seen live 2026-12-24).
const USER_AGENT = "api-client/1.0";

async function call(env, method, path, body) {
  let res, text;
  try {
    res = await fetch(`${BASE}/${path}`, {
      method,
      headers: { authorization: `Bearer ${env.A2E_API_KEY}`, "user-agent": USER_AGENT, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    text = await res.text();
  } catch (err) {
    return { ok: false, status: 502, error: `A2E did not answer: ${err && err.message ? err.message : err}` };
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, status: 502, error: `A2E sent an unreadable reply (HTTP ${res.status}).` };
  }
  // A refusal can come back as HTTP 200 with a nonzero code.
  if (res.ok && data.code === 0) return { ok: true, status: 200, data: data.data, raw: data };
  return { ok: false, status: res.ok ? 400 : res.status, error: errorText(data, res.status), raw: data };
}

const MINOR = {
  1003: "A2E found a minor in what was sent, so it refused the run.",
  1004: "A2E suspects an input shows a minor, so it stopped the run. Use a different picture.",
};

function errorText(data, status) {
  const code = data && data.code;
  if (MINOR[code]) return MINOR[code];
  const said = [data && (data.msg || data.message || data.err_message)].filter((s) => typeof s === "string" && s.trim());
  const fields = Array.isArray(data && data.errors) ? data.errors.map((e) => [e.field, e.message].filter(Boolean).join(" ")).filter(Boolean) : [];
  return `A2E: ${said[0] || `HTTP ${status}`}${fields.length ? ` (${fields.join("; ")})` : ""}`;
}

const notConfigured = () => json({ error: "A2E is not configured (A2E_API_KEY missing)." }, 500);

export async function startA2e(spec, input, media, env) {
  if (!env.A2E_API_KEY) return notConfigured();
  let req;
  try {
    checkMedia(spec, input);
    req = buildA2eRequest(spec, input, media || {});
  } catch (err) {
    if (err instanceof InputError) return json({ error: err.message }, 400);
    throw err;
  }
  const r = await call(env, "POST", req.path, req.body);
  if (!r.ok) return json({ error: r.error }, r.status);

  const fam = FAMILIES[req.family];
  if (fam.sync) {
    const urls = typeof r.data === "string" ? [r.data] : collect(r.data, fam.out);
    if (!urls.length) return json({ error: "A2E finished but returned no file." }, 502);
    return json({ status: "succeeded", generation_url: urls, kind: kindOf(urls[0]) || spec.kind });
  }
  // One record, a list of them (several images), or one carrying the rest.
  const records = Array.isArray(r.data) ? r.data : list(r.data && r.data.all_records).length ? r.data.all_records : [r.data];
  const ids = [...new Set(records.map((d) => d && d._id).filter(Boolean))];
  if (!ids.length && req.id) ids.push(req.id);
  if (!ids.length) {
    // Its content check answers a success with {nsfw_detected, message} and no
    // task; nothing ran, so nothing was charged.
    const d = r.data && !Array.isArray(r.data) ? r.data : {};
    const said = d.message || (r.raw && r.raw.msg) || "";
    if (d.nsfw_detected) return json({ error: `A2E's content check stopped this before it ran.${said ? ` It said: ${said}` : ""}` }, 422);
    return json({ error: `A2E accepted the request but started nothing.${said ? ` It said: ${said}` : ""}` }, 502);
  }
  return json({ id: `a2e_${req.family}_${ids.join(".")}` });
}

// ── Reading a finished task ─────────────────────────────────────────────────
const isUrl = (v) => typeof v === "string" && /^https?:\/\//.test(v);

function collect(d, keys) {
  for (const k of keys) {
    const found = list(d && d[k]).map((x) => (x && typeof x === "object" ? x.url : x)).filter(isUrl);
    if (found.length) return found;
  }
  return [];
}

const KINDS = { video: /\.(mp4|mov|webm|mkv|m4v)$/i, audio: /\.(mp3|wav|m4a|aac|ogg|flac)$/i, image: /\.(png|jpe?g|webp|gif|svg|bmp|avif)$/i, file: /\.(mid|midi|zip|srt|vtt|json|txt)$/i };

// Swaps and watermarks return a picture or a video depending on what went in,
// so the file says what it is rather than the catalogue.
function kindOf(url) {
  let path = "";
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  return Object.keys(KINDS).find((k) => KINDS[k].test(path)) || null;
}

function textUrl(text) {
  let bin = "";
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return `data:text/plain;charset=utf-8;base64,${btoa(bin)}`;
}

function readSeedAudio(d) {
  const first = isUrl(d.result_url) ? d.result_url : null;
  const kind = first ? kindOf(first) : null;
  const rest = list(d.result_assets).filter((a) => a && isUrl(a.url) && (!kind || kindOf(a.url) === kind)).map((a) => a.url);
  return { urls: [...new Set([first, ...rest].filter(Boolean))] };
}

function readSuno(d) {
  const tracks = list(d.tracks);
  const from = (k) => [...new Set(tracks.map((t) => t && t[k]).filter(isUrl))];
  if (d.operation === "music_video") {
    const video = from("video_url");
    if (video.length) return { urls: video };
  }
  const audio = from("audio_url");
  if (audio.length) return { urls: audio };
  if (isUrl(d.result_url)) return { urls: [d.result_url] };
  if (d.operation === "voice_create") return { text: "The voice is ready. Pick it in Suno Music, under My singing voice." };
  const text = plainText(d.result);
  return text ? { text } : { urls: [] };
}

// Suno's word results: lyrics, a style, a phrase to read, words with times.
// Whatever shape they come in, the readable strings are what is wanted.
function plainText(v) {
  if (v == null) return "";
  if (typeof v === "string") return v.trim();
  if (typeof v !== "object") return String(v);
  if (Array.isArray(v)) {
    if (v.length && v.every((w) => w && typeof w === "object" && (w.word !== undefined || w.startS !== undefined))) {
      return v.map((w) => `${Number(w.startS ?? w.start_s ?? w.start ?? 0).toFixed(2)}  ${String(w.word ?? w.text ?? "").trim()}`).join("\n");
    }
    return v.map(plainText).filter(Boolean).join("\n\n");
  }
  const parts = [];
  if (typeof v.title === "string" && v.title.trim()) parts.push(v.title.trim());
  for (const k of ["text", "lyrics", "styles", "style", "phrase", "words", "instruments"]) if (v[k] != null) parts.push(plainText(v[k]));
  return parts.filter(Boolean).join("\n") || JSON.stringify(v, null, 2);
}

const DONE = new Set(["completed", "success", "succeed", "succeeded"]);
const FAILED = new Set(["failed", "fail", "blocked", "block", "canceled", "cancelled", "error"]);

// One record → {state, urls, text, credits, error}.
function readTask(fam, d) {
  const status = String(d.current_status || d.status || "").toLowerCase();
  const credits = typeof d.coins === "number" ? d.coins : null;
  if (FAILED.has(status)) {
    const why = MINOR[d.failed_code] || d.failed_message || d.failed_reason || d.failed_code || "The run failed.";
    const refund = d.hasRefundCoin && !d.refund_pending ? " The credits were refunded." : d.refund_pending ? " A refund is on its way." : "";
    return { state: "failed", error: `${MINOR[d.failed_code] ? "" : "A2E: "}${why}${refund}` };
  }
  const got = fam.read ? (DONE.has(status) ? fam.read(d) : {}) : { urls: collect(d, fam.out) };
  const urls = got.urls || [];
  if (fam.waitForOutput ? !urls.length : !DONE.has(status)) return { state: "processing" };
  return { state: "done", urls, text: got.text || (urls.length ? "" : fam.done || ""), credits };
}

export const isA2eJob = (id) => id.startsWith("a2e_");

export async function pollA2e(id, env) {
  if (!env.A2E_API_KEY) return notConfigured();
  const m = /^a2e_([a-z0-9]+)_([A-Za-z0-9-]{6,64}(?:\.[A-Za-z0-9-]{6,64}){0,15})$/.exec(id);
  const fam = m && Object.hasOwn(FAMILIES, m[1]) ? FAMILIES[m[1]] : null;
  if (!fam || (!fam.detail && !fam.list)) return json({ error: "Invalid id." }, 400);

  const tasks = await Promise.all(
    m[2].split(".").map(async (one) => {
      const r = await call(env, "GET", fam.list || fam.detail(one));
      if (!r.ok) return { state: "unread", status: r.status, error: r.error };
      const d = fam.list ? list(r.data).find((x) => x && x._id === one) : r.data;
      if (!d) return { state: "processing" };
      const t = readTask(fam, d);
      if (t.state !== "done" || !fam.hd) return t;
      const hd = await call(env, "GET", fam.hd(one));
      const urls = hd.ok ? [hd.data].flat().map((x) => (x && typeof x === "object" ? x.url || x.result_url || x.resultUrl || x.hd_video_url : x)).filter(isUrl) : [];
      // The upscale finishes after the video does; until then keep asking.
      return urls.length ? { ...t, urls } : { state: "processing" };
    })
  );
  // A check that failed says nothing about the task: pass its status on, and
  // the browser asks again if that is worth doing.
  const unread = tasks.find((t) => t.state === "unread");
  if (unread) return json({ error: unread.error }, unread.status);
  if (tasks.some((t) => t.state === "processing")) return json({ status: "processing" });

  const done = tasks.filter((t) => t.state === "done");
  if (!done.length) return json({ status: "failed", message: tasks[0].error });
  const credits = done.every((t) => t.credits != null) ? done.reduce((n, t) => n + t.credits, 0) : null;
  const metadata = { credits, ...(done.length < tasks.length ? { note: `${tasks.length - done.length} of ${tasks.length} failed: ${tasks.find((t) => t.error).error}` } : {}) };
  const urls = done.flatMap((t) => t.urls);
  if (urls.length) return json({ status: "succeeded", generation_url: urls, kind: kindOf(urls[0]) || undefined, metadata: { ...metadata, ...(fam.done ? { note: fam.done } : {}) } });
  const text = done.map((t) => t.text).filter(Boolean).join("\n\n");
  if (text) return json({ status: "succeeded", generation_url: [textUrl(text)], kind: "text", metadata });
  return json({ status: "succeeded", metadata, message: "A2E marked it finished but returned no file." });
}

// ── Prices ──────────────────────────────────────────────────────────────────
const PLACEHOLDER = { video: "https://example.com/input.mp4", audio: "https://example.com/input.mp3" };

// What this run would cost and what is left, without running or uploading
// anything: attached files are stood in for by a placeholder and the length the
// browser read off them. Doubles as the check that the form is complete, before
// any upload is paid for.
export async function quoteA2e(request, env) {
  if (!env.A2E_API_KEY) return notConfigured();
  const asked = await request.json().catch(() => null);
  const spec = asked && SPECS.get(asked.model);
  if (!spec || !asked.input || typeof asked.input !== "object") return json({ error: "Nothing to price." }, 400);
  const media = asked.media && typeof asked.media === "object" ? asked.media : {};
  const input = { ...asked.input };
  const total = { video: 0, audio: 0 };
  for (const f of spec.fields.filter(isFile)) {
    if (input[f.name] === undefined) continue;
    const kinds = list(input[f.name]).map((_, i) => String(((media[f.name] || [])[i] || {}).type || f.accept || "image/").split("/")[0]);
    const urls = kinds.map((k) => PLACEHOLDER[k] || "https://example.com/input.jpg");
    input[f.name] = f.asArray ? urls : urls[0];
    kinds.forEach((k, i) => k in total && (total[k] += Number(((media[f.name] || [])[i] || {}).sec) || 0));
  }
  let req;
  try {
    req = buildA2eRequest(spec, input, media);
  } catch (err) {
    if (err instanceof InputError) return json({ problem: err.message, left: await balance(env) });
    throw err;
  }
  const requestBody = { ...req.body };
  if (total.video && requestBody.input_video_duration === undefined) requestBody.input_video_duration = total.video;
  if (total.audio) requestBody.input_audio_duration = total.audio;
  // The image upscaler is priced by the size that comes back.
  const src = (media.source_url || [])[0];
  if (src && src.w && src.h) Object.assign(requestBody, { origin_width: src.w, origin_height: src.h });
  const listed = listPrice(req, total.video);
  const [q, left, listPriced] = await Promise.all([
    listed ? null : call(env, "POST", "generation/quote", { endpoint: `/api/v1/${req.path}`, requestBody }),
    balance(env),
    listed ? sumPrices(listed, env) : null,
  ]);
  if (listed) return json({ credits: listPriced, exact: listPriced != null, left });
  const d = q.ok ? q.data : null;
  const known = Boolean(d && d.available && typeof d.coins === "number");
  return json({ credits: known ? d.coins : null, exact: known && d.exact !== false, left });
}

// Runs the quote route does not price, as [entry in A2E's live price list,
// how many]. Null: ask for a quote instead. Checked on 2026-12-24: it refuses
// every Suno operation but generate, has no watermark, avatar, voice or asset
// route, and prices extending a video only once the file is uploaded.
function listPrice(req, videoSeconds) {
  const b = req.body;
  if (req.family === "suno" && b.operation !== "generate") {
    const stem = { split_stem: "separate_stem", split_stem_advanced: "separate_advanced" }[b.input.type];
    return [[`suno_${b.operation === "separate_vocals" && stem ? stem : b.operation}`, 1]];
  }
  if (req.family === "watermark") return [["watermark", 1]];
  if (req.family === "voice") return [[`voice_clone_model_costs.${b.model || "a2e"}`, 1]];
  if (req.path === "klingAssets/voices") return [["kling_custom_voice", 1]];
  if (req.path === "userVideoTwin/continueTraining") return [["video_twin", 1]];
  // A video avatar costs nothing until it is deep-trained.
  if (req.path === "userVideoTwin/startTraining") return b.image_url ? [["image_twin", 1]] : b.skipPreview ? [["video_twin", 1]] : [];
  if (req.family.startsWith("veo") && b.generationType === "REFERENCE_2_VIDEO") return [[b.model === "veo3" ? "veo_video_quality" : "veo_video_fast", 1]];
  if (req.family === "i2v" && b.starting_video_url) {
    const n = Number(b.number_of_images) || 1;
    const past = Math.max(0, Math.ceil(videoSeconds - 30.05)) * 2;
    return [
      [b.model_version === "a2e-v2" ? "image2video_v2_base" : "image2video_base", (Number(b.video_time) || 5) * n],
      ...(b.model_version === "a2e" && b.auto_add_audio ? [["thinksound", n]] : []),
      ...(past ? [[null, past * n]] : []),
    ];
  }
  return null;
}

let priceList = { at: 0, prices: null };

async function sumPrices(entries, env) {
  if (!entries.length) return 0;
  if (!priceList.prices || Date.now() - priceList.at > 10 * 60 * 1000) {
    const r = await call(env, "GET", "feature-pricing");
    if (!r.ok || !r.data || !r.data.prices) return null;
    priceList = { at: Date.now(), prices: r.data.prices };
  }
  let sum = 0;
  for (const [key, n] of entries) {
    const each = key === null ? 1 : (priceList.prices[key] || {}).credits;
    if (typeof each !== "number") return null;
    sum += each * n;
  }
  return sum;
}

// Not in the published spec, but it is the balance the account page shows
// (330 on 2026-12-24, matching the credit history). Null if it ever goes.
async function balance(env) {
  const r = await call(env, "GET", "user/remainingCoins");
  return r.ok && r.data && typeof r.data.coins === "number" ? r.data.coins : null;
}

// ── Uploads ─────────────────────────────────────────────────────────────────
const EXT = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/heic": "heic", "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm", "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav", "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/aac": "aac", "audio/ogg": "ogg" };

// The browser sends the file as the bare request body, so a large video streams
// through instead of being held in memory. A2E charges a credit for each upload
// link it issues. Its links are public to anyone who has them and last days, so
// the name is random and says nothing about the file.
export async function uploadA2e(request, env) {
  if (!env.A2E_API_KEY) return notConfigured();
  const contentType = (request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const size = Number(request.headers.get("content-length"));
  if (!/^(image|video|audio)\/[a-z0-9.+-]+$/.test(contentType)) return json({ error: "Only pictures, videos and audio can be uploaded." }, 400);
  if (!(size > 0) || !request.body) return json({ error: "The file is empty." }, 400);
  const ext = EXT[contentType] || contentType.split("/")[1].replace(/[^a-z0-9]/g, "").slice(0, 5);
  const link = await call(env, "POST", "r2/upload-presigned-url", { key: `${crypto.randomUUID()}.${ext}`, purpose: "STAGING", contentType, contentLength: size, expiresIn: 600 });
  if (!link.ok) return json({ error: link.error }, link.status);
  const { uploadUrl, cdnUrl } = link.data || {};
  if (!isUrl(uploadUrl) || !isUrl(cdnUrl)) return json({ error: "A2E returned no upload link." }, 502);

  // Storage refuses a body of unknown length; a fixed-length stream keeps it.
  let body;
  if (typeof FixedLengthStream !== "undefined") {
    const fixed = new FixedLengthStream(size);
    request.body.pipeTo(fixed.writable).catch(() => {});
    body = fixed.readable;
  } else {
    body = await request.arrayBuffer();
  }
  const put = await fetch(uploadUrl, { method: "PUT", headers: { "content-type": contentType }, body }).catch((err) => ({ ok: false, status: err.message }));
  if (!put.ok) return json({ error: `A2E's storage refused the file (${put.status}).` }, 502);
  return json({ url: cdnUrl });
}

// ── Live lists ──────────────────────────────────────────────────────────────
const rowsOf = (d) => (Array.isArray(d) ? d : list(d && (d.rows || d.list || d.data)));
const day = (t) => (t ? String(t).slice(0, 10) : "");
const named = (d, fallback) => `${d.name || d.title || fallback}${d.createdAt ? ` · ${day(d.createdAt)}` : ""}`;

const sunoDone = async (env, ...ops) => {
  const r = await call(env, "GET", "suno/allRecords?pageNum=1&pageSize=100");
  return r.ok ? { ok: true, rows: rowsOf(r.data).filter((d) => d && d.current_status === "completed" && (!ops.length || ops.includes(d.operation))) } : r;
};
const klingAssets = (kind) => async (env) => {
  const r = await call(env, "GET", "klingAssets");
  return r.ok ? rowsOf(r.data).filter((a) => a && a.status === "succeed" && a.asset_id && (a.kind || "element") === kind).map((a) => ({ value: a.asset_id, label: named(a, kind) })) : r;
};
const simple = (path, map) => async (env) => {
  const r = await call(env, "GET", path);
  return r.ok ? rowsOf(r.data).filter((d) => d && d._id).map(map).filter(Boolean) : r;
};

const LISTS = {
  async voices(env, by) {
    const [country, region] = /^[a-z]{2,3}-[A-Z]{2}$/.test(by) ? by.split("-") : ["en", "US"];
    const r = await call(env, "GET", `anchor/voice_list?country=${country}&region=${region}&voice_map_type=en-US`);
    if (!r.ok) return r;
    return rowsOf(r.data).flatMap((g) =>
      list(g.children).map((v) => ({ value: v.value, label: `${v.label}${v.ttsRate != null ? ` (${v.ttsRate} cr / 10 s)` : ""}`, group: g.label === "female" ? "Female" : g.label === "male" ? "Male" : g.label }))
    );
  },
  myvoices: simple("userVoice/completedRecord", (d) => ({ value: d._id, label: named(d, "Voice") })),
  async avatars(env) {
    const [all, mine] = await Promise.all([call(env, "POST", "anchor/list", { web_type: "a2e" }), call(env, "POST", "custom_avatar/list", {})]);
    if (!all.ok) return all;
    const card = (type) => (a) => ({ value: `${type}:${a._id}`, label: a.name || "Avatar", image: a.decode_img || a.img || a.cover_url || a.people_img || "" });
    const own = mine.ok ? rowsOf(mine.data).filter((a) => a && a._id) : [];
    const ids = new Set(own.map((a) => a._id));
    return [...own.map(card(1)), ...rowsOf(all.data).filter((a) => a && a._id && !ids.has(a._id)).map(card(0))];
  },
  twins: simple("userVideoTwin/records?pageNum=1&pageSize=50", (d) => (d.video_url ? { value: d._id, label: named(d, "Avatar") } : null)),
  elements: klingAssets("element"),
  klingvoices: klingAssets("voice"),
  drafts: simple("klingVideo/allRecords?pageNum=1&pageSize=50", (d) =>
    d.version === "4.5-preview" && d.resolution === "480p" && d.current_status === "completed" && !(Date.parse(d.draft_expires_at) < Date.now())
      ? { value: d._id, label: named({ name: String(d.prompt || "").slice(0, 50), createdAt: d.createdAt }, "Draft") }
      : null
  ),
  async songs(env) {
    const r = await sunoDone(env);
    return r.ok ? r.rows.flatMap((d) => list(d.tracks).filter((t) => t && t.id).map((t, i) => ({ value: `${d._id}|${t.id}`, label: `${named({ name: t.title || d.name, createdAt: d.createdAt }, "Song")} · ${i + 1}` }))) : r;
  },
  async splits(env) {
    const r = await sunoDone(env, "separate_vocals");
    return r.ok ? r.rows.map((d) => ({ value: d._id, label: named(d, "Split song") })) : r;
  },
  async phrases(env) {
    const r = await sunoDone(env, "voice_validate", "voice_regenerate");
    return r.ok ? r.rows.map((d) => ({ value: d._id, label: (plainText(d.result) || named(d, "Phrase")).slice(0, 80) })) : r;
  },
  async sungvoices(env) {
    const r = await sunoDone(env, "voice_create");
    return r.ok ? r.rows.map((d) => ({ value: d._id, label: named({ name: (d.input && d.input.voice_name) || d.name, createdAt: d.createdAt }, "Voice") })) : r;
  },
  async speakers(env, by) {
    const r = await call(env, "GET", "seedAudio/speakers");
    return r.ok ? rowsOf(r.data).filter((s) => s && s.id && list(s.languages).includes(by || "en")).map((s) => ({ value: s.id, label: s.name || s.id, group: s.gender === "female" ? "Female" : s.gender === "male" ? "Male" : "Other" })) : r;
  },
};

export async function optionsA2e(url, env) {
  if (!env.A2E_API_KEY) return notConfigured();
  const name = url.searchParams.get("list") || "";
  if (!Object.hasOwn(LISTS, name)) return json({ error: "Unknown list." }, 400);
  const got = await LISTS[name](env, url.searchParams.get("by") || "");
  return Array.isArray(got) ? json({ options: got }) : json({ error: got.error }, got.status);
}
