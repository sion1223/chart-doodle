// Supabase Edge Function: AI character art for Chart Doodle Oracle.
//
// POST /functions/v1/chart-doodle-art
//   { char, dir, aspect: "16:9", sig: number[48], line: "data:image/png;base64,..." }
//
// 1. Looks for previously generated art of the same character whose shape signature
//    (chart + forecast path, 48 samples in 0..1) is close enough; if found, reuses it.
// 2. Otherwise generates new art through the BAZE image API from the line sketch,
//    stores it in Storage (bucket "doodle-art") with its signature, and returns it.
//
// Secrets: BAZE_API_KEY (required). Optional: BAZE_IMAGE_MODEL, DOODLE_STYLE, DOODLE_IP_DAILY_LIMIT, DOODLE_GLOBAL_DAILY_LIMIT, DOODLE_MATCH_RMS.
// Deploy:  supabase functions deploy chart-doodle-art --no-verify-jwt

import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
};
const SIG_LEN = 48;
const ASPECTS = new Set(["1:1", "4:3", "3:2", "16:9", "21:9"]);
const MODEL = Deno.env.get("BAZE_IMAGE_MODEL") ?? "gemini-3.1-flash-lite-image";
const IP_LIMIT = +(Deno.env.get("DOODLE_IP_DAILY_LIMIT") ?? 20);
const GLOBAL_LIMIT = +(Deno.env.get("DOODLE_GLOBAL_DAILY_LIMIT") ?? 150);
// Reuse when the root-mean-square gap between shapes is under this (fraction of chart height).
// 0.06 keeps reused art close enough that the page can line it up with the new chart.
const MATCH_RMS = +(Deno.env.get("DOODLE_MATCH_RMS") ?? 0.06);

// Drawing style. Each style keeps its own saved art (it is stored with the aspect, e.g. "marker2:16:9"),
// so switching style starts a fresh set instead of reusing pictures drawn the old way.
//   marker2 (default): clean, cute meme doodle in thick black marker that reads at a glance
//   crayon2: kid's crayon drawing, rougher but still recognisable
//   mspaint: the original "drawn badly on purpose" prompt (saved art from before uses plain "16:9" etc.)
type Style = { tag: string; look: string };
const STYLES: Record<string, Style> = {
  marker2: {
    tag: "marker2",
    look:
      `Style: a simple, funny cartoon doodle in thick black felt-tip marker on plain white paper, like a meme sticker. ` +
      `One even, bold stroke width everywhere (about as thick as the chart line), slightly hand-drawn but confident lines, ` +
      `simple closed shapes, big round dot eyes and a small expressive mouth. Few details: only what is needed to recognise it instantly.`,
  },
  crayon2: {
    tag: "crayon2",
    look:
      `Style: a child's black crayon drawing on plain white paper. Thick, slightly wobbly lines of even weight, simple shapes, ` +
      `big dot eyes and a goofy smile. Rough, but the subject must still be recognisable at a glance.`,
  },
  mspaint: {
    tag: "",
    look:
      `Draw it badly on purpose, like someone scribbling with a mouse in MS Paint: shaky, wobbly, uneven strokes that overshoot, ` +
      `wiggle and don't close neatly, lopsided proportions, nothing smooth or symmetrical.`,
  },
};
const STYLE = STYLES[Deno.env.get("DOODLE_STYLE") ?? "marker2"] ?? STYLES.marker2;
const styleKey = (aspect: string) => (STYLE.tag ? `${STYLE.tag}:${aspect}` : aspect);

