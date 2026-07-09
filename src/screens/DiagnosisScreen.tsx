import { useCallback, useEffect, useRef, useState } from 'react';
import { AudioModule, RecordingPresets, useAudioRecorder } from 'expo-audio';
import * as Speech from 'expo-speech';
import { Animated, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { ChatMessage, HintLevel, HintTurn } from '../types/diagnosis';
import type { LearningMode } from '../types/capture';
import { submitStudentAudio } from '../lib/nextHint';
import { supabase } from '../lib/supabase';
import Mascot, { type MascotState } from '../components/Mascot';
import { VIVA_COLORS } from '../theme/colors';

// TTS 옵션 2(현재): expo-speech — 안드로이드/iOS에 이미 설치된 시스템 TTS 엔진을 그대로 사용.
// 완전 무료, 서버 호출 없음(Edge Function `/speak` 미사용), 오프라인 동작.
// 다음 단계(옵션 3): GPT-SoVITS로 애니 캐릭터 목소리 클로닝 — 별도 서버 필요해서 보류 중.
// 자세한 내용은 /viva_mvp/TTS_DECISION.md 참고.

const LEVEL_LABEL: Record<HintLevel, string> = {
  1: 'L1 · 위치 힌트',
  2: 'L2 · 개념 힌트',
  3: 'L3 · 거의 정답',
};

// 서버 프롬프트에 "LaTeX 쓰지 말라"는 지시를 넣어뒀지만, 프롬프트 지시만으로는 100% 보장되지 않는다
// (next-hint의 resolved 확인 턴과 같은 이유). 그래서 화면 표시·음성 재생 직전에 클라이언트에서도
// 한 번 더 걸러내는 안전망을 둔다 — 흔한 LaTeX 패턴만 자연스러운 한글 표현으로 치환한다.
function sanitizeMathText(text: string): string {
  return text
    .replace(/\\sqrt\{([^}]*)\}/g, '$1의 제곱근')
    .replace(/\\frac\{([^}]*)\}\{([^}]*)\}/g, '$2분의 $1')
    .replace(/\\left|\\right/g, '')
    .replace(/[${}]/g, '')
    .replace(/\\/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

type Props = {
  attemptId: string;
  initialTurn: HintTurn;
  initialResolved?: boolean; // true면 촬영 직후 진단에서 이미 정답으로 판정된 경우 — 힌트 루프 없이 바로 종료
  initialMode: LearningMode;
  onFinished: (messages: ChatMessage[]) => void;
};

type Phase = 'playing_hint' | 'idle' | 'recording' | 'processing' | 'error';

// 이 화면은 촬영 화면으로 돌아가는 경로를 갖지 않는다 (재촬영 없음).
// 학생과의 모든 상호작용은 음성 녹음 → Edge Function `/next-hint` 호출 → 다음 힌트 음성 재생으로만 이루어진다.
// hint_level 계산은 서버(/next-hint)가 하고, 이 화면은 서버 응답을 그대로 반영만 한다.
// 학생이 L1이든 L2든 스스로 깨달으면(resolved) 레벨을 억지로 올리지 않고 그 자리에서 종료한다.
export default function DiagnosisScreen({ attemptId, initialTurn, initialResolved, initialMode, onFinished }: Props) {
  const [hintLevel, setHintLevel] = useState<HintLevel>(initialTurn.hintLevel);
  const [messages, setMessages] = useState<ChatMessage[]>([
    { role: 'ai', text: sanitizeMathText(initialTurn.hintText), hintLevel: initialTurn.hintLevel },
  ]);
  const [phase, setPhase] = useState<Phase>('playing_hint');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [micPermissionGranted, setMicPermissionGranted] = useState<boolean | null>(null);
  const [resolvedEarly, setResolvedEarly] = useState(!!initialResolved);
  const [mode, setMode] = useState<LearningMode>(initialMode);
  const [modeUpdating, setModeUpdating] = useState(false);
  const toggleAnim = useRef(new Animated.Value(initialMode === 'solution' ? 1 : 0)).current;
  const audioRecorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
  const scrollRef = useRef<ScrollView>(null);

  const sessionEnded = resolvedEarly || hintLevel === 3;

  // 언제든 힌트↔솔루션 모드를 바꿀 수 있게 한다. next-hint Edge Function은 매 턴 attempts.mode를
  // 그대로 읽어서 프롬프트 지침을 바꾸므로, 여기서는 DB의 mode 컬럼만 갱신하면 다음 힌트부터
  // 바로 반영된다 (클라이언트가 매 요청에 mode를 실어 보내는 구조가 아니라서 이 방식이 가장 단순함).
  const handleToggleMode = useCallback(async () => {
    if (sessionEnded) return; // 세션이 끝난 뒤에는 토글 의미 없음
    const nextMode: LearningMode = mode === 'hint' ? 'solution' : 'hint';
    setMode(nextMode);
    Animated.timing(toggleAnim, {
      toValue: nextMode === 'solution' ? 1 : 0,
      duration: 180,
      useNativeDriver: false,
    }).start();
    setModeUpdating(true);
    try {
      const { error } = await supabase.from('attempts').update({ mode: nextMode }).eq('id', attemptId);
      if (error) throw error;
    } catch (e) {
      console.warn('모드 전환 저장 실패:', e);
    } finally {
      setModeUpdating(false);
    }
  }, [attemptId, mode, sessionEnded, toggleAnim]);

  // 새 말풍선(AI든 학생이든)이 추가될 때마다 최신 내용이 보이도록 맨 아래로 스크롤한다.
  useEffect(() => {
    const timer = setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 80);
    return () => clearTimeout(timer);
  }, [messages.length]);

  useEffect(() => {
    (async () => {
      const status = await AudioModule.requestRecordingPermissionsAsync();
      setMicPermissionGranted(status.granted);
      await AudioModule.setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
    })();
  }, []);

  const playHintAudio = useCallback((hintText: string) => {
    Speech.stop(); // 이전에 재생 중이던 음성이 있으면 정리
    setPhase('playing_hint');
    Speech.speak(sanitizeMathText(hintText), {
      language: 'ko-KR',
      pitch: 1.0,
      rate: 0.95,
      onDone: () => setPhase((prev) => (prev === 'playing_hint' ? 'idle' : prev)),
      onStopped: () => setPhase((prev) => (prev === 'playing_hint' ? 'idle' : prev)),
      onError: (e) => {
        // TTS 실패해도 학습 흐름은 막지 않는다 — 텍스트는 이미 화면에 표시되어 있음
        console.warn('TTS 재생 실패:', e);
        setPhase('idle');
      },
    });
  }, []);

  // 새 AI 힌트가 추가될 때마다 자동 음성 재생 (초기 진입 시 initialResolved면 굳이 다시 틀 필요는
  // 없지만, 학생이 처음 화면을 볼 때 축하 메시지를 들려주는 게 자연스러워 그대로 둔다).
  useEffect(() => {
    const last = messages[messages.length - 1];
    if (last?.role === 'ai') {
      playHintAudio(last.text);
    }
    return () => {
      Speech.stop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages.length]);

  const handleReplay = () => {
    const lastAi = [...messages].reverse().find((m) => m.role === 'ai');
    if (lastAi) playHintAudio(lastAi.text);
  };

  const startRecording = async () => {
    if (!micPermissionGranted || modeUpdating) return; // 토글 직후 DB 반영 전에 다음 턴이 나가는 경합 방지
    setErrorMessage(null);
    await audioRecorder.prepareToRecordAsync();
    audioRecorder.record();
    setPhase('recording');
  };

  const stopRecordingAndSubmit = async () => {
    setPhase('processing');
    await audioRecorder.stop();
    const audioUri = audioRecorder.uri;

    if (!audioUri) {
      setPhase('idle');
      return;
    }

    try {
      const result = await submitStudentAudio({ attemptId, localAudioUri: audioUri });

      // 학생이 실제로 한 말이 있으면(오디오가 너무 작아서 즉시 걸러진 경우는 transcript가 없다)
      // 대화하는 것처럼 보이도록 학생 말풍선을 먼저 추가한다. 지연시간에 영향 없음 — 이미 받은
      // 응답 안의 텍스트 필드를 화면에 얹기만 하는 것이라 추가 호출이 없다.
      const newMessages: ChatMessage[] = [];
      if (result.student_transcript) {
        newMessages.push({ role: 'student', text: result.student_transcript });
      }

      if (result.student_state === 'unclear') {
        newMessages.push({ role: 'ai', text: sanitizeMathText(result.hint_text), isUnclear: true });
        setMessages((prev) => [...prev, ...newMessages]);
        setPhase('idle');
        return; // 레벨/카운트 변경 없음
      }

      newMessages.push({ role: 'ai', text: sanitizeMathText(result.hint_text), hintLevel: result.hint_level });
      setMessages((prev) => [...prev, ...newMessages]);
      setHintLevel(result.hint_level);

      if (result.resolved) {
        // 학생이 스스로 깨달음 — 레벨을 올리지 않고 즉시 종료 (L1/L2 모두 해당 가능)
        setResolvedEarly(true);
      }
    } catch (e) {
      setErrorMessage(e instanceof Error ? e.message : String(e));
      setPhase('error');
    }
  };

  const thumbLeft = toggleAnim.interpolate({ inputRange: [0, 1], outputRange: [4, 84] });
  const trackColor = toggleAnim.interpolate({
    inputRange: [0, 1],
    outputRange: ['#C9CCD1', VIVA_COLORS.yellow],
  });

  // VIVA_UI_디자인_컨셉.pdf 4.3 "중앙 캐릭터: 현재 상태에 맞는 표정" 매핑.
  // phase(recording/processing)·resolvedEarly 순으로 우선순위를 둔다 — 정답 판정이 가장 눈에 띄어야 함.
  const mascotState: MascotState = resolvedEarly
    ? 'correct'
    : phase === 'recording'
      ? 'listening'
      : phase === 'processing'
        ? 'thinking'
        : 'calm';

  return (
    <View style={styles.container}>
      <Pressable
        onPress={handleToggleMode}
        disabled={sessionEnded || modeUpdating}
        style={[styles.modeToggleWrap, sessionEnded && styles.modeToggleWrapDisabled]}
      >
        <Animated.View style={[styles.modeTrack, { backgroundColor: trackColor }]}>
          {/* 썸(원)이 없는 쪽에만 현재 모드 이름을 보여준다 — 예시 이미지처럼 한 번에 하나만 보이게. */}
          <Text
            style={[
              styles.modeTrackLabel,
              styles.modeTrackLabelActive,
              mode === 'hint' ? styles.modeTrackLabelRight : styles.modeTrackLabelLeft,
            ]}
          >
            {mode === 'hint' ? '힌트' : '솔루션'}
          </Text>
          <Animated.View style={[styles.modeThumb, { left: thumbLeft }]}>
            <Text style={styles.modeThumbIcon}>{mode === 'solution' ? '✓' : '✕'}</Text>
          </Animated.View>
        </Animated.View>
      </Pressable>

      <View style={styles.mascotRow}>
        <Mascot state={mascotState} size={92} />
      </View>

      <View style={styles.levelRow}>
        {([1, 2, 3] as HintLevel[]).map((lvl) => (
          <View
            key={lvl}
            style={[styles.levelPill, lvl <= hintLevel && !resolvedEarly && styles.levelPillActive]}
          />
        ))}
        <Text style={styles.levelBadgeText}>
          {resolvedEarly ? '해결 완료!' : LEVEL_LABEL[hintLevel]}
        </Text>
      </View>

      <ScrollView
        ref={scrollRef}
        style={styles.turnList}
        contentContainerStyle={{ paddingBottom: 12 }}
        onContentSizeChange={() => scrollRef.current?.scrollToEnd({ animated: true })}
      >
        {messages.map((msg, idx) =>
          msg.role === 'student' ? (
            <View key={idx} style={styles.studentBubbleRow}>
              <View style={styles.studentBubble}>
                <Text style={styles.studentText}>{msg.text}</Text>
              </View>
            </View>
          ) : (
            <View key={idx} style={[styles.turnBubble, msg.isUnclear && styles.unclearBubble]}>
              {msg.hintLevel && <Text style={styles.turnLevel}>{LEVEL_LABEL[msg.hintLevel]}</Text>}
              <Text style={styles.hintText}>{msg.text}</Text>
            </View>
          ),
        )}
      </ScrollView>

      <Pressable style={styles.voiceButton} onPress={handleReplay}>
        <Text style={styles.voiceButtonText}>
          {phase === 'playing_hint' ? '🔊 재생 중...' : '🔊 다시 듣기'}
        </Text>
      </Pressable>

      <View style={styles.actions}>
        {micPermissionGranted === false && (
          <Text style={styles.permissionWarning}>
            마이크 권한이 필요해요. 설정에서 허용해주세요.
          </Text>
        )}
        {errorMessage && <Text style={styles.permissionWarning}>{errorMessage}</Text>}

        {sessionEnded ? (
          <Pressable style={styles.primaryButton} onPress={() => onFinished(messages)}>
            <Text style={styles.primaryButtonText}>학습 마치기</Text>
          </Pressable>
        ) : phase === 'recording' ? (
          <Pressable style={styles.recordingButton} onPress={stopRecordingAndSubmit}>
            <Text style={styles.recordingButtonText}>● 말하는 중 (눌러서 종료)</Text>
          </Pressable>
        ) : phase === 'processing' ? (
          <View style={styles.processingButton}>
            <Text style={styles.processingButtonText}>듣고 있어요...</Text>
          </View>
        ) : (
          <Pressable
            style={styles.primaryButton}
            onPress={startRecording}
            disabled={micPermissionGranted !== true || modeUpdating}
          >
            <Text style={styles.primaryButtonText}>
              {modeUpdating ? '모드 전환 중...' : '🎤 말하기'}
            </Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: VIVA_COLORS.background,
    padding: 24,
    paddingTop: 72,
  },
  mascotRow: {
    alignItems: 'center',
    marginBottom: 14,
  },
  levelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'center',
    gap: 6,
    marginBottom: 16,
  },
  levelPill: {
    width: 20,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#EAD9C8',
  },
  levelPillActive: {
    backgroundColor: VIVA_COLORS.coral,
  },
  modeToggleWrap: {
    alignSelf: 'flex-start',
    marginBottom: 14,
  },
  modeToggleWrapDisabled: {
    opacity: 0.5,
  },
  modeTrack: {
    width: 140,
    height: 40,
    borderRadius: 20,
    justifyContent: 'center',
  },
  modeTrackLabel: {
    position: 'absolute',
    fontSize: 12,
    fontWeight: '700',
    color: '#8A8F98',
  },
  modeTrackLabelActive: {
    color: '#fff',
  },
  modeTrackLabelLeft: {
    left: 14,
  },
  modeTrackLabelRight: {
    right: 12,
  },
  modeThumb: {
    position: 'absolute',
    top: 4,
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: '#fff',
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 1 },
    elevation: 2,
  },
  modeThumbIcon: {
    fontSize: 15,
    fontWeight: '700',
    color: '#555',
  },
  levelBadgeText: {
    color: VIVA_COLORS.textDark,
    fontWeight: '700',
    fontSize: 13,
    marginLeft: 4,
  },
  turnList: {
    flex: 1,
    marginBottom: 12,
  },
  turnBubble: {
    backgroundColor: '#fff',
    borderRadius: 12,
    padding: 14,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: '#F1E4D8',
  },
  unclearBubble: {
    backgroundColor: '#FFF6E5',
  },
  studentBubbleRow: {
    alignItems: 'flex-end',
    marginBottom: 10,
  },
  studentBubble: {
    backgroundColor: VIVA_COLORS.coral,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    maxWidth: '85%',
  },
  studentText: {
    fontSize: 15,
    lineHeight: 22,
    color: '#fff',
  },
  turnLevel: {
    fontSize: 12,
    color: '#B08968',
    marginBottom: 4,
    fontWeight: '600',
  },
  hintText: {
    fontSize: 16,
    lineHeight: 24,
    color: VIVA_COLORS.textDark,
  },
  voiceButton: {
    alignSelf: 'flex-start',
    paddingVertical: 8,
    paddingHorizontal: 14,
    backgroundColor: '#F3F3F5',
    borderRadius: 20,
    marginBottom: 20,
  },
  voiceButtonText: {
    fontSize: 14,
    color: '#333',
  },
  actions: {
    gap: 12,
  },
  permissionWarning: {
    color: '#C0392B',
    fontSize: 13,
    textAlign: 'center',
    marginBottom: 4,
  },
  primaryButton: {
    backgroundColor: VIVA_COLORS.coral,
    paddingVertical: 16,
    borderRadius: 12,
    alignItems: 'center',
  },
  primaryButtonText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '700',
  },
  recordingButton: {
    backgroundColor: VIVA_COLORS.teal,
    paddingVertical: 16,
    borderRadius: 12,
    alignItems: 'center',
  },
  recordingButtonText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '700',
  },
  processingButton: {
    backgroundColor: '#ddd',
    paddingVertical: 16,
    borderRadius: 12,
    alignItems: 'center',
  },
  processingButtonText: {
    color: '#555',
    fontSize: 16,
    fontWeight: '700',
  },
});
