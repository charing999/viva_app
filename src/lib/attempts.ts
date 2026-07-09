import { supabase } from './supabase';
import { getOrCreateDeviceId } from './deviceId';
import { getExpectedPublicUrl, readFileAsBase64, uploadFileInBackground } from './uploadFile';
import type { CapturedSet, LearningMode } from '../types/capture';

export type AnalyzeResponse = {
  error_location: string;
  error_type: string;
  hint_level: 1;
  hint_text: string;
  resolved: boolean; // true면 처음부터 정답이었다는 뜻 — 힌트 루프 없이 바로 완료 처리
};

export type CreateAttemptResult = {
  attemptId: string;
  analysis: AnalyzeResponse;
};

export type SubmitProgress = 'uploading' | 'analyzing';

// 응답 속도 개선(1순위): 예전에는 "Storage 업로드 완료 → attempt 생성 → /analyze가 그 URL을
// 다시 다운로드" 순서라 업로드 왕복이 분석 시작 전에 통째로 끼어 있었다. 지금은:
// (1) Storage의 Public URL은 업로드 전에도 경로만으로 결정론적으로 계산 가능하므로 먼저 확정해서
//     attempt row에 기록하고, (2) 실제 업로드는 백그라운드로 병행하며, (3) /analyze에는 로컬
//     이미지를 base64로 직접 실어 보내 Storage를 아예 거치지 않게 한다. 업로드가 늦게 끝나도
//     분석 응답은 기다리지 않는다 — 이미지 기록(URL)은 몇 초 뒤에 실제로 유효해진다.
export async function submitCapturedSet(
  set: CapturedSet,
  mode: LearningMode,
  onProgress?: (stage: SubmitProgress) => void,
): Promise<CreateAttemptResult> {
  onProgress?.('uploading');
  const deviceId = await getOrCreateDeviceId();

  // device_id에 DB unique 제약이 없어 경합 상황(동시 설치, 데이터 초기화 등)에서
  // 같은 device_id로 row가 2개 이상 생길 수 있다. .maybeSingle()은 결과가 1개보다
  // 많으면 에러를 던지므로, 최신 1건만 명시적으로 골라 방어한다.
  let { data: existingSession } = await supabase
    .from('sessions')
    .select('id')
    .eq('device_id', deviceId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  let sessionId = existingSession?.id as string | undefined;
  if (!sessionId) {
    const { data: newSession, error: sessionError } = await supabase
      .from('sessions')
      .insert({ device_id: deviceId })
      .select('id')
      .single();
    if (sessionError || !newSession) {
      throw new Error(`세션 생성 실패: ${sessionError?.message}`);
    }
    sessionId = newSession.id;
  }

  const attemptLocalId = generateLocalId();
  const problemPaths = set.problemImages.map(
    (_, i) => `${deviceId}/${attemptLocalId}/problem_${i + 1}.jpg`,
  );
  const solutionPath = `${deviceId}/${attemptLocalId}/solution.jpg`;

  // URL은 네트워크 호출 없이 즉시 확정된다. 실제 업로드는 아래에서 백그라운드로 병행 시작한다.
  const problemImageUrls = problemPaths.map((path) => getExpectedPublicUrl('attempt-images', path));
  const solutionImageUrl = getExpectedPublicUrl('attempt-images', solutionPath);

  set.problemImages.forEach((uri, i) => {
    uploadFileInBackground('attempt-images', problemPaths[i], uri, 'image/jpeg');
  });
  uploadFileInBackground('attempt-images', solutionPath, set.solutionImage, 'image/jpeg');

  const { data: attempt, error: attemptError } = await supabase
    .from('attempts')
    .insert({
      session_id: sessionId,
      problem_image_urls: problemImageUrls,
      solution_image_url: solutionImageUrl,
      mode,
    })
    .select('id')
    .single();

  if (attemptError || !attempt) {
    throw new Error(`attempt 생성 실패: ${attemptError?.message}`);
  }

  onProgress?.('analyzing');

  // 분석에 쓸 이미지는 업로드를 기다리지 않고 로컬 파일에서 바로 base64로 읽어 실어 보낸다.
  const [problemImages, solutionImage] = await Promise.all([
    Promise.all(
      set.problemImages.map(async (uri) => ({ base64: await readFileAsBase64(uri), mimeType: 'image/jpeg' })),
    ),
    (async () => ({ base64: await readFileAsBase64(set.solutionImage), mimeType: 'image/jpeg' }))(),
  ]);

  const { data: analysis, error: analyzeError } = await supabase.functions.invoke<AnalyzeResponse>(
    'analyze',
    {
      body: {
        attempt_id: attempt.id,
        problemImages,
        solutionImage,
        mode,
      },
    },
  );

  if (analyzeError || !analysis) {
    throw new Error(`분석 요청 실패: ${analyzeError?.message}`);
  }

  return { attemptId: attempt.id, analysis };
}

function generateLocalId(): string {
  return `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

