// POST /next-hint — 음성 전용, 재촬영 없음 (Task 3-1)
// 입력: { attempt_id, studentAudioUrl }
//
// 설계 원칙 (Gemini 호출 1회, LLM 책임 최소화):
// hint_level 전환 규칙은 (현재 레벨, l2_retry_count, student_state)만의 순수 함수다.
// 대부분의 턴에서는 student_state가 무엇이든 결과 레벨이 이미 확정돼 있다
// (L1은 항상 L2로, L2는 재시도 3회 미만이면 항상 L2 유지). 이 경우 Gemini에게는
// "지금 써야 할 톤은 L{X}다"라고 단정적으로만 알려주고, 레벨 매핑 테이블은 보여주지 않는다.
// 오직 "L2에서 재시도 3회 이상 채운 턴"에서만 실제로 결과가 갈리므로(포기 선언 시에만 L3),
// 그 경우에만 조건부 지시를 추가한다. 이렇게 하면 Gemini의 역할이 "분류 + 생성"으로만 한정되고,
// 레벨 선택 자체는 서버가 먼저 끝내둔 채로 넘어간다. 응답을 받은 뒤에도 서버는 Gemini가 말한 레벨을
// 절대 신뢰하지 않고 computeNextHintLevel을 다시 돌려 그 결과만 DB에 기록한다 (재현성 보장).
//
// resolved 상태: 학생이 L1이든 L2든 어느 레벨에서든 스스로 오류를 깨달았다고 판단되면,
// 레벨을 억지로 올리지 않고 그 자리에서 세션을 종료한다 (자기보고 기반).
//
// unclear 판정은 confidence 하나만 보지 않는다: (1) 오디오 파일 크기가 너무 작으면(무음/즉시 종료)
// Gemini를 부르기 전에 바로 unclear 처리, (2) Gemini 응답 JSON 파싱 자체가 실패해도 unclear로
// 완만하게 처리, (3) confidence가 낮으면 분류 결과와 무관하게 unclear로 덮어씀. confidence는
// 모델이 스스로 매긴 값이라 calibration이 보장되지 않으므로 디버깅 근거로만 쓰고 단독 신뢰하지 않는다.

import { createClient } from "npm:@supabase/supabase-js@2";
import {
  callGeminiJson,
  inlineDataFromBase64,
  jsonResponse,
  GeminiJsonParseError,
  GEMINI_VOICE_MODEL,
  type GeminiUsage,
} from "../_shared/gemini.ts";
import { computeNextHintLevel, L2_MIN_RETRIES, type HintLevel, type StudentState } from "../_shared/hintLevel.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

const UNCLEAR_MESSAGE = "잘 안 들렸어, 다시 한번 말해줄래?";
const LOW_CONFIDENCE_THRESHOLD = 0.3; // 디버깅 보조 신호일 뿐, 단독으로 신뢰하지 않는다
const MIN_AUDIO_BYTES = 3000; // 대략 0.3~0.5초 미만 분량 — 무음/즉시종료 추정 (실기기 튜닝 필요)
const CONFIRM_CONFIDENCE_THRESHOLD = 0.5; // 확인 턴 판정은 세션 종료를 결정하므로 문턱을 조금 더 둔다

// resolved 확인 턴(구조적 안전장치): student_state가 resolved로 나와도 바로 세션을 끝내지 않고
// 이 질문을 한 번 던진다. 다음 턴 답변이 핵심 개념을 확인해줘야만 진짜로 종료된다.
// (프롬프트 튜닝으로는 오분류 확률을 낮출 뿐 100% 보장이 안 되므로, 구조 자체로 복구 가능하게 만든 장치.)
const CONFIRMATION_QUESTION = "오 잘했어! 그럼 마지막으로, 어떻게 풀었는지 방금 한 것만 한 번 더 말해줄래?";

