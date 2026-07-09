import { useState } from 'react';
import { StatusBar } from 'expo-status-bar';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import CaptureScreen from './src/screens/CaptureScreen';
import DiagnosisScreen from './src/screens/DiagnosisScreen';
import ModeSelectScreen from './src/screens/ModeSelectScreen';
import HistoryScreen from './src/screens/HistoryScreen';
import type { CapturedSet, HistoryEntry, LearningMode } from './src/types/capture';
import type { ChatMessage, HintTurn } from './src/types/diagnosis';
import { submitCapturedSet, type SubmitProgress } from './src/lib/attempts';
import Mascot from './src/components/Mascot';
import { VIVA_COLORS } from './src/theme/colors';

type Screen = 'mode-select' | 'capture' | 'analyzing' | 'diagnosis' | 'done' | 'history';

const PROGRESS_LABEL: Record<SubmitProgress, string> = {
  uploading: '사진을 업로드하고 있어요...',
  analyzing: 'AI가 풀이를 분석하고 있어요...',
};

// 촬영(capture) → 분석 대기(analyzing) → 진단/힌트(diagnosis) → 완료(done) 순으로만 진행된다.
// diagnosis에서 capture로 돌아가는 경로는 의도적으로 만들지 않는다 (재촬영 없음).
export default function App() {
  const [screen, setScreen] = useState<Screen>('mode-select');
  const [learningMode, setLearningMode] = useState<LearningMode>('hint');
  const [attemptId, setAttemptId] = useState<string | null>(null);
  const [firstTurn, setFirstTurn] = useState<HintTurn | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<SubmitProgress>('uploading');
  const [lastCapturedSet, setLastCapturedSet] = useState<CapturedSet | null>(null);
  const [firstTurnResolved, setFirstTurnResolved] = useState(false);
  // 로그인 없이 device_id만으로 구분하는 MVP라, 지난 기록도 서버 조회 없이 이번 앱 실행
  // 동안의 메모리 상태로만 쌓아둔다 — 앱을 재가동하면(state가 새로 생성되면) 자동으로 초기화된다.
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [screenBeforeHistory, setScreenBeforeHistory] = useState<Screen>('mode-select');

  const handleModeSelected = (mode: LearningMode) => {
    setLearningMode(mode);
    setScreen('capture');
  };

  const handleCaptured = async (set: CapturedSet) => {
    console.log('[App] handleCaptured 호출됨', set, { learningMode });
    // "촬영 완료"를 누른 즉시 화면을 전환해 멈춘 것처럼 보이지 않게 한다.
    setLastCapturedSet(set);
    setScreen('analyzing');
    setProgress('uploading');
    setError(null);
    try {
      const result = await submitCapturedSet(set, learningMode, setProgress);
      console.log('[App] submitCapturedSet 성공', result);
      setAttemptId(result.attemptId);
      setFirstTurn({ hintLevel: result.analysis.hint_level, hintText: result.analysis.hint_text });
      // 처음부터 정답이었으면(resolved) 힌트 루프를 돌지 않고 진단 화면 진입과 동시에 바로 완료 처리한다.
      setFirstTurnResolved(result.analysis.resolved);
      setScreen('diagnosis');
    } catch (e) {
      console.error('[App] submitCapturedSet 실패', e);
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleRetryAnalysis = () => {
    if (lastCapturedSet) {
      handleCaptured(lastCapturedSet);
    }
  };

  const handleDiagnosisFinished = (messages: ChatMessage[]) => {
    if (attemptId && lastCapturedSet) {
      setHistory((prev) => [
        { id: attemptId, createdAt: Date.now(), mode: learningMode, capturedSet: lastCapturedSet, messages },
        ...prev,
      ]);
    }
    setScreen('done');
  };

  const openHistory = (from: Screen) => {
    setScreenBeforeHistory(from);
    setScreen('history');
  };

  if (screen === 'mode-select') {
    return (
      <>
        <ModeSelectScreen
          onSelect={handleModeSelected}
          historyCount={history.length}
          onViewHistory={() => openHistory('mode-select')}
        />
        <StatusBar style="dark" />
      </>
    );
  }

  if (screen === 'history') {
    return (
      <>
        <HistoryScreen entries={history} onBack={() => setScreen(screenBeforeHistory)} />
        <StatusBar style="dark" />
      </>
    );
  }

  if (screen === 'capture') {
    return (
      <>
        <CaptureScreen onCaptured={handleCaptured} />
        <StatusBar style="light" />
      </>
    );
  }

  if (screen === 'analyzing') {
    return (
      <View style={styles.container}>
        {error ? (
          <>
            <Text style={styles.errorText}>{error}</Text>
            <Text style={styles.retryHint}>네트워크 상태를 확인한 뒤 다시 시도해주세요.</Text>
            <Pressable style={styles.retryButton} onPress={handleRetryAnalysis}>
              <Text style={styles.retryButtonText}>다시 시도</Text>
            </Pressable>
          </>
        ) : (
          <>
            <ActivityIndicator size="large" color={VIVA_COLORS.coral} />
            <Text style={styles.title}>{PROGRESS_LABEL[progress]}</Text>
            <View style={styles.progressSteps}>
              <Text style={[styles.stepText, progress === 'uploading' && styles.stepTextActive]}>
                ① 업로드
              </Text>
              <Text style={styles.stepArrow}>→</Text>
              <Text style={[styles.stepText, progress === 'analyzing' && styles.stepTextActive]}>
                ② AI 분석
              </Text>
            </View>
          </>
        )}
        <StatusBar style="dark" />
      </View>
    );
  }

  if (screen === 'diagnosis' && attemptId && firstTurn) {
    return (
      <>
        <DiagnosisScreen
          attemptId={attemptId}
          initialTurn={firstTurn}
          initialResolved={firstTurnResolved}
          initialMode={learningMode}
          onFinished={handleDiagnosisFinished}
        />
        <StatusBar style="dark" />
      </>
    );
  }

  return (
    <View style={styles.container}>
      <Mascot state="correct" size={100} />
      <Text style={styles.title}>학습 완료!</Text>
      <Pressable style={styles.retryButton} onPress={() => setScreen('mode-select')}>
        <Text style={styles.retryButtonText}>🏠 홈으로 가기</Text>
      </Pressable>
      <Pressable style={[styles.retryButton, styles.secondaryButton]} onPress={() => openHistory('done')}>
        <Text style={[styles.retryButtonText, styles.secondaryButtonText]}>지난 학습 기록 보기</Text>
      </Pressable>
      <StatusBar style="dark" />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: VIVA_COLORS.background,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    padding: 24,
  },
  title: {
    fontSize: 18,
    fontWeight: '600',
    marginBottom: 8,
    color: VIVA_COLORS.textDark,
  },
  errorText: {
    fontSize: 16,
    color: '#C0392B',
    textAlign: 'center',
    fontWeight: '600',
  },
  retryHint: {
    fontSize: 14,
    color: '#8A7A6E',
    textAlign: 'center',
  },
  progressSteps: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 8,
  },
  stepText: {
    fontSize: 13,
    color: '#D8C6B8',
    fontWeight: '600',
  },
  stepTextActive: {
    color: VIVA_COLORS.coral,
  },
  stepArrow: {
    fontSize: 13,
    color: '#D8C6B8',
  },
  retryButton: {
    backgroundColor: VIVA_COLORS.coral,
    paddingHorizontal: 24,
    paddingVertical: 12,
    borderRadius: 8,
    marginTop: 8,
  },
  retryButtonText: {
    color: '#fff',
    fontWeight: '700',
    fontSize: 15,
  },
  secondaryButton: {
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: '#EAD9C8',
  },
  secondaryButtonText: {
    color: VIVA_COLORS.textDark,
  },
});
