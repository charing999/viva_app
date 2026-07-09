import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Image,
  Linking,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  Camera,
  useCameraDevice,
  useCameraPermission,
  type PhotoFile,
} from 'react-native-vision-camera';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import type { CapturedSet } from '../types/capture';
import { VIVA_COLORS } from '../theme/colors';
import Mascot from '../components/Mascot';

// VIVA_UI_디자인_컨셉.pdf 4.2에서 "확정 필요"로 남겨뒀던 부분 — 마스코트를 화면 한쪽에 작게
// 걸쳐두는 쪽으로 확정. 코너 가이드 4개를 코랄로 두르고, 마스코트는 좌하단에 평온 표정으로 배치한다
// (촬영 버튼·확인/재촬영 버튼과 겹치지 않는 자리). 미리보기 중에는 실제 사진이 보여야 하므로 숨긴다.
function CornerGuides() {
  return (
    <>
      <View style={[styles.cornerGuide, styles.cornerTopLeft]} />
      <View style={[styles.cornerGuide, styles.cornerTopRight]} />
      <View style={[styles.cornerGuide, styles.cornerBottomLeft]} />
      <View style={[styles.cornerGuide, styles.cornerBottomRight]} />
    </>
  );
}

// 풀해상도 원본(보통 5~10MB)을 그대로 올리면 업로드·Gemini 전송이 느려진다.
// 진단에는 손글씨를 읽을 수 있는 정도의 해상도면 충분하므로, 긴 변 1600px·품질 0.6으로 축소해
// 촬영 확정 시점에 미리 압축해둔다 (응답 속도 개선의 핵심).
//
// 압축이 실패하거나(에러) 응답이 없이 멈추는(hang) 경우 둘 다, 흐름이 절대 막히면 안 되므로
// 8초 타임아웃 레이스를 걸어 원본 사진으로 강제 진행한다. console.log로 각 단계를 남겨
// Metro 터미널에서 어디서 멈췄는지 바로 보이게 한다.
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 타임아웃 (${ms}ms)`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

async function compressPhoto(path: string): Promise<string> {
  const originalUri = `file://${path}`;
  console.log('[compressPhoto] 시작', originalUri);
  try {
    const compressed = await withTimeout(
      (async () => {
        const context = ImageManipulator.manipulate(originalUri);
        context.resize({ width: 1600 });
        console.log('[compressPhoto] renderAsync 호출');
        const image = await context.renderAsync();
        console.log('[compressPhoto] renderAsync 완료, saveAsync 호출');
        const result = await image.saveAsync({ format: SaveFormat.JPEG, compress: 0.6 });
        console.log('[compressPhoto] saveAsync 완료', result.uri);
        return result.uri;
      })(),
      8000,
      'compressPhoto',
    );
    return compressed;
  } catch (e) {
    // 압축이 실패하거나 타임아웃이 나도 흐름이 멈추면 안 된다 — 원본 사진으로 그대로 진행한다
    // (느리더라도 진단 자체는 되게 하는 게 우선).
    console.warn('[compressPhoto] 실패/타임아웃, 원본으로 진행:', e);
    return originalUri;
  }
}

type Stage = 'problem' | 'solution';

type Props = {
  onCaptured: (set: CapturedSet) => void;
};

