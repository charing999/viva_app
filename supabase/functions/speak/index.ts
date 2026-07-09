// POST /speak — 힌트 텍스트를 음성으로 변환 (Task 4-1)
// 입력: { hint_text }
// 출력: { audio_base64, mime_type }
//
// Google Cloud Text-to-Speech REST API 사용 (TRD 기준 안정적인 fallback 경로).
// Gemini 자체 TTS로 교체할 수도 있으나, 이 API는 사양이 안정적으로 문서화되어 있어 MVP에서 먼저 채택한다.
// GOOGLE_TTS_API_KEY가 없으면 GEMINI_API_KEY를 재사용한다 (같은 Google Cloud 프로젝트에서
// Text-to-Speech API가 활성화돼 있어야 동작한다 — 콘솔에서 별도로 켜야 할 수 있음).

import { jsonResponse } from "../_shared/gemini.ts";

const TTS_API_KEY = Deno.env.get("GOOGLE_TTS_API_KEY") ?? Deno.env.get("GEMINI_API_KEY");

Deno.serve(async (req) => {
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method Not Allowed" }, 405);
  }
  if (!TTS_API_KEY) {
    return jsonResponse({ error: "GOOGLE_TTS_API_KEY(또는 GEMINI_API_KEY) 설정이 필요합니다." }, 500);
  }

  try {
    const { hint_text } = await req.json();
    if (!hint_text || typeof hint_text !== "string") {
      return jsonResponse({ error: "hint_text가 필요합니다." }, 400);
    }

    const res = await fetch(
      `https://texttospeech.googleapis.com/v1/text:synthesize?key=${TTS_API_KEY}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          input: { text: hint_text },
          voice: { languageCode: "ko-KR", name: "ko-KR-Neural2-A" },
          audioConfig: { audioEncoding: "MP3", speakingRate: 1.0 },
        }),
      },
    );

    if (!res.ok) {
      const errText = await res.text();
      console.error("TTS 호출 실패:", errText);
      return jsonResponse({ error: `TTS API 오류 (${res.status})` }, 502);
    }

    const json = await res.json();
    const audioContent: string | undefined = json.audioContent;
    if (!audioContent) {
      return jsonResponse({ error: "TTS 응답에 오디오 데이터가 없습니다." }, 502);
    }

    return jsonResponse({ audio_base64: audioContent, mime_type: "audio/mp3" });
  } catch (e) {
    console.error("speak 처리 중 오류:", e);
    return jsonResponse({ error: String(e) }, 500);
  }
});
