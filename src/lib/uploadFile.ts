import * as FileSystem from 'expo-file-system/legacy';
import { decode } from 'base64-arraybuffer';
import { supabase } from './supabase';

// RN 환경에서 fetch(uri).blob()로 로컬 파일을 읽어 Supabase Storage에 올리면
// "Creating blobs from 'ArrayBuffer' and 'ArrayBufferView' are not supported" 에러가 난다
// (RN의 Blob 폴리필이 supabase-js 내부에서 만드는 Blob(ArrayBuffer) 패턴을 지원하지 않음).
// 그래서 파일을 base64 문자열로 읽고, ArrayBuffer로 디코딩해 upload()에 직접 넘긴다.
export async function uploadFile(
  bucket: string,
  path: string,
  localUri: string,
  contentType: string,
): Promise<string> {
  const base64 = await FileSystem.readAsStringAsync(localUri, {
    encoding: FileSystem.EncodingType.Base64,
  });
  const arrayBuffer = decode(base64);

  const { error } = await supabase.storage.from(bucket).upload(path, arrayBuffer, {
    contentType,
    upsert: true,
  });
  if (error) {
    throw new Error(`${bucket}/${path} 업로드 실패: ${error.message}`);
  }
  const { data } = supabase.storage.from(bucket).getPublicUrl(path);
  return data.publicUrl;
}

// 로컬 파일을 base64 문자열로만 읽어서 반환한다 (업로드 없이). Gemini에 바로 실어 보낼 때 사용 —
// Storage 왕복(업로드 → Edge Function이 다시 다운로드)을 진단 경로에서 완전히 제거하기 위함.
export async function readFileAsBase64(localUri: string): Promise<string> {
  return FileSystem.readAsStringAsync(localUri, { encoding: FileSystem.EncodingType.Base64 });
}

// 실제 업로드가 끝나기 전에도 Public bucket의 URL은 경로만으로 결정론적으로 계산할 수 있다
// (네트워크 호출 없이 문자열 조합). 이를 이용해 "업로드 완료를 기다리지 않고 미리 URL을 확정 →
// 업로드는 백그라운드로 병행" 패턴을 쓴다.
export function getExpectedPublicUrl(bucket: string, path: string): string {
  const { data } = supabase.storage.from(bucket).getPublicUrl(path);
  return data.publicUrl;
}

// 진단/힌트 응답 속도에 영향을 주면 안 되는 업로드는 await 하지 않고 이 함수로 fire-and-forget 처리한다.
// 실패해도 학습 흐름을 막지 않는다 — 다만 기록용 URL(위 getExpectedPublicUrl)이 깨진 링크로 남을 수 있으므로
// 콘솔에 경고만 남긴다 (재시도는 하지 않음, MVP 범위 밖).
export function uploadFileInBackground(
  bucket: string,
  path: string,
  localUri: string,
  contentType: string,
): void {
  uploadFile(bucket, path, localUri, contentType).catch((e) => {
    console.warn(`[uploadFileInBackground] 백그라운드 업로드 실패 (${bucket}/${path}):`, e);
  });
}
