import * as FileSystem from 'expo-file-system/legacy';
import { supabase } from './supabase';

type SpeakResponse = {
  audio_base64: string;
  mime_type: string;
};

// 힌트 텍스트를 /speak Edge Function으로 보내 TTS 오디오(base64)를 받고,
// 로컬 캐시 파일로 저장한 뒤 재생 가능한 file:// URI를 반환한다.
export async function fetchHintAudioUri(hintText: string): Promise<string> {
  const { data, error } = await supabase.functions.invoke<SpeakResponse>('speak', {
    body: { hint_text: hintText },
  });

  if (error || !data?.audio_base64) {
    throw new Error(`TTS 요청 실패: ${error?.message ?? '오디오 데이터 없음'}`);
  }

  const path = `${FileSystem.cacheDirectory}hint-${Date.now()}.mp3`;
  await FileSystem.writeAsStringAsync(path, data.audio_base64, {
    encoding: FileSystem.EncodingType.Base64,
  });
  return path;
}
