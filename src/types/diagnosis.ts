export type HintLevel = 1 | 2 | 3;

// Gemini는 이 다섯 가지 상태만 판단한다. hint_level 계산은 서버(Edge Function `/next-hint`)가
// 결정론적으로 한다 — LLM에게 레벨 계산을 맡기지 않는다.
// resolved: 어느 레벨에서든 학생이 스스로 오류를 깨달으면 레벨을 올리지 않고 즉시 종료한다.
export type StudentState = 'resolved' | 'repeat' | 'progress' | 'give_up' | 'unclear';

export type HintTurn = {
  hintLevel: HintLevel;
  hintText: string;
};

// 진단 화면의 대화 로그 한 줄. 히스토리 화면에서도 그대로 재사용한다.
export type ChatMessage = {
  role: 'ai' | 'student';
  text: string;
  hintLevel?: HintLevel;
  isUnclear?: boolean;
};

export const L2_MIN_RETRIES = 3; // L2 최소 재시도 횟수 (L3 진입 조건의 절반)

// 서버 계산 로직 (Edge Function `/next-hint`의 실제 로직과 동일, 참고/테스트용 사본)
export function computeNextHintLevel(params: {
  currentLevel: HintLevel;
  l2RetryCount: number;
  studentState: StudentState;
}): { nextLevel: HintLevel; nextRetryCount: number; gaveUpSignal: boolean; resolved: boolean } {
  const { currentLevel, l2RetryCount, studentState } = params;

  if (studentState === 'resolved') {
    // 레벨을 올리지 않고 즉시 종료 — L1이든 L2든 스스로 깨달으면 그 자리에서 끝
    return { nextLevel: currentLevel, nextRetryCount: l2RetryCount, gaveUpSignal: false, resolved: true };
  }

  if (studentState === 'unclear') {
    // 레벨/카운트 변경 없음 — 재발화만 요청
    return { nextLevel: currentLevel, nextRetryCount: l2RetryCount, gaveUpSignal: false, resolved: false };
  }

  if (currentLevel === 1) {
    // L1은 무조건 1회 후 자동 L2
    return { nextLevel: 2, nextRetryCount: 0, gaveUpSignal: false, resolved: false };
  }

  if (currentLevel === 2) {
    if (studentState === 'give_up') {
      if (l2RetryCount >= L2_MIN_RETRIES) {
        return { nextLevel: 3, nextRetryCount: l2RetryCount, gaveUpSignal: true, resolved: false };
      }
      // 재시도 횟수 미충족 — 포기 신호는 기록하되 카운트는 올리지 않는다 (give_up은 "시도"가
      // 아니라 포기 신호이기 때문). 서버(next-hint)의 hintLevel.ts와 동일한 규칙.
      return { nextLevel: 2, nextRetryCount: l2RetryCount, gaveUpSignal: true, resolved: false };
    }
    // repeat/progress 모두 레벨 유지, 재시도 카운트만 증가
    return { nextLevel: 2, nextRetryCount: l2RetryCount + 1, gaveUpSignal: false, resolved: false };
  }

  // L3는 최종 단계, 더 올라가지 않음
  return { nextLevel: 3, nextRetryCount: l2RetryCount, gaveUpSignal: false, resolved: false };
}