// Character list shared with the page: same as /characters.json in the repo root, minus the "look" drawing data.
import CHARS from "./characters.json" with { type: "json" };
const SUBJECT: Record<string, [string, string]> = {};
for (const [id, c] of Object.entries(CHARS.custom as Record<string, { subject: string; layout: string }>)) SUBJECT[id] = [c.subject, c.layout];
for (const g of CHARS.generic as Array<{ id: string; subject: string; arche: string; pe: string; qe: string }>) {
  const layout = (CHARS.archetypes as Record<string, { layout: string }>)[g.arche].layout.replace("{part}", g.pe).replace("{past}", g.qe);
  SUBJECT[g.id] = [g.subject, layout];
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

async function sha(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s + "|chart-doodle"));
  return [...new Uint8Array(b)].slice(0, 12).map((x) => x.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Use POST." }, 405);

  let body: { char?: string; dir?: number; aspect?: string; sig?: number[]; line?: string; reuseOnly?: boolean };
  try { body = await req.json(); } catch { return json({ error: "Body must be JSON." }, 400); }
  const { char = "", dir = 0, aspect = "4:3", sig, line, reuseOnly } = body;
  if (!SUBJECT[char]) return json({ error: "Unknown character." }, 400);
  if (!ASPECTS.has(aspect)) return json({ error: "Unsupported aspect." }, 400);
  if (!Array.isArray(sig) || sig.length !== SIG_LEN || sig.some((v) => typeof v !== "number" || !isFinite(v) || v < -1 || v > 2)) {
    return json({ error: `sig must be ${SIG_LEN} numbers.` }, 400);
  }

  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const publicUrl = (path: string) => sb.storage.from("doodle-art").getPublicUrl(path).data.publicUrl;
  const vec = `[${sig.map((v) => v.toFixed(4)).join(",")}]`;

  // 1) reuse
  const { data: hit, error: mErr } = await sb.rpc("match_doodle_art_v2", { p_char: char, p_sig: vec, p_aspect: styleKey(aspect) });
  if (mErr) return json({ error: `Lookup failed: ${mErr.message}` }, 500);
  const best = hit?.[0];
  const rms = best ? best.distance / Math.sqrt(SIG_LEN) : Infinity;
  if (best && rms <= MATCH_RMS) {
    sb.rpc("doodle_art_hit", { p_id: best.id }).then(() => {}, () => {});
    return json({ url: publicUrl(best.image_path), reused: true, similarity: Math.max(0, 1 - rms * 4) });
  }
  if (reuseOnly) return json({ reused: false, miss: true });

  // 2) generate
  const key = Deno.env.get("BAZE_API_KEY");
  if (!key) return json({ error: "BAZE_API_KEY is not set on this Supabase project." }, 503);
  if (typeof line !== "string" || !line.startsWith("data:image/png;base64,") || line.length > 3_000_000) {
    return json({ error: "line must be a PNG data URL under 2MB." }, 400);
  }
  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";
  const { data: ok, error: lErr } = await sb.rpc("doodle_try_generate", { p_ip: await sha(ip), p_ip_limit: IP_LIMIT, p_global_limit: GLOBAL_LIMIT });
  if (lErr) return json({ error: `Limit check failed: ${lErr.message}` }, 500);
  if (!ok) return json({ error: "Daily drawing limit reached.", limited: true }, 429);

  const [subject, layout] = SUBJECT[char];
  // The sketch is the page's own doodle (chart line + rough character strokes) at the chart area's aspect ratio.
  // The page lines the result up with the chart afterwards and draws the chart line itself, so the model's job is
  // to turn the rough strokes into a clear character that is built on that line, in the same place and size.
  // Written as one clear instruction per sentence, positive first (image models follow a described target better
  // than a list of things to avoid).
  const prompt =
    `Turn this rough sketch into a finished drawing of ${subject}. ` +
    `The long wiggly line that starts at the left edge is a stock price chart, and it is the outline the character is built on: ${layout}. ` +
    `Keep the whole picture exactly as framed: the chart line and every sketch stroke stay at the same position and size, with no zoom, crop, shift or tilt. ` +
    `Redraw the rough strokes as the parts of the character they stand for, and add what is missing (face, eyes, legs, tail and so on) attached to the chart line, so that it reads as one ${subject} at first glance. ` +
    `${STYLE.look} ` +
    `Only black lines on a pure white background: no color, no gray, no shading or hatching, no filled areas except tiny dot eyes, no background scenery, no text, no frame.`;

  let r: Response;
  try {
    r = await fetch("https://api.baze.co/v1/gateway/images/generate/", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "User-Agent": "chart-doodle/1.0" },
      body: JSON.stringify({ model: MODEL, prompt, aspect_ratio: aspect, input_images: [line] }),
      signal: AbortSignal.timeout(90_000),
    });
  } catch (e) {
    return json({ error: `Image service did not answer: ${(e as Error).message}` }, 504);
  }
  const out = await r.json().catch(() => ({}));
  const url: string | undefined = out?.data?.[0]?.url;
  if (!r.ok || !url) return json({ error: `Image service failed (${r.status}).`, detail: out?.detail ?? out?.error ?? null }, 502);

  let bytes: Uint8Array, type = "image/png";
  if (url.startsWith("data:")) {
    const [head, b64] = url.split(",", 2);
    type = head.slice(5).split(";")[0] || type;
    bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  } else {
    const img = await fetch(url);
    type = img.headers.get("content-type") ?? type;
    bytes = new Uint8Array(await img.arrayBuffer());
  }
  const ext = type.includes("jpeg") ? "jpg" : type.includes("webp") ? "webp" : "png";
  const path = `${char}/${crypto.randomUUID()}.${ext}`;
  const { error: uErr } = await sb.storage.from("doodle-art").upload(path, bytes, { contentType: type, cacheControl: "31536000" });
  if (uErr) return json({ error: `Saving the image failed: ${uErr.message}` }, 500);
  const { error: iErr } = await sb.from("doodle_art").insert({ char, dir: Math.sign(dir), aspect: styleKey(aspect), sig: vec, image_path: path, model: MODEL });
  if (iErr) return json({ error: `Saving the record failed: ${iErr.message}` }, 500);

  return json({ url: publicUrl(path), reused: false });
});
