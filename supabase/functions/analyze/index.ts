// POST /analyze — 세션당 1회, 촬영 직후 호출 (Task 2-2)
// 입력: { attempt_id, problemImages: {base64, mimeType}[], solutionImage: {base64, mimeType} }
// 문제지 여러 장 + 손풀이 1장을 problem_1, problem_2, ..., solution 순서 라벨과 함께 Gemini에 전달한다.
// hint_level은 여기서 Gemini가 정하지 않는다 — 첫 진단은 항상 서버가 1로 고정한다.
//
// 응답 속도 개선(1순위): 예전에는 클라이언트가 Storage에 이미지를 업로드한 뒤 여기서 그 URL을
// 다시 다운로드했다 — 업로드 왕복 + 다운로드 왕복, 총 두 번의 네트워크 구간이 있었다.
// 지금은 클라이언트가 로컬 이미지를 base64로 직접 실어 보내므로 이 함수는 fetch를 전혀 하지 않는다.
// Storage 업로드는 attempts 테이블 기록(히스토리)용으로 클라이언트가 백그라운드에서 병행한다.

import { createClient } from "npm:@supabase/supabase-js@2";
import {
  callGeminiJson,
  inlineDataFromBase64,
  jsonResponse,
  GEMINI_ANALYZE_MODEL,
  type GeminiUsage,
} from "../_shared/gemini.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

