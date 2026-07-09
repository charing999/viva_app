import { supabase } from './supabase';
import { getExpectedPublicUrl, readFileAsBase64, uploadFileInBackground } from './uploadFile';

export type NextHintResponse = {
  hint_level: 1 | 2 | 3;
  hint_text: string;
  student_state: 'resolved' | 'repeat' | 'progress' | 'give_up' | 'unclear';
  level_changed: boolean;
  resolved: boolean; // true면 어느 레벨이든 학생이 스스로 깨달아 세션을 즉시 종료해야 함
  student_transcript?: string | null; // 채팅 UI에 학생 말풍선을 그리기 위한 발화 원문 (없을 수 있음)
};

// 응답 속도 개선(1순위, 음성 상호작용 구간): 예전에는 "녹음 파일 업로드 완료 → /next-hint 호출"
// 순서라 매 턴마다 오디오 업로드 왕복이 판정 시작 전에 끼어 있었다(촬영 때와 동일한 문제).
// 지금은 로컬 오디오를 base64로 바로 실어 보내 Storage를 거치지 않고, 업로드는 기록용으로만
// 백그라운드에서 병행한다. 학생은 대답할 때마다 이 지연을 체감하므로 촬영 1회보다 누적 효과가 크다.
export async function submitStudentAudio(params: {
  attemptId: string;
  localAudioUri: string;
}): Promise<NextHintResponse> {
  const { attemptId, localAudioUri } = params;

  const path = `${attemptId}/${Date.now()}.m4a`;
  const studentAudioUrl = getExpectedPublicUrl('attempt-audio', path); // 네트워크 호출 없이 즉시 확정
  uploadFileInBackground('attempt-audio', path, localAudioUri, 'audio/mp4'); // 기록용, 응답을 기다리지 않음

  const studentAudioBase64 = await readFileAsBase64(localAudioUri);

  const { data, error } = await supabase.functions.invoke<NextHintResponse>('next-hint', {
    body: {
      attempt_id: attemptId,
      studentAudioUrl,
      studentAudioBase64,
      studentAudioMimeType: 'audio/mp4',
    },
  });

  if (error || !data) {
    throw new Error(`다음 힌트 요청 실패: ${error?.message}`);
  }

  return data;
}

