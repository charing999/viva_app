import { useState } from 'react';
import { Image, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { HistoryEntry } from '../types/capture';
import { VIVA_COLORS } from '../theme/colors';

const LEVEL_LABEL: Record<number, string> = {
  1: 'L1 · 위치 힌트',
  2: 'L2 · 개념 힌트',
  3: 'L3 · 거의 정답',
};

type Props = {
  entries: HistoryEntry[];
  onBack: () => void;
};

// 로그인 없이 device_id/서버 조회 없이, 이번 앱 실행 동안 App.tsx가 메모리에 쌓아둔
// 기록만 보여준다. 어플을 재가동하면(state가 초기화되면) 이 목록도 함께 사라진다.
export default function HistoryScreen({ entries, onBack }: Props) {
  const [expandedId, setExpandedId] = useState<string | null>(entries[0]?.id ?? null);

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Pressable onPress={onBack} hitSlop={12}>
          <Text style={styles.backText}>‹ 뒤로</Text>
        </Pressable>
        <Text style={styles.title}>지난 학습 기록</Text>
        <View style={{ width: 40 }} />
      </View>

      {entries.length === 0 ? (
        <View style={styles.emptyWrap}>
          <Text style={styles.emptyText}>이번 실행에서 아직 마친 학습이 없어요.</Text>
        </View>
      ) : (
        <ScrollView contentContainerStyle={{ paddingBottom: 24 }}>
          {entries.map((entry) => {
            const expanded = expandedId === entry.id;
            return (
              <Pressable
                key={entry.id}
                style={styles.card}
                onPress={() => setExpandedId(expanded ? null : entry.id)}
              >
                <View style={styles.cardHeader}>
                  <Text style={styles.cardTitle}>
                    {new Date(entry.createdAt).toLocaleString('ko-KR', {
                      month: 'long',
                      day: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </Text>
                  <View style={styles.modeChip}>
                    <Text style={styles.modeChipText}>
                      {entry.mode === 'solution' ? '솔루션 모드' : '힌트 모드'}
                    </Text>
                  </View>
                </View>

                <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.thumbRow}>
                  {entry.capturedSet.problemImages.map((uri, i) => (
                    <Image key={i} source={{ uri }} style={styles.thumb} />
                  ))}
                  <Image source={{ uri: entry.capturedSet.solutionImage }} style={[styles.thumb, styles.thumbSolution]} />
                </ScrollView>
                <Text style={styles.thumbCaption}>문제 사진 {entry.capturedSet.problemImages.length}장 · 손풀이 1장</Text>

                {expanded && (
                  <View style={styles.conversation}>
                    {entry.messages.length === 0 ? (
                      <Text style={styles.emptyConvoText}>대화 기록이 없어요.</Text>
                    ) : (
                      entry.messages.map((msg, idx) =>
                        msg.role === 'student' ? (
                          <View key={idx} style={styles.studentRow}>
                            <View style={styles.studentBubble}>
                              <Text style={styles.studentText}>{msg.text}</Text>
                            </View>
                          </View>
                        ) : (
                          <View key={idx} style={[styles.aiBubble, msg.isUnclear && styles.unclearBubble]}>
                            {msg.hintLevel && <Text style={styles.aiLevel}>{LEVEL_LABEL[msg.hintLevel]}</Text>}
                            <Text style={styles.aiText}>{msg.text}</Text>
                          </View>
                        ),
                      )
                    )}
                  </View>
                )}

                <Text style={styles.expandHint}>{expanded ? '탭해서 접기' : '탭해서 풀이 설명 전체 보기'}</Text>
              </Pressable>
            );
          })}
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: VIVA_COLORS.background,
    paddingTop: 60,
    paddingHorizontal: 20,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 16,
  },
  backText: {
    fontSize: 15,
    color: VIVA_COLORS.coral,
    fontWeight: '600',
    width: 48,
  },
  title: {
    fontSize: 17,
    fontWeight: '700',
    color: VIVA_COLORS.textDark,
  },
  emptyWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyText: {
    fontSize: 14,
    color: '#888',
  },
  card: {
    backgroundColor: '#fff',
    borderRadius: 16,
    padding: 16,
    marginBottom: 14,
    borderWidth: 1,
    borderColor: '#F1E4D8',
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  cardTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: VIVA_COLORS.textDark,
  },
  modeChip: {
    backgroundColor: '#FFE7DE',
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  modeChipText: {
    fontSize: 11,
    fontWeight: '700',
    color: VIVA_COLORS.coral,
  },
  thumbRow: {
    marginBottom: 6,
  },
  thumb: {
    width: 72,
    height: 72,
    borderRadius: 10,
    marginRight: 8,
    backgroundColor: '#E5E7EB',
  },
  thumbSolution: {
    borderWidth: 2,
    borderColor: VIVA_COLORS.coral,
  },
  thumbCaption: {
    fontSize: 12,
    color: '#999',
    marginBottom: 4,
  },
  expandHint: {
    fontSize: 12,
    color: VIVA_COLORS.coral,
    marginTop: 6,
    fontWeight: '600',
  },
  conversation: {
    marginTop: 10,
    gap: 8,
  },
  emptyConvoText: {
    fontSize: 13,
    color: '#999',
  },
  studentRow: {
    alignItems: 'flex-end',
  },
  studentBubble: {
    backgroundColor: VIVA_COLORS.coral,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 8,
    maxWidth: '85%',
  },
  studentText: {
    fontSize: 13,
    lineHeight: 19,
    color: '#fff',
  },
  aiBubble: {
    backgroundColor: '#fff',
    borderRadius: 12,
    padding: 12,
  },
  unclearBubble: {
    backgroundColor: '#FFF6E5',
  },
  aiLevel: {
    fontSize: 11,
    color: '#999',
    marginBottom: 3,
    fontWeight: '600',
  },
  aiText: {
    fontSize: 13,
    lineHeight: 19,
    color: '#222',
  },
});