// 중요한 설계 변경: "정답인지 아닌지"를 Gemini의 한마디 판단(error_type: None)에 맡기지 않는다.
// 실측 결과 Gemini가 도형 문제처럼 계산이 복잡한 문제에서 "그럴듯해 보인다"는 인상만으로
// 틀린 풀이를 정답으로 잘못 판정하는 사례가 발견됐다(hint_logs로 확인, None 오판 확정).
// 이제는 Gemini에게 "네가 직접 계산한 정답"과 "학생이 실제로 쓴/표시한 답"을 각각 별도 필드로
// 추출하게 하고, 이 함수의 코드가 그 두 값을 직접 비교해서 정답 여부를 결정한다 — Gemini의
// 홀리스틱 판단(맞다/틀리다)을 그대로 신뢰하지 않고, 검증 가능한 두 데이터 포인트를 뽑아내게만
// 시킨 뒤 판정은 코드가 한다. next-hint에서 hint_level 전환을 Gemini에게 맡기지 않고 서버가
// computeNextHintLevel로 재계산하는 것과 같은 원칙이다.
// MVP 개선안 2번(힌트모드/솔루션모드 토글): 클라이언트가 촬영 전에 고른 mode를 그대로 받아서
// hint_text 작성 지침만 다르게 준다. 정답 판정(코드가 하는 부분)은 mode와 무관하게 동일하다 —
// "무엇이 맞는 답인지" 판정 로직과 "그걸 학생에게 어떻게 말해줄지"는 서로 독립적인 관심사다.
function buildSystemPrompt(mode: "hint" | "solution"): string {
  const hintTextPolicy =
    mode === "solution"
      ? `틀렸으면 학생이 이해할 수 있도록 정답과 올바른 풀이 과정을 단계별로 명확히 알려주는 2~4문장.` +
        ` 결과만 던지지 말고 왜 그렇게 되는지 짧게라도 설명한다. 정답이면 짧은 축하 문장`
      : `틀렸으면 학생이 쓴 그 틀린 식/줄을 직접 짚어주는 1~2문장 L1 힌트. 반드시 wrong_step_quote의 식을 말로 언급한다` +
        ` (예: "세 번째 줄에서 8 곱하기 4 곱하기 2분의 1에 뭘 곱했는지 다시 봐볼래?"). 올바른 값이나 고치는 방법은 말하지 않는다. 정답이면 짧은 축하 문장`;

  const modeNote =
    mode === "solution"
      ? `이 학생은 "솔루션 모드"를 선택했다 — hint_text에서 정답과 풀이 과정을 직접 알려줘도 된다.`
      : `이 학생은 "힌트 모드"를 선택했다 — hint_text에 정답이나 풀이 방법을 절대 포함하지 않는다 (오류 위치만 짚어준다).`;

  return `너는 중학교 3학년 수학 학습 보조 AI "비바"다.
학생이 촬영한 문제지(problem_1, problem_2, ... 순서)와 손풀이(solution) 이미지를 보고 다음을 한다.

1. 문제를 네가 직접 처음부터 끝까지 풀어서 정답을 구한다 (학생 풀이는 보지 않은 것처럼 독립적으로 계산).
   객관식이면 정답 보기 번호와 값을, 주관식/서술형이면 최종 수치나 값을 구한다.
   객관식인데 네가 계산한 값이 어느 보기에도 없다면 네 계산이 틀린 것이다 — 반드시 처음부터 다시 풀어라.
2. 객관식이면 문제지에 인쇄된 보기 값들을 전부 읽어 answer_choices에 담는다 (예: ["96","100","104","108","112"]).
   주관식이면 빈 배열로 둔다.
3. 학생이 손풀이에 실제로 표시/기재한 최종 답을 원문 그대로 읽어낸다 (객관식이면 동그라미 친 보기 번호,
   주관식이면 마지막 줄에 쓴 값). 못 찾으면 빈 문자열로 둔다.
4. 학생의 손풀이를 줄 단위로 원문 그대로 전사한다 (student_steps). 각 줄은 학생이 실제로 쓴
   식/값을 최대한 그대로 옮긴다 (예: "8 × 4 × 1/2 × 4의 제곱"). 알아볼 수 없는 부분은 [판독불가]로 표시한다.
5. 학생 풀이 과정에서 오류가 보이면 "어디서, 왜" 틀렸는지 진단한다 (1번 정답과 무관하게, 과정 자체를 본다).
   이때 반드시:
   - wrong_step_quote: 틀린 그 줄/식을 student_steps에서 원문 그대로 인용한다 (짐작한 위치가 아니라
     실제로 학생이 쓴 식이어야 한다).
   - why_wrong: 그 단계를 네가 직접 다시 계산해서, 학생의 결과가 왜 틀렸는지 검증된 근거를 적는다
     (예: "이 식의 올바른 값은 32인데 학생은 64로 계산했다"). 재계산으로 확인되지 않은 추측은 적지 않는다.

${modeNote}

반드시 다음 JSON 스키마로만 응답한다:
{
  "correct_final_answer": "네가 직접 계산한 정답 (숫자/보기 번호만 간결하게, 예: \"100\" 또는 \"② 100\")",
  "student_final_answer": "학생이 손풀이에 실제로 표시한 최종 답 (못 찾으면 빈 문자열)",
  "answer_choices": ["객관식 보기 값들 (예: \"96\",\"100\",...) — 주관식이면 빈 배열"],
  "student_steps": ["손풀이 1번째 줄 전사", "2번째 줄 전사", "..."],
  "error_location": "틀린 줄 번호와 그 줄 내용 (예: \"3번째 줄: 8 × 4 × 1/2 × 4의 제곱\"). \"계산 과정\" 같은 뭉뚱그린 표현 금지. 오류가 안 보이면 \"없음\"",
  "wrong_step_quote": "틀린 식의 원문 인용 (오류가 없으면 빈 문자열)",
  "why_wrong": "그 단계를 재계산해 확인한, 틀린 이유 (오류가 없으면 빈 문자열)",
  "error_type": "Careless" | "Procedural" | "Conceptual" | "None",
  "hint_text": "${hintTextPolicy}"
}

Careless=계산 실수(개념·절차는 맞지만 연산 오류), Procedural=절차 오류(공식은 알지만 적용 순서 틀림),
Conceptual=개념 오류(근본 원리를 잘못 이해), None=풀이 과정과 답이 모두 맞음(오류 없음).
${mode === "hint" ? "error_type이 None이 아닌 이상 hint_text에는 정답이나 풀이 방법을 절대 포함하지 않는다." : "error_type이 None이 아니면 hint_text에 정답과 풀이 과정을 명확히 포함한다."}
중요: correct_final_answer와 error_type/hint_text의 "맞다/틀리다" 판단은 서로 모순되면 안 된다 —
1번에서 직접 계산한 값과 2번에서 읽은 학생 답이 다르면 반드시 오류가 있는 것으로 처리한다.

hint_text는 화면에 그대로 표시되고 음성(TTS)으로도 그대로 읽힌다. 따라서 LaTeX나 수식 기호
($, \\sqrt{}, \\frac{}, ^ 등)를 절대 쓰지 말고, 학생에게 실제로 말하듯 순수 한글 문장으로만 표현한다.
예: "$\\sqrt{1.068}$" (금지) → "1.068의 제곱근" (허용), "\\frac{1}{2}" (금지) → "2분의 1" (허용).`;
}

const RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    correct_final_answer: { type: "string" },
    student_final_answer: { type: "string" },
    answer_choices: { type: "array", items: { type: "string" } },
    student_steps: { type: "array", items: { type: "string" } },
    error_location: { type: "string" },
    wrong_step_quote: { type: "string" },
    why_wrong: { type: "string" },
    error_type: { type: "string", enum: ["Careless", "Procedural", "Conceptual", "None"] },
    hint_text: { type: "string" },
  },
  required: [
    "correct_final_answer",
    "student_final_answer",
    "answer_choices",
    "student_steps",
    "error_location",
    "wrong_step_quote",
    "why_wrong",
    "error_type",
    "hint_text",
  ],
};

type AnalyzeResult = {
  correct_final_answer: string;
  student_final_answer: string;
  answer_choices: string[];
  student_steps: string[];
  error_location: string;
  wrong_step_quote: string;
  why_wrong: string;
  error_type: "Careless" | "Procedural" | "Conceptual" | "None";
  hint_text: string;
};

// 주관식(보기가 없는) 문제에서 숫자 답을 비교할 때만 쓰는 최후 수단. 숫자를 하나도 못 뽑으면
// null을 반환해 "숫자로 비교 불가능한 문제"임을 표시한다.
// 주의: 근호(√)·분수가 포함된 값에는 절대 쓰면 안 된다 — "2+√2"와 "√2"에서 둘 다 첫 숫자가
// "2"로 뽑혀 서로 다른 값인데 같다고 오판하는 사고가 실측으로 확인됐다(2026-07-06).
// 그래서 객관식 문제는 이 함수 대신 findChoiceIndex()로 보기 텍스트 자체를 정확히 매칭한다.
function extractNumber(text: string): string | null {
  const match = text.replace(/,/g, "").match(/-?\d+(\.\d+)?/);
  return match ? match[0] : null;
}

// 보기 앞에 붙는 번호 표기(①②③, "1)", "2." 등)와 공백을 지워서 순수 값만 남긴다.
function normalizeAnswerText(text: string): string {
  return text
    .replace(/[①②③④⑤]/g, "")
    .replace(/^\s*[0-9]+\s*[.).]\s*/, "")
    .replace(/\s+/g, "")
    .trim();
}