const LEVEL_STYLE: Record<HintLevel, string> = {
  1: "위치만 알려준다. 개념 설명은 절대 하지 않는다.",
  2: "관련 개념을 언급하되 적용은 학생이 직접 하게 한다. 이전과 다른 각도의 질문으로 유도한다.",
  3: "대입 과정까지만 보여주고, 최종 계산은 학생이 완성하도록 한 칸 남긴다. 완전한 정답은 말하지 않는다.",
};

type MergedResult = {
  student_state: StudentState;
  summary: string;
  transcript: string;
  confidence: number;
  hint_text: string;
};

const RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    student_state: { type: "string", enum: ["repeat", "progress", "give_up", "unclear", "resolved"] },
    summary: { type: "string" },
    // summary는 한 줄 요약, transcript는 발화 원문에 가깝게 받아 적은 것 — 둘을 분리해두면
    // 나중에 오분류 로그 분석·리그레션 테스트셋을 transcript 기준으로 만들 수 있다.
    transcript: { type: "string" },
    confidence: { type: "number" },
    hint_text: { type: "string" },
  },
  required: ["student_state", "summary", "transcript", "confidence", "hint_text"],
};

type ConfirmResult = {
  confirmed: boolean;
  transcript: string;
  confidence: number;
};

const CONFIRM_SCHEMA = {
  type: "object",
  properties: {
    confirmed: { type: "boolean" },
    transcript: { type: "string" },
    confidence: { type: "number" },
  },
  required: ["confirmed", "transcript", "confidence"],
};

// 학생 풀이 컨텍스트 블록: analyze가 저장해둔 구조화 진단(줄별 전사 + 틀린 식 인용 + 검증된 오류 이유)을
// 프롬프트에 주입한다. 예전에는 error_location 한 줄만 넘겨서 힌트가 짐작성 일반 문장이 될 수밖에 없었다.
// 이제 힌트는 "학생이 실제로 쓴 식"에 근거해 구체적으로 작성된다.
type SolutionContext = {
  errorLocation: string | null;
  errorType: string | null;
  studentSteps: string[] | null;
  wrongStepQuote: string | null;
  whyWrong: string | null;
};

function buildSolutionContext(
  ctx: SolutionContext,
  opts: { forHint: boolean; mode?: "hint" | "solution" } = { forHint: true },
): string {
  const mode = opts.mode ?? "hint";
  const lines: string[] = [];
  lines.push(`오류 위치: ${ctx.errorLocation ?? "알 수 없음"} / 오류 유형: ${ctx.errorType ?? "알 수 없음"}.`);
  if (ctx.studentSteps && ctx.studentSteps.length > 0) {
    lines.push(`\n학생이 손풀이에 실제로 쓴 풀이 (줄별 전사):`);
    ctx.studentSteps.forEach((step, i) => lines.push(`${i + 1}. ${step}`));
  }
  if (ctx.wrongStepQuote) {
    lines.push(`\n틀린 식 (학생 풀이 원문 인용): ${ctx.wrongStepQuote}`);
  }
  if (ctx.whyWrong) {
    lines.push(`이 식이 틀린 이유 (재계산으로 검증됨): ${ctx.whyWrong}`);
  }
  if (opts.forHint) {
    lines.push(
      mode === "solution"
        ? `\n힌트는 반드시 위의 "학생이 실제로 쓴 풀이"에 근거해서 구체적으로 작성한다.` +
            ` 학생 풀이에 없는 내용을 짐작해서 말하지 않는다. 이 학생은 솔루션 모드라 필요하면 틀린 이유와` +
            ` 올바른 값/풀이 과정을 직접 말해줘도 된다 — 다만 결과만 던지지 말고 왜 그런지 이해할 수 있게 설명한다.`
        : `\n힌트는 반드시 위의 "학생이 실제로 쓴 풀이"에 근거해서 구체적으로 작성한다.` +
            ` 학생 풀이에 없는 내용을 짐작해서 말하지 않는다. 단, 틀린 이유나 올바른 값 자체를 직접 말하지는 않는다` +
            ` — 학생이 쓴 그 식/그 단계를 스스로 다시 들여다보게 유도하는 데에만 사용한다.`,
    );
  }
  return lines.join("\n");
}

