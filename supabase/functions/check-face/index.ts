// Supabase Edge Function: check-face
//
// Проверка кадра из видео прихода: видно ли на нём лицо человека. С 16.12.2026
// приход записывается только после ролика (v170), но снять можно пол или
// закрыть камеру пальцем — такие ролики не засчитываем, человеку пишем
// «Сними нормально».
//
// Телефон шлёт 1–2 кадра JPEG (небольших, ~320 px) из уже снятого ролика.
// Ответ: { ok: true, face: boolean, reason } или { error, code }.
// При любой ошибке (нет ключа, нет денег, API недоступен) телефон отметку
// ПРОПУСКАЕТ: из-за нашей поломки человек не должен остаться без прихода.
//
// Разворачивается с проверкой JWT на шлюзе (--verify-jwt): данных не пишет,
// нужен только вошедший пользователь.
//
// Секрет ANTHROPIC_API_KEY — тот же, что у check-zone и read-receipt.

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

const SCHEMA = {
  type: "object",
  properties: {
    face: { type: "boolean" },
    reason: { type: "string", enum: ["face", "covered", "dark", "no_person", "blurred", "other"] },
  },
  required: ["face", "reason"],
  additionalProperties: false,
};

const PROMPT = `Это кадры из короткого селфи-видео, которым сотрудник подтверждает приход на работу.
Ответь, видно ли на кадрах лицо живого человека.

"face": true — хотя бы на одном кадре видно лицо человека (можно частично, сбоку, в шапке, в очках, при плохом свете — главное, что это лицо).
"face": false — лица нет ни на одном кадре: камера закрыта пальцем или чем-то, снят пол, потолок, стена или предмет, кадр чёрный.

"reason": "face" если лицо есть; иначе "covered" (закрыто пальцем/рукой/предметом), "dark" (почти чёрный кадр),
"no_person" (снят пол, стена, потолок, предмет), "blurred" (ничего не разобрать), "other".
Фото лица на экране другого телефона или на бумаге — это не живой человек: "face": false, "reason": "other".`;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
    if (!apiKey) return json({ error: "Не настроен ключ ANTHROPIC_API_KEY", code: "no_key" });

    const body = await req.json().catch(() => null);
    const frames: string[] = Array.isArray(body?.frames) ? body.frames.filter((f: unknown) => typeof f === "string").slice(0, 3) : [];
    if (!frames.length) return json({ error: "Нет кадров", code: "bad_request" }, 400);
    // ~200 КБ на кадр с запасом — большие кадры телефону слать незачем
    if (frames.some((f) => f.length > 400_000)) return json({ error: "Кадр слишком большой", code: "bad_request" }, 400);

    const content = [
      ...frames.map((data) => ({
        type: "image",
        source: { type: "base64", media_type: "image/jpeg", data: data.replace(/^data:image\/\w+;base64,/, "") },
      })),
      { type: "text", text: PROMPT },
    ];

    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01",
        "anthropic-beta": "server-side-fallback-2026-07-01",
      },
      body: JSON.stringify({
        model: "claude-opus-5-5",
        max_tokens: 2000,
        // Задача простая, а человек стоит и ждёт: думать долго незачем
        output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
        fallbacks: "default",
        messages: [{ role: "user", content }],
      }),
    });
    if (!resp.ok) {
      const errText = await resp.text();
      const low = errText.toLowerCase();
      const code = low.includes("credit balance") || low.includes("billing") ? "no_credit"
                 : resp.status === 401 || resp.status === 403 ? "bad_key"
                 : resp.status === 429 ? "rate_limit" : "api";
      console.log("check-face api error", resp.status, errText.slice(0, 500));
      return json({ error: "Ошибка Claude API", code });
    }
    const data = await resp.json();
    console.log("check-face usage", JSON.stringify({ stop: data.stop_reason, ...data.usage }));
    if (data.stop_reason === "refusal") return json({ error: "Запрос отклонён моделью", code: "refusal" });

    const raw = Array.isArray(data.content)
      ? data.content.filter((b: { type: string }) => b.type === "text").map((b: { text: string }) => b.text).join("")
      : "";
    let parsed: { face: boolean; reason: string } | null = null;
    try { parsed = JSON.parse(raw); } catch (_e) { /* ниже */ }
    if (!parsed || typeof parsed.face !== "boolean") return json({ error: "Не удалось разобрать ответ", code: "unparsed" });
    return json({ ok: true, face: parsed.face, reason: parsed.reason || "" });
  } catch (e) {
    console.log("check-face crash", String(e));
    return json({ error: String(e), code: "crash" }, 500);
  }
});
