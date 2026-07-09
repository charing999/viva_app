// Gemini API 호출 공통 헬퍼. 모델 이름은 환경변수로 주입해 나중에 교체하기 쉽게 한다.
// (TRD 미해결 사항: Flash-Lite vs Flash A/B 검증 예정 — 모델명을 하드코딩하지 않는다)

const GEMINI_API_KEY = Deno.env.get("GEMINI_API_KEY");
// 주의: analyze는 "모델이 문제를 직접 풀어 정답을 구하는" 단계라 수학 능력이 판정 정확도의 상한이다.
// flash-lite는 도형/다단계 계산 문제에서 자기도 틀린 답을 내서(학생 오답과 우연히 일치하면 오답을
// 정답으로 판정) 검증 로직 자체를 무력화시킨 사례가 있었다 — 기본값을 3.5 flash로 올리고 thinking을 켠다.
// (supabase secrets에 GEMINI_ANALYZE_MODEL이 구버전으로 박혀 있으면 그 값이 우선하니 확인할 것.)
export const GEMINI_ANALYZE_MODEL = Deno.env.get("GEMINI_ANALYZE_MODEL") ?? "gemini-3.5-flash";
export const GEMINI_VOICE_MODEL = Deno.env.get("GEMINI_VOICE_MODEL") ?? "gemini-3.5-flash";

export type GeminiPart =
  | { text: string }
  | { inline_data: { mime_type: string; data: string } };

export type GeminiCallOptions = {
  model?: string;
  systemInstruction?: string;
  parts: GeminiPart[];
  responseSchema?: Record<string, unknown>;
  temperature?: number;
  // Gemini 2.5 thinking 토큰 예산. -1이면 dynamic(모델이 필요한 만큼 사고), 0이면 비활성.
  // analyze처럼 모델이 실제로 수학 문제를 풀어야 하는 호출에서만 켠다 (음성 분류에는 불필요한 지연).
  thinkingBudget?: number;
};

export class GeminiJsonParseError extends Error {}

// 1번 개선안(API 비용 확인): Gemini 응답의 usageMetadata를 그대로 노출해서 호출부가 hint_logs 등에
// 남길 수 있게 한다. thoughtsTokens는 thinkingBudget:-1(dynamic thinking)을 켠 analyze 호출에서
// 특히 커질 수 있어 별도로 분리해 기록한다 (일반 candidates 토큰과 과금 단가가 다를 수 있음).
export type GeminiUsage = {
  promptTokens: number | null;
  candidatesTokens: number | null;
  thoughtsTokens: number | null;
  totalTokens: number | null;
};

export type GeminiJsonResult<T> = { data: T; usage: GeminiUsage; model: string };