function buildConfirmationPrompt(params: SolutionContext): string {
  return `너는 중학교 3학년 수학 학습 보조 AI "비바"다.
직전 턴에서 학생이 "이제 알겠어요/풀었어요"처럼 스스로 해결했다고 말해서, 다음과 같은 검증 질문을 던졌다:
"${CONFIRMATION_QUESTION}"

지금 들려주는 오디오는 그 질문에 대한 학생의 답변이다. 이 답변이 아래 오류 지점에 맞는 핵심 개념/계산 과정을
정확히 언급하는지 판단해 confirmed에 담는다.

${buildSolutionContext(params, { forHint: false })}

판단 기준:
- confirmed = true: 학생이 오류 위치와 관련된 핵심 개념이나 올바른 계산 단계를 구체적으로 말한 경우.
  (정확한 수치까지 말할 필요는 없지만, "그냥 맞다니까요", "아까 말했잖아요"처럼 근거 없이 우기기만
  하는 경우는 confirmed = false로 처리한다.)
- confirmed = false: 대답이 모호하거나, 핵심 개념을 언급하지 못하거나, 다시 막히는 모습을 보이는 경우.
  이 경우 학생을 탓하지 않고 자연스럽게 원래 학습 흐름으로 돌아간다는 전제로 판단만 한다.

반드시 다음 JSON 스키마로만 응답한다:
{
  "confirmed": true | false,
  "transcript": "학생 발화를 받아 적은 원문",
  "confidence": 0.0~1.0 사이 숫자
}`;
}

