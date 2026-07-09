import type { ChatMessage } from './diagnosis';

// 촬영은 세션당 1회로 끝난다 (재촬영 없음). 문제지는 여러 장, 손풀이는 1장.
export type CapturedSet = {
  problemImages: string[]; // 1장 이상
  solutionImage: string;
};

// 앱을 재가동하면 사라지는, 이번 실행 동안의 학습 기록 1건.
// 로그인 기능이 없어 로컬 저장(AsyncStorage)이나 서버 조회 없이 App.tsx의 메모리 상태로만 관리한다.
export type HistoryEntry = {
  id: string;
  createdAt: number;
  mode: LearningMode;
  capturedSet: CapturedSet;
  messages: ChatMessage[];
};

// hint: 정답을 절대 바로 알려주지 않는 기존 기본 동작.
// solution: 필요하면 정답과 전체 풀이 과정까지 알려주는 모드 (MVP 개선안 2번).
// 촬영 전에 한 번 고르고, attempts.mode로 저장돼 analyze/next-hint의 hint_text 생성 지침을 바꾼다.
export type LearningMode = 'hint' | 'solution';

// 하위 호환용 (구 코드 참조 제거 예정)
export type ImagePair = CapturedSet;