// PRD 5번(Errors) 기준: Gemini API 타임아웃/네트워크 실패 시 동일 모델로 최대 7회 지수 백오프 재시도.
// 재시도 대상은 "타임아웃/네트워크 실패/429/5xx"뿐이다. 4xx(요청 자체 오류)나 JSON 파싱 실패는
// 재시도하지 않는다 — 재요청해도 같은 결과가 나올 가능성이 높고, 파싱 실패는 next-hint에서
// unclear로 완만히 처리하는 쪽이 낫다.
const MAX_RETRIES = 7;
const BASE_DELAY_MS = 500;
const MAX_DELAY_MS = 8000;
// gemini-3.5-flash + thinkingBudget:-1(dynamic thinking) 조합은 도형/수식 이미지 문제를 풀 때
// 20초를 넘기는 경우가 흔해서(로그에서 확인: 매 시도가 정확히 20초에서 abort) 20000ms는 너무 짧다.
// analyze는 thinking이 켜져 있어 특히 오래 걸릴 수 있으므로 여유 있게 늘린다.
const REQUEST_TIMEOUT_MS = 45000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status: number): boolean {
  // 429(rate limit), 5xx(서버 오류)만 재시도. 400/401/403 등은 재시도하지 않는다.
  return status === 429 || status >= 500;
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function callGeminiJson<T>(opts: GeminiCallOptions): Promise<GeminiJsonResult<T>> {
  if (!GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY 환경변수가 없습니다 (supabase secrets set 확인).");
  }
  const model = opts.model ?? GEMINI_ANALYZE_MODEL;
  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_API_KEY}`;

  const body: Record<string, unknown> = {
    contents: [{ role: "user", parts: opts.parts }],
    generationConfig: {
      temperature: opts.temperature ?? 0.4,
      responseMimeType: "application/json",
      ...(opts.responseSchema ? { responseSchema: opts.responseSchema } : {}),
      ...(opts.thinkingBudget !== undefined ? { thinkingConfig: { thinkingBudget: opts.thinkingBudget } } : {}),
    },
  };
  if (opts.systemInstruction) {
    body.systemInstruction = { role: "system", parts: [{ text: opts.systemInstruction }] };
  }

  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    let res: Response;
    try {
      res = await fetchWithTimeout(
        url,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
        REQUEST_TIMEOUT_MS,
      );
    } catch (e) {
      // 네트워크 실패 또는 타임아웃(AbortError) — 재시도 대상
      lastError = e instanceof Error ? e : new Error(String(e));
      if (attempt < MAX_RETRIES) {
        const delay = Math.min(BASE_DELAY_MS * 2 ** attempt, MAX_DELAY_MS);
        console.warn(
          `Gemini 호출 실패 (${attempt + 1}/${MAX_RETRIES + 1}회): ${lastError.message} — ${delay}ms 후 재시도`,
        );
        await sleep(delay);
        continue;
      }
      break;
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      lastError = new Error(`Gemini API 오류 ${res.status}: ${errText.slice(0, 500)}`);
      if (isRetryableStatus(res.status) && attempt < MAX_RETRIES) {
        const delay = Math.min(BASE_DELAY_MS * 2 ** attempt, MAX_DELAY_MS);
        console.warn(
          `Gemini API ${res.status} (${attempt + 1}/${MAX_RETRIES + 1}회) — ${delay}ms 후 재시도`,
        );
        await sleep(delay);
        continue;
      }
      // 4xx(요청 자체 오류) 또는 재시도 소진 — 즉시 실패
      throw lastError;
    }

    const json = await res.json();

    // 토큰 사용량은 파싱 성공 여부와 무관하게 이미 과금 대상이므로, 실패 분기 이전에 먼저 뽑아 로그로 남긴다.
    const usageMetadata = json?.usageMetadata ?? {};
    const usage: GeminiUsage = {
      promptTokens: usageMetadata.promptTokenCount ?? null,
      candidatesTokens: usageMetadata.candidatesTokenCount ?? null,
      thoughtsTokens: usageMetadata.thoughtsTokenCount ?? null,
      totalTokens: usageMetadata.totalTokenCount ?? null,
    };
    console.log("[gemini] 토큰 사용량", { model, ...usage });

    // thinking이 켜진 경우 thought 파트가 섞여 올 수 있으므로, thought가 아닌 텍스트 파트를 찾는다.
    const candidateParts: Array<{ text?: string; thought?: boolean }> =
      json?.candidates?.[0]?.content?.parts ?? [];
    const text: string | undefined = candidateParts.find(
      (p) => typeof p.text === "string" && p.text.length > 0 && !p.thought,
    )?.text;
    if (typeof text !== "string" || text.length === 0) {
      // 응답 구조 자체가 예상과 다름 (safety block 등) — 파싱 실패로 분류, 재시도하지 않음
      throw new GeminiJsonParseError(
        `Gemini 응답에 텍스트가 없습니다: ${JSON.stringify(json).slice(0, 500)}`,
      );
    }

    try {
      return { data: JSON.parse(text) as T, usage, model };
    } catch {
      throw new GeminiJsonParseError(`Gemini 응답 JSON 파싱 실패: ${text.slice(0, 500)}`);
    }
  }

  throw lastError ?? new Error("Gemini 호출 실패 (원인 불명)");
}

// Storage 등 URL에서 파일을 받아 Gemini inline_data용 base64로 변환한다.
// byteLength는 next-hint의 "무음/짧은 오디오" 판정(신호 1)에 사용된다.
export async function fetchAsInlineData(
  url: string,
  fallbackMimeType: string,
): Promise<{ base64: string; mimeType: string; byteLength: number }> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`파일 다운로드 실패 (${res.status}): ${url}`);
  }
  const contentType = res.headers.get("content-type");
  const mimeType =
    contentType && contentType !== "application/octet-stream" ? contentType.split(";")[0] : fallbackMimeType;

  const buffer = await res.arrayBuffer();
  const bytes = new Uint8Array(buffer);

  // 큰 파일에서 String.fromCharCode(...bytes) 스프레드는 스택 오버플로가 나므로 청크로 처리한다.
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }

  return { base64: btoa(binary), mimeType, byteLength: bytes.length };
}

// 클라이언트가 이미 base64로 실어 보낸 데이터를 그대로 감싼다 (네트워크 fetch 없음).
// analyze/next-hint 모두 이전에는 Storage URL을 다시 다운로드해 base64로 인코딩했는데,
// 그 왕복 전체가 응답 지연의 큰 부분을 차지했다 — 클라이언트가 로컬 파일을 base64로 직접 실어
// 보내면 Edge Function은 이 함수로 감싸기만 하면 되고, Storage 업로드는 기록용으로 별도 병행한다.
export function inlineDataFromBase64(
  base64: string,
  mimeType: string,
): { base64: string; mimeType: string; byteLength: number } {
  return { base64, mimeType, byteLength: atob(base64).length };
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