function buildMergedPrompt(params: {
  currentLevel: HintLevel;
  l2RetryCount: number;
  solutionContext: SolutionContext;
  isEscalationEligible: boolean; // L2에서 재시도 3회 이상 — 이 턴에서만 give_up이 실제로 레벨을 바꾼다
  escalatedLevel: HintLevel;
  previousHints: string[]; // 이 attempt에서 이미 준 힌트들 (최신순) — 반복 방지의 핵심 재료
  mode: "hint" | "solution"; // MVP 개선안 2번 — solution이면 hint_text에서 정답 공개를 허용한다
}): string {
  const { currentLevel, solutionContext, isEscalationEligible, escalatedLevel, previousHints, mode } = params;

  // 근본 원인 수정: 예전에는 매 턴마다 (레벨, 재시도횟수, 오류위치)만 프롬프트에 넣었는데, 이건
  // 학생이 몇 번을 다시 물어도 항상 똑같다 — Gemini 입장에서는 "새로운 턴"이 아니라 "같은 질문을
  // 또 받은 것"과 다를 게 없어서 거의 같은 문장을 재생성한다. 학생이 "모르겠어"를 반복할 때 실제로
  // 필요한 건 카운트를 쌓는 게 아니라 다른 각도의 설명이므로, 이미 준 힌트 목록을 프롬프트에 넣고
  // "완전히 다른 접근으로 설명하라"고 명시적으로 지시한다.
  const previousHintsClause =
    previousHints.length > 0
      ? `\n\n이미 이 학생에게 아래 설명들을 시도했지만 아직 이해하지 못했다 (최신순):\n${previousHints
          .map((h, i) => `${i + 1}. "${h}"`)
          .join("\n")}\n이번에는 절대 위 설명들과 같은 방식으로 다시 말하지 않는다. 완전히 다른 각도로 접근한다 —\n` +
        `예를 들어 이전에 개념을 정의로 설명했다면 이번엔 구체적인 숫자 예시로 바꿔보거나, 이전에 질문으로 유도했다면\n` +
        `이번엔 비유나 그림으로 설명하는 식으로 방법 자체를 바꾼다. 같은 문장을 표현만 바꿔 반복하는 것은 금지한다.`
      : "";

  const baseInstruction = `학생의 음성 발화를 듣고, 다음 다섯 가지 중 하나로 분류해 student_state에 담는다.
반드시 학생이 "실제로 한 말"만 근거로 판단하고, 짐작으로 더 나쁜(포기) 쪽으로 분류하지 않는다.
summary에 학생이 명확한 문장을 말했다고 적었다면, 그 문장 내용에 맞는 상태를 골라야 한다
(예: summary가 "문제를 풀었다고 말함"인데 student_state를 unclear로 두는 것은 모순이며 금지된다).

- resolved: 학생이 스스로 오류를 깨닫고 올바른 풀이 방향/방법을 정확히 말하거나, "풀었어요", "이해했어요",
  "이제 알겠어요"처럼 스스로 해결했다고 말하는 경우. 정답 수치까지 말할 필요는 없다.
  예시: "아 절댓값 씌우는 거였네요, 이제 알겠어요" / "다시 풀어보니까 맞는 것 같아요"
- repeat: 이전과 같은 오류를 반복하거나, 다시 시도했지만 진전이 없는 경우.
  예시: "음... 다시 해봐도 모르겠어요" (이전과 같은 지점에서 막힘)
- progress: 이전보다 나은 방향으로 시도 중이거나, 관련 개념/정의를 스스로 떠올리려고 질문·설명하는 경우
  (아직 완전히 이해했다고 확신할 수 없어도, 포기가 아니라 계속 시도하고 있다면 progress다).
  예시: "절댓값이 뭐였죠?" / "이 공식을 쓰면 되나요?" 처럼 개념을 묻거나 짚어보는 것은 give_up이 아니라 progress다.
- give_up: "모르겠어요", "답 알려주세요", "포기할래요"처럼 더 이상 스스로 시도하지 않겠다는 의사를
  명시적으로 밝힌 경우만 해당한다. 단순히 질문을 하거나 개념을 되짚는 것은 give_up이 아니다.
- unclear: 발화 내용 자체를 알아들을 수 없는 경우만 해당한다 (웅얼거림, 침묵, 잡음, 의미 없는 소리).
  summary에 학생이 무슨 말을 했는지 명확히 적을 수 있었다면 unclear가 아니다 — 그 내용에 맞는
  다른 상태(resolved/repeat/progress/give_up) 중 하나를 골라야 한다.

resolved로 분류되어도 아직 세션을 끝내는 게 아니라 확인 질문을 한 번 더 하는 단계이므로,
hint_text에는 정답을 말해주지 말고 짧은 격려만 담는다 (예: "오 맞았어! 그렇게 하면 되는 거야.").`;

  const escalationClause = isEscalationEligible
    ? `\n\n이번이 특별한 턴이다: 학생은 이 개념 힌트(L${currentLevel})를 이미 여러 번 받았다.
- student_state가 give_up이면: 힌트 톤을 L${escalatedLevel}로 바꿔 작성한다 (${LEVEL_STYLE[escalatedLevel]})
- resolved나 그 외 상태면: 그대로 L${currentLevel} 톤을 유지한다 (${LEVEL_STYLE[currentLevel]})`
    : `\n\n지금 작성해야 할 힌트 톤은 L${currentLevel}로 확정돼 있다 (${LEVEL_STYLE[currentLevel]}). student_state가 resolved가 아닌 이상 이 톤을 유지한다 (unclear는 예외 — 아래 참고).`;

  // MVP 개선안 2번: 힌트모드는 기존 그대로 "정답을 절대 알려주지 않는다"를 유지하고,
  // 솔루션모드는 학생이 원하면(특히 give_up 상태) 정답과 풀이 과정을 직접 알려줄 수 있게 한다.
  const modeClause =
    mode === "solution"
      ? `이 학생은 "솔루션 모드"를 선택했다 — 힌트만 주는 게 아니라, 필요하면 정답과 전체 풀이 과정을` +
        ` 명확히 설명해줘도 된다. 특히 student_state가 give_up이면 더 이상 유도만 하지 말고 정답과 이유를 알려준다.` +
        ` 다만 결과만 던지지 말고 이해할 수 있도록 차근차근 설명한다.`
      : `학생에게 절대 정답을 알려주지 않는다.`;

  return `너는 중학교 3학년 수학 학습 보조 AI "비바"다. ${modeClause}
${baseInstruction}${escalationClause}${previousHintsClause}

unclear로 분류되면 hint_text는 빈 문자열("")로 둔다.

${buildSolutionContext(solutionContext, { forHint: true, mode })}

힌트 문장은 3~4문장 이내, 실제 중학생에게 말하듯 친근한 반말 톤으로 작성한다. 레벨 번호(L1, L2 등)를 문장에 직접 언급하지 않는다.

hint_text는 화면에 그대로 표시되고 음성(TTS)으로도 그대로 읽힌다. 따라서 LaTeX나 수식 기호
($, \\sqrt{}, \\frac{}, ^ 등)를 절대 쓰지 말고, 학생에게 실제로 말하듯 순수 한글 문장으로만 표현한다.
예: "$\\sqrt{1.068}$" (금지) → "1.068의 제곱근" (허용), "\\frac{1}{2}" (금지) → "2분의 1" (허용).

반드시 다음 JSON 스키마로만 응답한다:
{
  "student_state": "resolved" | "repeat" | "progress" | "give_up" | "unclear",
  "summary": "학생 발화를 한 줄로 요약",
  "transcript": "학생 발화를 받아 적은 원문 (요약이 아니라 실제 말한 내용에 가깝게)",
  "confidence": 0.0~1.0 사이 숫자,
  "hint_text": "위 지침에 따른 힌트 문장 (unclear면 빈 문자열)"
}`;
}

