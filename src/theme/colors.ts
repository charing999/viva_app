// VIVA_UI_디자인_컨셉.docx/pdf에 정리된 컬러 팔레트를 코드 상수로 옮긴 것.
// 화면을 조금씩 이 팔레트로 옮길 때마다 여기서 값을 가져다 쓴다 (하드코딩 색상 중복 방지).
export const VIVA_COLORS = {
  background: '#FFF8F0', // 크림 배경
  coral: '#FF7A59', // 메인 액센트 — 힌트 모드, 버튼, 학생 말풍선
  coralLight: '#FFB199', // 생각 중 표정용 연한 코랄
  teal: '#2EC4B6', // 서브 액센트 — 진단 화면 캐릭터, 듣는 중 상태
  yellow: '#FFC94A', // 정답 강조 — 정답/축하 상태
  textDark: '#3A2E2A', // 본문 텍스트(다크 브라운)
  mascotBody: '#F2A66D', // 캐릭터 본체 고정색(따뜻한 탄색) — 표정과 무관하게 항상 동일
  mascotEarInner: '#E08F52', // 귀 안쪽 음영
} as const;
