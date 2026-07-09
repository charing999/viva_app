import { StyleSheet, Text, View } from 'react-native';
import { VIVA_COLORS } from '../theme/colors';

// VIVA_UI_디자인_컨셉.pdf 3장 "캐릭터 표정 시스템" 구현.
// - 몸통 색은 상태와 무관하게 항상 고정(따뜻한 탄색) — 꿈돌이 패밀리처럼 캐릭터 정체성을 지킨다.
// - 문서의 "표정 색상"(코랄/틸/연한 코랄/옐로) 컬럼은 안테나 별과 머리 테두리 링 악센트로 표현해,
//   본체색은 흔들지 않으면서도 상태를 색으로도 읽을 수 있게 했다.
// - react-native-svg 등 추가 의존성 없이 View/Text만으로 그려서 바로 쓸 수 있게 했다.
export type MascotState = 'calm' | 'listening' | 'thinking' | 'correct';

const ACCENT_BY_STATE: Record<MascotState, string> = {
  calm: VIVA_COLORS.coral,
  listening: VIVA_COLORS.teal,
  thinking: VIVA_COLORS.coralLight,
  correct: VIVA_COLORS.yellow,
};

const FACE_BY_STATE: Record<MascotState, { eyes: string; mouth: string }> = {
  calm: { eyes: '● ●', mouth: '‿' }, // 동그란 눈, 살짝 아래로 굽은 입
  listening: { eyes: '│ │', mouth: '○' }, // 세로로 긴 눈(집중), 작은 원 모양 입
  thinking: { eyes: '– –', mouth: '···' }, // 가늘게 뜬 눈, 점 3개(말줄임) 입
  correct: { eyes: '⌒ ⌒', mouth: '◡' }, // 초승달 모양 눈(웃음), 활짝 웃는 입
};

const STATE_LABEL: Record<MascotState, string> = {
  calm: '평온',
  listening: '듣는 중',
  thinking: '생각 중',
  correct: '정답!',
};

type Props = {
  state: MascotState;
  size?: number;
  showLabel?: boolean;
};

export default function Mascot({ state, size = 120, showLabel = false }: Props) {
  const accent = ACCENT_BY_STATE[state];
  const face = FACE_BY_STATE[state];
  const earSize = size * 0.36;

  return (
    <View style={styles.wrap}>
      <View style={[styles.antennaStick, { height: size * 0.16, backgroundColor: VIVA_COLORS.textDark }]} />
      <Text style={[styles.antennaStar, { fontSize: size * 0.22, color: accent }]}>★</Text>

      <View style={{ width: size, height: size }}>
        <View
          style={[
            styles.ear,
            {
              width: earSize,
              height: earSize,
              borderRadius: earSize / 2,
              left: -earSize * 0.32,
              top: size * 0.06,
            },
          ]}
        />
        <View
          style={[
            styles.ear,
            {
              width: earSize,
              height: earSize,
              borderRadius: earSize / 2,
              right: -earSize * 0.32,
              top: size * 0.06,
            },
          ]}
        />

        <View
          style={[
            styles.head,
            {
              width: size,
              height: size,
              borderRadius: size / 2,
              borderColor: accent,
              borderWidth: Math.max(3, size * 0.035),
            },
          ]}
        >
          <Text style={[styles.eyes, { fontSize: size * 0.15 }]}>{face.eyes}</Text>
          <Text style={[styles.mouth, { fontSize: size * 0.16 }]}>{face.mouth}</Text>
        </View>
      </View>

      {showLabel && <Text style={styles.label}>{STATE_LABEL[state]}</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    alignItems: 'center',
  },
  antennaStick: {
    width: 3,
    borderRadius: 2,
  },
  antennaStar: {
    marginTop: -4,
    marginBottom: 2,
  },
  ear: {
    position: 'absolute',
    backgroundColor: VIVA_COLORS.mascotEarInner,
  },
  head: {
    width: '100%',
    height: '100%',
    backgroundColor: VIVA_COLORS.mascotBody,
    alignItems: 'center',
    justifyContent: 'center',
  },
  eyes: {
    color: VIVA_COLORS.textDark,
    fontWeight: '700',
    letterSpacing: 2,
  },
  mouth: {
    color: VIVA_COLORS.textDark,
    fontWeight: '700',
    marginTop: 2,
  },
  label: {
    marginTop: 8,
    fontSize: 12,
    fontWeight: '700',
    color: VIVA_COLORS.textDark,
  },
});