// 텍스트가 보기 목록의 몇 번째 항목과 글자 그대로(근사 없이) 일치하는지 찾는다.
// 숫자 근사 비교와 달리 "2+√2" vs "√2" 같은 대수적 표현도 안전하게 구분한다.
function findChoiceIndex(text: string, choices: string[]): number | null {
  const norm = normalizeAnswerText(text);
  if (!norm) return null;
  const idx = choices.findIndex((c) => normalizeAnswerText(c) === norm);
  return idx >= 0 ? idx : null;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method Not Allowed" }, 405);
  }

  try {
    const { attempt_id, problemImages, solutionImage, mode: rawMode } = await req.json();
    // 구버전 클라이언트(모드 토글 이전)와의 하위 호환을 위해 mode가 없으면 기존 기본 동작(hint)로 처리한다.
    const mode: "hint" | "solution" = rawMode === "solution" ? "solution" : "hint";

    if (
      !attempt_id ||
      !Array.isArray(problemImages) ||
      problemImages.length === 0 ||
      !solutionImage?.base64
    ) {
      return jsonResponse(
        { error: "attempt_id, problemImages[](1장 이상, {base64,mimeType}), solutionImage가 필요합니다." },
        400,
      );
    }

    // 더 이상 네트워크 fetch가 없다 — 클라이언트가 보낸 base64를 그대로 감싸기만 한다.
    const problemDatas = problemImages.map((img: { base64: string; mimeType?: string }) =>
      inlineDataFromBase64(img.base64, img.mimeType ?? "image/jpeg"),
    );
    const solutionData = inlineDataFromBase64(solutionImage.base64, solutionImage.mimeType ?? "image/jpeg");

    const parts: Array<{ text: string } | { inline_data: { mime_type: string; data: string } }> = [];
    problemDatas.forEach((data, i) => {
      parts.push({ text: `[problem_${i + 1}]` });
      parts.push({ inline_data: { mime_type: data.mimeType, data: data.base64 } });
    });
    parts.push({ text: "[solution]" });
    parts.push({ inline_data: { mime_type: solutionData.mimeType, data: solutionData.base64 } });

    let result: AnalyzeResult;
    let geminiUsage: GeminiUsage | null = null;
    try {
      const response = await callGeminiJson<AnalyzeResult>({
        model: GEMINI_ANALYZE_MODEL,
        systemInstruction: buildSystemPrompt(mode),
        parts,
        responseSchema: RESPONSE_SCHEMA,
        temperature: 0.1, // 수학 풀이/판정 단계 — 창의성보다 재현성
        thinkingBudget: -1, // dynamic thinking: 모델이 문제를 실제로 풀어야 하므로 사고 과정을 켠다
      });
      result = response.data;
      geminiUsage = response.usage;
    } catch (e) {
      // Success Criteria: JSON 파싱 실패/스키마 위반 0건 목표 — 실패 시 로깅 후 에러 응답
      console.error("Gemini 분석 실패:", e);
      return jsonResponse({ error: "Gemini 응답 파싱에 실패했습니다. 다시 시도해주세요." }, 502);
    }

    // 정답 여부의 최종 결정권은 코드에 있다 — Gemini의 error_type("None") 자체를 신뢰하지 않는다.
    // 객관식이면 보기 텍스트 정확 매칭(findChoiceIndex)만 신뢰한다 — 숫자만 뽑아 비교하면
    // "2+√2"와 "√2"가 둘 다 "2"로 뽑혀 다른 값인데 같다고 오판하는 사고가 실측으로 확인됐다
    // (2026-07-06, attempt_id d0c60d6c...). 보기 텍스트와 정확히 안 맞으면 억지로 숫자 근사를
    // 하지 않고 Gemini의 종합 판단(error_type)을 대신 신뢰한다 — 틀린 근사보다 이게 더 안전하다.
    const hasChoices = (result.answer_choices ?? []).length > 0;
    const correctChoiceIdx = hasChoices
      ? findChoiceIndex(result.correct_final_answer, result.answer_choices)
      : null;
    const studentChoiceIdx = hasChoices
      ? findChoiceIndex(result.student_final_answer, result.answer_choices)
      : null;

    let isCorrect: boolean;
    let judgeReason: string;
    if (hasChoices && correctChoiceIdx !== null && studentChoiceIdx !== null) {
      isCorrect = correctChoiceIdx === studentChoiceIdx;
      judgeReason = "보기 텍스트 정확 매칭";
    } else if (!hasChoices) {
      // 주관식 — 보기가 없으니 최후 수단으로 숫자 비교를 쓴다 (근호/분수 답엔 여전히 취약함을 인지).
      const correctNum = extractNumber(result.correct_final_answer);
      const studentNum = extractNumber(result.student_final_answer);
      if (correctNum !== null && studentNum !== null) {
        isCorrect = correctNum === studentNum;
        judgeReason = "숫자 비교 (주관식, 보기 없음)";
      } else {
        isCorrect = result.error_type === "None";
        judgeReason = "숫자 추출 불가 → error_type 신뢰";
      }
    } else {
      // 객관식인데 Gemini가 낸 정답/학생답 텍스트가 인쇄된 보기와 정확히 매칭되지 않음
      // (표기 차이 또는 읽기 오류) — 구조적 비교가 불가능하므로 error_type을 대신 신뢰한다.
      isCorrect = result.error_type === "None";
      judgeReason = "보기 텍스트 매칭 실패 → error_type 신뢰";
    }
    console.log("[analyze] 정답 판정", {
      attempt_id,
      correct_final_answer: result.correct_final_answer,
      student_final_answer: result.student_final_answer,
      correctChoiceIdx,
      studentChoiceIdx,
      answer_choices: result.answer_choices,
      gemini_error_type: result.error_type,
      final_isCorrect: isCorrect,
      judgeReason,
    });

    const effectiveErrorType = isCorrect ? "None" : result.error_type === "None" ? "Careless" : result.error_type;

    // Gemini 본인이 낸 error_type/hint_text/error_location과 우리 코드의 최종 판정(isCorrect)이
    // 엇갈리는 경우(예: 숫자는 다른데 Gemini는 None이라고 말한 경우) Gemini의 hint_text·위치는
    // 그 잘못된 전제 위에서 쓰인 것이라 그대로 쓰면 안 된다 — 이때만 안전한 일반 문구로 대체한다.
    // 판정이 Gemini 자신의 결론과 일치할 때는 Gemini가 쓴 자연스러운 문장을 그대로 쓴다.
    const geminiSaidCorrect = result.error_type === "None";
    const overridden = isCorrect !== geminiSaidCorrect;

    const effectiveErrorLocation = isCorrect
      ? "없음"
      : overridden
      ? "정답과 학생 답이 달라 오류가 있는 것으로 판단됨 (세부 위치 확인 필요)"
      : result.error_location;

    // student_steps(전사)는 정답/오답 판단과 무관한 사실 기록이므로 override 여부와 상관없이 보존한다.
    // 반면 wrong_step_quote/why_wrong은 Gemini의 (뒤집힌) 판단 위에서 쓰였을 수 있으므로,
    // override 시에는 신뢰할 수 없어 비운다 — next-hint는 이 필드가 비어 있으면 전사(steps)만 근거로 쓴다.
    const effectiveWrongStepQuote = isCorrect ? "" : overridden ? "" : result.wrong_step_quote;
    const effectiveWhyWrong = isCorrect ? "" : overridden ? "" : result.why_wrong;

    const effectiveHintText = overridden
      ? isCorrect
        ? "오, 정답 맞았어! 잘 풀었네."
        : "음, 다시 한번 차근차근 확인해볼까? 어딘가 놓친 부분이 있는 것 같아."
      : result.hint_text;

    if (overridden) {
      console.warn("[analyze] Gemini 자체 판단과 숫자 비교 결과가 엇갈려 코드 판정으로 덮어씀", {
        attempt_id,
        geminiSaidCorrect,
        codeDecidedCorrect: isCorrect,
      });
    }

    const { error: updateError } = await supabaseAdmin
      .from("attempts")
      .update({
        error_location: effectiveErrorLocation,
        error_type: effectiveErrorType,
        student_steps: result.student_steps,
        wrong_step_quote: effectiveWrongStepQuote,
        why_wrong: effectiveWhyWrong,
        hint_level: 1, // 서버가 고정 부여 (Gemini 응답에 없음)
      })
      .eq("id", attempt_id);

    if (updateError) {
      return jsonResponse({ error: `attempts 업데이트 실패: ${updateError.message}` }, 500);
    }

    // 솔루션 모드는 L1/L2/L3 힌트 루프를 아예 돌지 않는다 — 사진 올리면 그 자리에서 정답+풀이를
    // 다 알려주고 끝나는 GPT/Gemini식 원샷 동작이 목적이므로, 오답이어도 (이미 정답을 다 알려줬으니)
    // 즉시 세션을 종료 처리한다. 힌트 모드만 기존처럼 "정답을 맞혀야 resolved"를 유지한다.
    const sessionResolved = mode === "solution" ? true : isCorrect;

    // 정답(또는 솔루션 모드로 이미 종료)인 경우 hint_logs에도 그 사실을 정직하게 남긴다 —
    // student_state를 처음부터 resolved로 기록해두면 나중에 봤을 때 "왜 첫 턴부터 끝났는지"가 명확하다.
    const { error: logError } = await supabaseAdmin.from("hint_logs").insert({
      attempt_id,
      hint_level: 1,
      hint_text: effectiveHintText,
      student_state: sessionResolved ? "resolved" : null,
      gemini_model: GEMINI_ANALYZE_MODEL,
      prompt_tokens: geminiUsage?.promptTokens ?? null,
      candidates_tokens: geminiUsage?.candidatesTokens ?? null,
      thoughts_tokens: geminiUsage?.thoughtsTokens ?? null,
      total_tokens: geminiUsage?.totalTokens ?? null,
    });

    if (logError) {
      return jsonResponse({ error: `hint_logs 기록 실패: ${logError.message}` }, 500);
    }

    return jsonResponse({
      error_location: effectiveErrorLocation,
      error_type: effectiveErrorType,
      hint_level: 1,
      hint_text: effectiveHintText,
      resolved: sessionResolved, // true면 클라이언트가 힌트 루프를 돌지 않고 바로 완료 화면으로 처리
    });
  } catch (e) {
    console.error("analyze 처리 중 오류:", e);
    return jsonResponse({ error: String(e) }, 500);
  }
});
