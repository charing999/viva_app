// 클라이언트 src/types/diagnosis.ts의 computeNextHintLevel과 동일한 규칙.
// LLM은 student_state만 판단하고, 레벨 전이는 이 서버 로직이 결정론적으로 계산한다 (설계 원칙).

export type HintLevel = 1 | 2 | 3;
// resolved: 학생이 어느 레벨에서든 스스로 오류를 깨달아 고쳤다고 판단되는 경우.
// 이 경우 레벨을 억지로 올리지 않고 그 자리에서 세션을 종료한다 (자기보고 기반, PRD 참고).
export type StudentState = "repeat" | "progress" | "give_up" | "unclear" | "resolved";

export const L2_MIN_RETRIES = 3;

export function computeNextHintLevel(params: {
  currentLevel: HintLevel;
  l2RetryCount: number;
  studentState: StudentState;
}): {
  nextLevel: HintLevel;
  nextRetryCount: number;
  gaveUpSignal: boolean;
  changed: boolean;
  resolved: boolean;
} {
  const { currentLevel, l2RetryCount, studentState } = params;

  // 학생이 어느 레벨에서든 스스로 깨달으면, 레벨을 올리지 않고 즉시 종료한다.
  // L2까지 올라와 있었더라도 L3(거의 정답 보여주기)로 넘어갈 필요가 없다 — 이미 해결됐기 때문이다.
  if (studentState === "resolved") {
    return {
      nextLevel: currentLevel,
      nextRetryCount: l2RetryCount,
      gaveUpSignal: false,
      changed: false,
      resolved: true,
    };
  }

  if (studentState === "unclear") {
    return {
      nextLevel: currentLevel,
      nextRetryCount: l2RetryCount,
      gaveUpSignal: false,
      changed: false,
      resolved: false,
    };
  }

  if (currentLevel === 1) {
    return { nextLevel: 2, nextRetryCount: 0, gaveUpSignal: false, changed: true, resolved: false };
  }

  if (currentLevel === 2) {
    if (studentState === "give_up") {
      if (l2RetryCount >= L2_MIN_RETRIES) {
        return { nextLevel: 3, nextRetryCount: l2RetryCount, gaveUpSignal: true, changed: true, resolved: false };
      }
      // 롤백: give_up은 카운트를 올리지 않는다 (원래 설계). l2_retry_count는 "학생이 진짜로 시도한
      // 횟수"를 의미하고, give_up은 시도가 아니라 포기 신호라 카운트에 넣지 않는다 — 안 그러면
      // "모르겠어"만 반복해서 답을 캐내려는 패턴에 보상을 주게 된다. 반복된 give_up에서 학생이
      // 겪는 진짜 문제(매번 비슷한 톤의 힌트만 나오는 것)는 카운트 문제가 아니라 프롬프트가
      // 이전에 준 힌트를 기억하지 못해 매번 같은 설명을 재생성하는 것이었다 — 이건 next-hint의
      // buildMergedPrompt에 이전 힌트 이력을 넘겨주는 방식으로 고친다 (아래 index.ts 참고).
      return { nextLevel: 2, nextRetryCount: l2RetryCount, gaveUpSignal: true, changed: false, resolved: false };
    }
    return { nextLevel: 2, nextRetryCount: l2RetryCount + 1, gaveUpSignal: false, changed: false, resolved: false };
  }

  return { nextLevel: 3, nextRetryCount: l2RetryCount, gaveUpSignal: false, changed: false, resolved: false };
}