async function respondUnclear(params: {
  attempt_id: string;
  currentLevel: HintLevel;
  studentAudioUrl: string;
  summary: string;
  transcript?: string | null;
  confidence: number | null;
}) {
  const { attempt_id, currentLevel, studentAudioUrl, summary, transcript, confidence } = params;
  await supabaseAdmin.from("hint_logs").insert({
    attempt_id,
    hint_level: currentLevel,
    hint_text: UNCLEAR_MESSAGE,
    student_audio_url: studentAudioUrl,
    student_state: "unclear",
    student_utterance_summary: summary,
    student_transcript: transcript ?? null,
    confidence,
  });
  return jsonResponse({
    hint_level: currentLevel,
    hint_text: UNCLEAR_MESSAGE,
    student_state: "unclear",
    level_changed: false,
    resolved: false,
    student_transcript: transcript ?? null, // 채팅 UI에 학생 발화 말풍선을 그리기 위한 원문 (없으면 null)
  });
}

Deno.serve(async (req) => {
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method Not Allowed" }, 405);
  }

  try {
    // studentAudioUrl은 이제 Gemini 입력용이 아니라 hint_logs 기록용 링크일 뿐이다 (클라이언트가
    // Storage 업로드를 백그라운드로 병행하면서 결정론적으로 미리 계산해 보낸 Public URL).
    // 실제 판단에 쓰는 오디오 데이터는 studentAudioBase64로 직접 받는다 — Storage 재다운로드 제거.
    const { attempt_id, studentAudioUrl, studentAudioBase64, studentAudioMimeType } = await req.json();
    if (!attempt_id || !studentAudioBase64) {
      return jsonResponse({ error: "attempt_id, studentAudioBase64가 필요합니다." }, 400);
    }

    const { data: attempt, error: fetchError } = await supabaseAdmin
      .from("attempts")
      .select(
        "hint_level, l2_retry_count, error_location, error_type, student_steps, wrong_step_quote, why_wrong, pending_resolution, mode",
      )
      .eq("id", attempt_id)
      .single();

    if (fetchError || !attempt) {
      return jsonResponse({ error: `attempt 조회 실패: ${fetchError?.message ?? "not found"}` }, 404);
    }

    const solutionContext: SolutionContext = {
      errorLocation: attempt.error_location,
      errorType: attempt.error_type,
      studentSteps: attempt.student_steps ?? null,
      wrongStepQuote: attempt.wrong_step_quote || null,
      whyWrong: attempt.why_wrong || null,
    };

    const currentLevel = attempt.hint_level as HintLevel;
    const l2RetryCount = attempt.l2_retry_count as number;
    const pendingResolution = attempt.pending_resolution as boolean;
    // 구버전 row(모드 토글 이전에 생성된 attempt)는 mode 컬럼이 없을 수 있으니 hint로 안전하게 처리한다.
    const mode: "hint" | "solution" = attempt.mode === "solution" ? "solution" : "hint";

    const audioData = inlineDataFromBase64(studentAudioBase64, studentAudioMimeType ?? "audio/mp4");

    // 신호 1: 오디오 파일 자체가 너무 작으면(무음·즉시 종료) Gemini를 부르지 않고 바로 unclear 처리
    if (audioData.byteLength < MIN_AUDIO_BYTES) {
      return await respondUnclear({
        attempt_id,
        currentLevel,
        studentAudioUrl,
        summary: `오디오 크기가 너무 작음 (${audioData.byteLength} bytes)`,
        confidence: null,
      });
    }

    // resolved 확인 턴(구조적 안전장치): 직전 턴에서 resolved로 판정돼 검증 질문을 던져둔 상태라면,
    // 이번 오디오는 그 질문에 대한 답변이다. 여기서 확정되지 않으면 원래 학습 흐름(일반 분류)으로
    // 자연스럽게 넘어간다 — 오분류가 나와도 세션이 잘못 끝나지 않고 한 턴 안에 복구된다.
    if (pendingResolution) {
      let confirmResult: ConfirmResult;
      let confirmUsage: GeminiUsage | null = null;
      try {
        const confirmResponse = await callGeminiJson<ConfirmResult>({
          model: GEMINI_VOICE_MODEL,
          systemInstruction: buildConfirmationPrompt(solutionContext),
          parts: [{ inline_data: { mime_type: audioData.mimeType, data: audioData.base64 } }],
          responseSchema: CONFIRM_SCHEMA,
        });
        confirmResult = confirmResponse.data;
        confirmUsage = confirmResponse.usage;
      } catch (e) {
        if (e instanceof GeminiJsonParseError) {
          console.warn("확인 턴 파싱 실패 → unclear 처리:", e.message);
          return await respondUnclear({
            attempt_id,
            currentLevel,
            studentAudioUrl,
            summary: "확인 턴 응답 파싱 실패",
            confidence: null,
          });
        }
        console.error("확인 턴 Gemini 처리 실패:", e);
        return jsonResponse({ error: "음성을 이해하지 못했습니다. 다시 시도해주세요." }, 502);
      }

      const isConfirmed =
        confirmResult.confirmed && confirmResult.confidence >= CONFIRM_CONFIDENCE_THRESHOLD;

      if (isConfirmed) {
        // 진짜로 확정 종료 — pending 해제, 레벨은 그대로(이미 이 레벨에서 해결했으므로 올리지 않음)
        await supabaseAdmin
          .from("attempts")
          .update({ pending_resolution: false })
          .eq("id", attempt_id);

        await supabaseAdmin.from("hint_logs").insert({
          attempt_id,
          hint_level: currentLevel,
          hint_text: "정말 잘했어! 이번 문제는 여기서 끝!",
          student_audio_url: studentAudioUrl,
          student_state: "resolved",
          student_utterance_summary: "확인 질문에 핵심 개념을 정확히 답함",
          student_transcript: confirmResult.transcript,
          confidence: confirmResult.confidence,
          gemini_model: GEMINI_VOICE_MODEL,
          prompt_tokens: confirmUsage?.promptTokens ?? null,
          candidates_tokens: confirmUsage?.candidatesTokens ?? null,
          thoughts_tokens: confirmUsage?.thoughtsTokens ?? null,
          total_tokens: confirmUsage?.totalTokens ?? null,
        });

        return jsonResponse({
          hint_level: currentLevel,
          hint_text: "정말 잘했어! 이번 문제는 여기서 끝!",
          student_state: "resolved",
          level_changed: false,
          resolved: true,
          student_transcript: confirmResult.transcript,
        });
      }

      // 확인되지 않음 — pending 해제하고, 이번 발화를 그냥 버리지 않고 일반 분류 흐름으로 넘긴다.
      // (학생 입장에서는 자연스럽게 다음 힌트를 이어서 받는 것처럼 보인다.)
      await supabaseAdmin
        .from("attempts")
        .update({ pending_resolution: false })
        .eq("id", attempt_id);
      console.warn("resolved 확인 실패 → 일반 분류로 폴백:", confirmResult);
    }

    // give_up 여부가 실제로 레벨을 바꾸는 유일한 턴인지 미리 판별 (L2 + 재시도 3회 이상)
    const isEscalationEligible = currentLevel === 2 && l2RetryCount >= L2_MIN_RETRIES;
    const escalatedOutcome = computeNextHintLevel({ currentLevel, l2RetryCount, studentState: "give_up" });

    // 이 attempt에서 지금까지 준 힌트들을 최신순으로 가져온다 (반복 방지 프롬프트에 주입).
    // 인덱스가 걸린 attempt_id 조회라 지연시간에 미치는 영향은 무시할 만한 수준이다.
    const { data: priorHintRows } = await supabaseAdmin
      .from("hint_logs")
      .select("hint_text")
      .eq("attempt_id", attempt_id)
      .order("created_at", { ascending: false })
      .limit(5);
    const previousHints = (priorHintRows ?? [])
      .map((row) => row.hint_text)
      .filter((text): text is string => !!text && text !== UNCLEAR_MESSAGE && text !== CONFIRMATION_QUESTION);

    let result: MergedResult;
    let mainUsage: GeminiUsage | null = null;
    try {
      const response = await callGeminiJson<MergedResult>({
        model: GEMINI_VOICE_MODEL,
        systemInstruction: buildMergedPrompt({
          currentLevel,
          l2RetryCount,
          solutionContext,
          isEscalationEligible,
          escalatedLevel: escalatedOutcome.nextLevel,
          previousHints,
          mode,
        }),
        parts: [{ inline_data: { mime_type: audioData.mimeType, data: audioData.base64 } }],
        responseSchema: RESPONSE_SCHEMA,
      });
      result = response.data;
      mainUsage = response.usage;
    } catch (e) {
      // 신호 2: JSON 파싱 실패는 "이해 못함"으로 보고 완만하게 unclear 처리 (하드 에러로 학생을 막지 않음)
      if (e instanceof GeminiJsonParseError) {
        console.warn("Gemini 응답 파싱 실패 → unclear 처리:", e.message);
        return await respondUnclear({
          attempt_id,
          currentLevel,
          studentAudioUrl,
          summary: "Gemini 응답 파싱 실패",
          confidence: null,
        });
      }
      // 네트워크/인증 등 진짜 오류는 그대로 실패 응답
      console.error("Gemini 처리 실패:", e);
      return jsonResponse({ error: "음성을 이해하지 못했습니다. 다시 시도해주세요." }, 502);
    }

    // 신호 3: confidence는 디버깅 보조 신호. 낮으면 분류 결과와 무관하게 unclear로 덮어쓴다
    // (confidence는 모델이 스스로 매긴 값이라 calibration이 보장되지 않으므로 단독으로는 신뢰하지 않는다).
    const effectiveState: StudentState =
      result.confidence < LOW_CONFIDENCE_THRESHOLD ? "unclear" : result.student_state;

    if (effectiveState === "unclear") {
      return await respondUnclear({
        attempt_id,
        currentLevel,
        studentAudioUrl,
        summary: result.summary,
        transcript: result.transcript,
        confidence: result.confidence,
      });
    }

    // resolved 확인 턴(구조적 안전장치): 여기서 바로 세션을 끝내지 않고 검증 질문을 하나 더 던진다.
    // computeNextHintLevel도 호출하지 않는다 — 아직 진짜로 상태를 바꿀 시점이 아니기 때문이다.
    if (effectiveState === "resolved") {
      const { error: pendingError } = await supabaseAdmin
        .from("attempts")
        .update({ pending_resolution: true })
        .eq("id", attempt_id);

      if (pendingError) {
        return jsonResponse({ error: `attempts 업데이트 실패: ${pendingError.message}` }, 500);
      }

      const { error: logError } = await supabaseAdmin.from("hint_logs").insert({
        attempt_id,
        hint_level: currentLevel,
        hint_text: CONFIRMATION_QUESTION,
        student_audio_url: studentAudioUrl,
        student_state: "resolved",
        student_utterance_summary: result.summary,
        student_transcript: result.transcript,
        confidence: result.confidence,
        gemini_model: GEMINI_VOICE_MODEL,
        prompt_tokens: mainUsage?.promptTokens ?? null,
        candidates_tokens: mainUsage?.candidatesTokens ?? null,
        thoughts_tokens: mainUsage?.thoughtsTokens ?? null,
        total_tokens: mainUsage?.totalTokens ?? null,
      });

      if (logError) {
        return jsonResponse({ error: `hint_logs 기록 실패: ${logError.message}` }, 500);
      }

      return jsonResponse({
        hint_level: currentLevel,
        hint_text: CONFIRMATION_QUESTION,
        student_state: "resolved",
        level_changed: false,
        resolved: false, // 아직 확정 아님 — 다음 턴에서 확인돼야 true가 된다
        student_transcript: result.transcript,
      });
    }

    // 서버가 다시 한번 결정론적으로 계산 — Gemini가 말한 레벨(또는 톤)은 절대 신뢰하지 않는다.
    const { nextLevel, nextRetryCount, gaveUpSignal, changed, resolved } = computeNextHintLevel({
      currentLevel,
      l2RetryCount,
      studentState: effectiveState,
    });

    const { error: updateError } = await supabaseAdmin
      .from("attempts")
      .update({
        hint_level: nextLevel,
        l2_retry_count: nextRetryCount,
        gave_up_signal: gaveUpSignal,
      })
      .eq("id", attempt_id);

    if (updateError) {
      return jsonResponse({ error: `attempts 업데이트 실패: ${updateError.message}` }, 500);
    }

    const { error: logError } = await supabaseAdmin.from("hint_logs").insert({
      attempt_id,
      hint_level: nextLevel,
      hint_text: result.hint_text,
      student_audio_url: studentAudioUrl,
      student_state: effectiveState,
      student_utterance_summary: result.summary,
      student_transcript: result.transcript,
      confidence: result.confidence,
      gemini_model: GEMINI_VOICE_MODEL,
      prompt_tokens: mainUsage?.promptTokens ?? null,
      candidates_tokens: mainUsage?.candidatesTokens ?? null,
      thoughts_tokens: mainUsage?.thoughtsTokens ?? null,
      total_tokens: mainUsage?.totalTokens ?? null,
    });

    if (logError) {
      return jsonResponse({ error: `hint_logs 기록 실패: ${logError.message}` }, 500);
    }

    return jsonResponse({
      hint_level: nextLevel,
      hint_text: result.hint_text,
      student_state: effectiveState,
      level_changed: changed,
      resolved,
      student_transcript: result.transcript,
    });
  } catch (e) {
    console.error("next-hint 처리 중 오류:", e);
    return jsonResponse({ error: String(e) }, 500);
  }
});
