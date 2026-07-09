import { StyleSheet, Text, View, Pressable } from 'react-native';
import type { LearningMode } from '../types/capture';
import Mascot from '../components/Mascot';
import { VIVA_COLORS } from '../theme/colors';

type Props = {
  onSelect: (mode: LearningMode) => void;
  historyCount?: number;
  onViewHistory?: () => void;
};

// 촬영 전에 한 번 고르는 화면. 이후 이 attempt의 hint_text 생성 방식 전체가 이 선택을 따른다
// (analyze/next-hint가 attempts.mode를 기준으로 프롬프트 지침을 바꾼다).
// VIVA_UI_디자인_컨셉.pdf 4.1: 힌트 카드=코랄 배경+평온 표정 미니 아이콘, 솔루션 카드=옐로 계열
// 미니 아이콘(정답 표정 예고). 두 카드 모두 눌렀을 때만 굵은 테두리로 강조한다(별도 선택 상태 없이
// 바로 다음 화면으로 넘어가는 흐름이라 지속 선택 표시는 두지 않음).
export default function ModeSelectScreen({ onSelect, historyCount = 0, onViewHistory }: Props) {
  return (
    <View style={styles.container}>
      {historyCount > 0 && onViewHistory && (
        <Pressable style={styles.historyButton} onPress={onViewHistory}>
          <Text style={styles.historyButtonText}>지난 학습 기록 ({historyCount})</Text>
        </Pressable>
      )}
      <Text style={styles.title}>어떻게 도와줄까?</Text>
      <Text style={styles.subtitle}>문제를 촬영하기 전에 학습 방식을 골라주세요.</Text>

      <Pressable
        style={({ pressed }) => [styles.card, styles.cardHint, pressed && styles.cardHintPressed]}
        onPress={() => onSelect('hint')}
      >
        <Mascot state="calm" size={52} />
        <View style={styles.cardTextWrap}>
          <Text style={styles.cardTitle}>힌트 모드</Text>
          <Text style={styles.cardBody}>
            정답을 바로 알려주지 않아요. 막힌 부분을 스스로 찾도록 단계별 힌트만 줘요.
          </Text>
        </View>
      </Pressable>

      <Pressable
        style={({ pressed }) => [styles.card, styles.cardSolution, pressed && styles.cardSolutionPressed]}
        onPress={() => onSelect('solution')}
      >
        <Mascot state="correct" size={52} />
        <View style={styles.cardTextWrap}>
          <Text style={styles.cardTitle}>솔루션 모드</Text>
          <Text style={styles.cardBody}>
            필요하면 정답과 전체 풀이 과정을 바로 알려줘요. 시간이 없거나 답만 빨리 확인하고 싶을 때 좋아요.
          </Text>
        </View>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: VIVA_COLORS.background,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    gap: 16,
  },
  title: {
    fontSize: 22,
    fontWeight: '700',
    marginBottom: 4,
    color: VIVA_COLORS.textDark,
  },
  subtitle: {
    fontSize: 14,
    color: '#8A7A6E',
    marginBottom: 16,
    textAlign: 'center',
  },
  card: {
    width: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    borderRadius: 16,
    padding: 18,
    borderWidth: 2,
    borderColor: 'transparent',
  },
  cardHint: {
    backgroundColor: '#FFE7DE',
  },
  cardHintPressed: {
    borderColor: VIVA_COLORS.coral,
  },
  cardSolution: {
    backgroundColor: '#FFF3D6',
  },
  cardSolutionPressed: {
    borderColor: VIVA_COLORS.yellow,
  },
  cardTextWrap: {
    flex: 1,
    gap: 6,
  },
  cardTitle: {
    fontSize: 17,
    fontWeight: '700',
    color: VIVA_COLORS.textDark,
  },
  cardBody: {
    fontSize: 14,
    color: '#6B5A4E',
    lineHeight: 20,
  },
  historyButton: {
    position: 'absolute',
    top: 56,
    alignSelf: 'center',
    backgroundColor: '#fff',
    borderRadius: 20,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  historyButtonText: {
    fontSize: 13,
    fontWeight: '600',
    color: VIVA_COLORS.textDark,
  },
});