// 촬영은 이 화면에서 딱 1회만 진행된다. "촬영 완료"를 누르기 전까지는
// 문제지를 여러 장 찍을 수 있고, 직전 컷에 한해서만 재촬영이 가능하다.
// 이 화면을 벗어나(진단 화면 진입) 다시 돌아오는 경로는 앱 어디에도 없다.
export default function CaptureScreen({ onCaptured }: Props) {
  const { hasPermission, requestPermission } = useCameraPermission();
  const device = useCameraDevice('back');
  const camera = useRef<Camera>(null);

  const [stage, setStage] = useState<Stage>('problem');
  const [problemPhotos, setProblemPhotos] = useState<string[]>([]);
  const [solutionPhoto, setSolutionPhoto] = useState<string | null>(null);
  const [preview, setPreview] = useState<PhotoFile | null>(null);
  const [confirming, setConfirming] = useState(false);

  const handleShutter = useCallback(async () => {
    if (!camera.current) return;
    const photo = await camera.current.takePhoto();
    setPreview(photo);
  }, []);

  // 직전 컷만 다시 찍기 (촬영 확정 전 미리보기 상태에서만 노출)
  const handleRetakeCurrent = useCallback(() => {
    setPreview(null);
  }, []);

  // 미리보기 확정: 문제지는 배열에 추가하고 계속 촬영, 손풀이는 바로 완료 처리.
  // 확정 시점에 압축해서, 재촬영한 컷은 압축 비용을 치르지 않도록 한다.
  const handleConfirmShot = useCallback(async () => {
    console.log('[handleConfirmShot] 클릭됨', { stage, hasPreview: !!preview, confirming });
    if (!preview || confirming) return;
    setConfirming(true);
    try {
      const compressedUri = await compressPhoto(preview.path);
      console.log('[handleConfirmShot] 압축 완료, state 갱신', { stage, compressedUri });
      if (stage === 'problem') {
        setProblemPhotos((prev) => [...prev, compressedUri]);
      } else {
        setSolutionPhoto(compressedUri);
      }
      setPreview(null);
    } catch (e) {
      console.error('[handleConfirmShot] 예외 발생', e);
    } finally {
      setConfirming(false);
    }
  }, [preview, stage, confirming]);

  const handleFinishProblemCapture = useCallback(() => {
    if (problemPhotos.length === 0) return;
    setStage('solution');
  }, [problemPhotos.length]);

  // 손풀이 확정 시점에 곧바로 전체 세트를 넘긴다. 이후 이 화면으로 돌아오지 않는다.
  useEffect(() => {
    if (!solutionPhoto) return;
    console.log('[CaptureScreen] onCaptured 호출', { problemCount: problemPhotos.length, solutionPhoto });
    onCaptured({
      problemImages: problemPhotos,
      solutionImage: solutionPhoto,
    });
    // problemPhotos/onCaptured는 이 시점에 고정된 값만 필요하므로 의도적으로 solutionPhoto만 의존성으로 둔다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [solutionPhoto]);

  if (!hasPermission) {
    return (
      <View style={styles.center}>
        <Text style={styles.permissionTitle}>카메라 권한이 필요해요</Text>
        <Text style={styles.permissionBody}>
          VIVA는 문제지와 손풀이를 촬영해 분석하기 위해 카메라 권한이
          필요합니다. 설정에서 카메라 권한을 허용해주세요.
        </Text>
        <Pressable style={styles.settingsButton} onPress={requestPermission}>
          <Text style={styles.settingsButtonText}>권한 허용</Text>
        </Pressable>
        <Pressable style={styles.settingsButton} onPress={() => Linking.openSettings()}>
          <Text style={styles.settingsButtonText}>설정으로 이동</Text>
        </Pressable>
      </View>
    );
  }

  if (!device) {
    return (
      <View style={styles.center}>
        <Text style={styles.permissionBody}>후면 카메라를 찾을 수 없어요.</Text>
      </View>
    );
  }

  // 카메라 네이티브 뷰(SurfaceView)는 preview 유무와 무관하게 항상 마운트 상태로 둔다.
  // 삼항연산자로 Camera를 마운트/언마운트하면 안드로이드(특히 삼성)에서 이전 surface가
  // 완전히 정리되기 전에 남아 그 위에 그려진 버튼의 터치를 가로채는 문제가 있다 —
  // "확인" 버튼을 눌러도 handleConfirmShot이 아예 호출되지 않던 버그의 원인.
  // isActive만 꺼서 촬영을 막고, preview 이미지·버튼은 그 위에 얹는 방식으로 바꾼다.
  return (
    <View style={styles.container}>
      <Camera
        ref={camera}
        style={StyleSheet.absoluteFill}
        device={device}
        isActive={!preview}
        photo
      />

      {preview ? (
        <>
          <Image source={{ uri: `file://${preview.path}` }} style={StyleSheet.absoluteFill} />
          <View style={styles.stageBadge}>
            <Text style={styles.stageBadgeText}>
              {stage === 'problem'
                ? `문제지 미리보기 (${problemPhotos.length + 1}번째 컷)`
                : '손풀이 미리보기'}
            </Text>
          </View>
          <View style={styles.previewActions}>
            <Pressable style={styles.retakeButton} onPress={handleRetakeCurrent} disabled={confirming}>
              <Text style={styles.retakeButtonText}>재촬영</Text>
            </Pressable>
            <Pressable style={styles.confirmButton} onPress={handleConfirmShot} disabled={confirming}>
              <Text style={styles.confirmButtonText}>{confirming ? '처리 중...' : '확인'}</Text>
            </Pressable>
          </View>
        </>
      ) : (
        <>
          <CornerGuides />
          <View style={styles.stageBadge}>
            <Text style={styles.stageBadgeText}>
              {stage === 'problem'
                ? `문제지 촬영 중 (${problemPhotos.length}장 확보)`
                : '손풀이 촬영'}
            </Text>
          </View>
          <View style={styles.mascotCorner}>
            <Mascot state="calm" size={64} />
          </View>
          <View style={styles.shutterRow}>
            <Pressable style={styles.shutterButton} onPress={handleShutter} />
          </View>
          {stage === 'problem' && (
            <Pressable
              style={[
                styles.completeButton,
                problemPhotos.length === 0 && styles.completeButtonDisabled,
              ]}
              onPress={handleFinishProblemCapture}
              disabled={problemPhotos.length === 0}
            >
              <Text style={styles.completeButtonText}>촬영 완료 ({problemPhotos.length}장)</Text>
            </Pressable>
          )}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#000',
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 32,
    backgroundColor: '#000',
    gap: 12,
  },
  permissionTitle: {
    color: '#fff',
    fontSize: 20,
    fontWeight: '700',
    marginBottom: 12,
    textAlign: 'center',
  },
  permissionBody: {
    color: '#ddd',
    fontSize: 15,
    textAlign: 'center',
    marginBottom: 24,
  },
  settingsButton: {
    backgroundColor: VIVA_COLORS.coral,
    paddingHorizontal: 24,
    paddingVertical: 12,
    borderRadius: 8,
  },
  settingsButtonText: {
    color: '#fff',
    fontWeight: '600',
    fontSize: 16,
  },
  cornerGuide: {
    position: 'absolute',
    width: 44,
    height: 44,
    borderColor: VIVA_COLORS.coral,
  },
  cornerTopLeft: {
    top: 108,
    left: 24,
    borderTopWidth: 4,
    borderLeftWidth: 4,
  },
  cornerTopRight: {
    top: 108,
    right: 24,
    borderTopWidth: 4,
    borderRightWidth: 4,
  },
  cornerBottomLeft: {
    bottom: 148,
    left: 24,
    borderBottomWidth: 4,
    borderLeftWidth: 4,
  },
  cornerBottomRight: {
    bottom: 148,
    right: 24,
    borderBottomWidth: 4,
    borderRightWidth: 4,
  },
  mascotCorner: {
    position: 'absolute',
    bottom: 44,
    left: 20,
  },
  stageBadge: {
    position: 'absolute',
    top: 56,
    alignSelf: 'center',
    backgroundColor: 'rgba(0,0,0,0.55)',
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 20,
  },
  stageBadgeText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '600',
  },
  shutterRow: {
    position: 'absolute',
    bottom: 48,
    alignSelf: 'center',
  },
  shutterButton: {
    width: 76,
    height: 76,
    borderRadius: 38,
    backgroundColor: '#fff',
    borderWidth: 4,
    borderColor: 'rgba(255,255,255,0.4)',
  },
  completeButton: {
    position: 'absolute',
    bottom: 48,
    right: 24,
    backgroundColor: VIVA_COLORS.coral,
    paddingHorizontal: 20,
    paddingVertical: 14,
    borderRadius: 24,
  },
  completeButtonDisabled: {
    backgroundColor: 'rgba(255,122,89,0.4)',
  },
  completeButtonText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '700',
  },
  previewActions: {
    position: 'absolute',
    bottom: 48,
    flexDirection: 'row',
    alignSelf: 'center',
    gap: 16,
  },
  retakeButton: {
    backgroundColor: 'rgba(0,0,0,0.6)',
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderRadius: 24,
  },
  retakeButtonText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '600',
  },
  confirmButton: {
    backgroundColor: VIVA_COLORS.coral,
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderRadius: 24,
  },
  confirmButtonText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '700',
  },
});
