// Supabase Edge Function: check-zone
//
// Проверка фотоотчёта по зоне чек-листа. Сотрудник снял зону («Барная
// стойка»), функция показывает модели эталонные снимки зоны и его снимок и
// получает ответ: принято / что доделать / переснять. Итог пишется в
// checklist_logs.zone_reports через checklist_zone_report_put — с телефона
// это поле не меняется (триггер в базе), так что «принято» нельзя вписать
// себе самому.
//
// Развёрнута без проверки JWT на шлюзе: токен проверяем сами — как в
// admin-set-user-ban — и по нему узнаём, кто снимал.
//
// POST { logId, zoneId, photoUrl }
// Ответ: { ok, report: {url, verdict, issues, comment, by, at, attempts} }
//   или { error, code } — code: no_key | no_credit | bad_key | rate_limit | api | refusal | unparsed
//
// Секрет ANTHROPIC_API_KEY — тот же, что у read-receipt и ask-slon.

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const svc = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json" };
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

async function rest(path: string) {
  const res = await fetch(`${SB_URL}/rest/v1/${path}`, { headers: svc });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return await res.json();
}

const VERDICT_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["ok", "fix", "retake"] },
    issues: { type: "array", items: { type: "string" } },
    comment: { type: "string" },
  },
  required: ["verdict", "issues", "comment"],
  additionalProperties: false,
};

function prompt(zoneName: string, criteria: string, refCount: number, dept: string) {
  return `Ты старший смены в баре-кальянной и принимаешь фотоотчёт по чек-листу${dept ? ` (отдел «${dept}»)` : ""}.
Зона: «${zoneName}».
${criteria ? `Что должно быть в порядке:\n${criteria}\n` : ""}
${refCount === 1 ? "Первое фото — эталон" : `Первые ${refCount} фото — эталоны`}: так зона должна выглядеть.
Последнее фото — отчёт сотрудника сейчас.

Сравни отчёт с эталоном и ответь:
"verdict":
  "ok" — зона в порядке, как на эталоне (мелкие отличия не в счёт);
  "fix" — есть то, что сотрудник должен доделать: грязь, разводы, крошки, мусор, лишние вещи,
          предмет не на своём месте или отсутствует, не заправлено, не выставлено;
  "retake" — по фото нельзя судить: снята не эта зона, слишком темно, смазано, зона видна не целиком.
"issues" — при "fix" каждое замечание отдельной строкой, коротким поручением сотруднику
  на «ты», с указанием места: «Протри стойку справа от кофемашины», «Убери коробку с пола у мойки».
  При "ok" и "retake" — пустой список.
"comment" — одна короткая фраза для сотрудника: при "ok" — похвала, при "fix" — общий итог,
  при "retake" — как переснять (например «Сними всю стойку целиком, с того же места, что на эталоне»).

Правила:
- Замечай только то, что действительно видно на фото. Не выдумывай.
- Не придирайся к ракурсу, освещению, цвету, отражениям и к предметам, которые на эталоне тоже есть.
- Посуда, бутылки, приборы в работе — это нормально, если стоят аккуратно и на своих местах.
- Пиши по-русски, просто и вежливо.`;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    if (!SB_URL || !SB_KEY) return json({ error: "no service key" }, 500);
    const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
    if (!apiKey) return json({ error: "Не настроен ключ ANTHROPIC_API_KEY", code: "no_key" });

    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!token) return json({ error: "Нет токена" }, 401);
    const meRes = await fetch(`${SB_URL}/auth/v1/user`, { headers: { apikey: SB_KEY, Authorization: `Bearer ${token}` } });
    if (!meRes.ok) return json({ error: "Сессия недействительна" }, 401);
    const me = await meRes.json();

    const body = await req.json().catch(() => ({}));
    const logId = Number(body.logId), zoneId = Number(body.zoneId);
    const photoUrl = String(body.photoUrl || "");
    if (!logId || !zoneId || !photoUrl) return json({ error: "Нужны logId, zoneId, photoUrl" }, 400);
    // Снимок только из нашего хранилища: функция не должна ходить по чужим адресам
    const ourPrefix = `${SB_URL}/storage/v1/object/public/task-reports/`;
    if (!photoUrl.startsWith(ourPrefix)) return json({ error: "Фото не из хранилища приложения" }, 400);

    const [zones, logs, profs] = await Promise.all([
      rest(`checklist_zones?id=eq.${zoneId}&select=id,template_id,filial,name,criteria,ref_media,is_active`),
      rest(`checklist_logs?id=eq.${logId}&select=id,template_id,filial`),
      rest(`profiles?user_id=eq.${me.id}&select=name,role`),
    ]);
    const zone = zones[0], log = logs[0];
    if (!zone || !zone.is_active) return json({ error: "Зона не найдена" }, 404);
    if (!log) return json({ error: "Чек-лист не найден" }, 404);
    if (log.template_id !== zone.template_id || log.filial !== zone.filial) {
      return json({ error: "Зона не от этого чек-листа" }, 400);
    }
    const refs = (Array.isArray(zone.ref_media) ? zone.ref_media : []).map((m: { url: string }) => m?.url).filter(Boolean).slice(0, 3);
    if (!refs.length) return json({ error: "У зоны нет эталонного фото", code: "no_ref" });
    const tpl = (await rest(`checklist_templates?id=eq.${zone.template_id}&select=department`))[0];

    const content = [
      ...refs.map((url: string) => ({ type: "image", source: { type: "url", url } })),
      { type: "image", source: { type: "url", url: photoUrl } },
      { type: "text", text: prompt(zone.name, zone.criteria || "", refs.length, tpl?.department || "") },
    ];

    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01",
        "anthropic-beta": "server-side-fallback-2026-07-01",
      },
      body: JSON.stringify({
        model: "claude-opus-5-5",
        max_tokens: 16000,
        output_config: { effort: "medium", format: { type: "json_schema", schema: VERDICT_SCHEMA } },
        // Если модель откажется, запрос сам повторится на запасной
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
      console.log("check-zone api error", resp.status, errText.slice(0, 500));
      return json({ error: "Ошибка Claude API", code });
    }
    const data = await resp.json();
    console.log("check-zone usage", JSON.stringify({ zone: zoneId, stop: data.stop_reason, ...data.usage }));
    if (data.stop_reason === "refusal") return json({ error: "Запрос отклонён моделью", code: "refusal" });

    const raw = Array.isArray(data.content) ? data.content.filter((b: { type: string }) => b.type === "text").map((b: { text: string }) => b.text).join("") : "";
    let parsed: { verdict: string; issues: string[]; comment: string } | null = null;
    try { parsed = JSON.parse(raw); } catch (_e) { /* ниже */ }
    if (!parsed) return json({ error: "Не удалось разобрать ответ", code: "unparsed", stop_reason: data.stop_reason });

    const report = {
      url: photoUrl,
      verdict: parsed.verdict,
      issues: parsed.verdict === "fix" ? (parsed.issues || []).filter(Boolean).slice(0, 10) : [],
      comment: parsed.comment || "",
      by: profs[0]?.name || me.email || "",
      at: new Date().toISOString(),
    };
    const put = await fetch(`${SB_URL}/rest/v1/rpc/checklist_zone_report_put`, {
      method: "POST", headers: svc,
      body: JSON.stringify({ p_log_id: logId, p_zone_id: zoneId, p_report: report }),
    });
    if (!put.ok) throw new Error(`report_put: ${put.status} ${await put.text()}`);
    return json({ ok: true, report: await put.json() });
  } catch (e) {
    return json({ error: String((e as Error)?.message ?? e) }, 500);
  }
});
