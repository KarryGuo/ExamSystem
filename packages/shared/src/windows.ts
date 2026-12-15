/**
 * 交卷窗口计算（R-13 / R-14）
 * 前后端共用同一份纯函数，避免窗口口径不一致。
 *
 * ban  = min(30min, 时长/3)
 * stay = min(15min, 时长/3)
 * 时长 ≤ 45 分钟时按上式折算，并标记 scaled=true。
 */

export interface WindowSpec {
  durationSec: number;
  banSec: number;
  staySec: number;
  /** 是否按时长折算（R-14） */
  scaled: boolean;
}

export type WindowPhase = 'locked' | 'open' | 'stay' | 'overdue';

export interface WindowState {
  phase: WindowPhase;
  remainingSec: number;
  elapsedSec: number;
  spec: WindowSpec;
}

export function computeWindowSpec(durationMin: number): WindowSpec {
  const durationSec = Math.max(0, Math.round(durationMin * 60));
  const banSec = Math.round(Math.min(30 * 60, durationSec / 3));
  const staySec = Math.round(Math.min(15 * 60, durationSec / 3));
  return { durationSec, banSec, staySec, scaled: durationMin <= 45 };
}

/** 依据已用时长与剩余时长判定当前交卷窗口 */
export function computeWindowState(
  elapsedSec: number,
  remainingSec: number,
  spec: WindowSpec,
): WindowState {
  const elapsed = Math.max(0, Math.round(elapsedSec));
  const remaining = Math.round(remainingSec);
  let phase: WindowPhase;
  if (remaining <= 0) phase = 'overdue';
  else if (elapsed < spec.banSec) phase = 'locked';
  else if (remaining <= spec.staySec) phase = 'stay';
  else phase = 'open';
  return { phase, remainingSec: remaining, elapsedSec: elapsed, spec };
}

/** 是否允许手动交卷（服务端以此拦截，不依赖前端置灰） */
export function canSubmit(state: WindowState): boolean {
  return state.phase === 'open' || state.phase === 'stay';
}

/** 计算绝对时间窗口，用于发布页与考前须知展示 */
export function computeWindows(
  startAt: Date | string,
  durationMin: number,
  endAt?: Date | string | null,
) {
  const spec = computeWindowSpec(durationMin);
  const start = new Date(startAt);
  const add = (sec: number) => new Date(start.getTime() + sec * 1000);
  const naturalEnd = add(spec.durationSec);
  const effectiveEnd = endAt ? new Date(Math.min(naturalEnd.getTime(), new Date(endAt).getTime())) : naturalEnd;
  return {
    spec,
    startAt: start.toISOString(),
    submitLockedUntil: add(spec.banSec).toISOString(),
    submitAllowedUntil: add(spec.durationSec - spec.staySec).toISOString(),
    stayRequiredFrom: add(spec.durationSec - spec.staySec).toISOString(),
    naturalEndAt: naturalEnd.toISOString(),
    forceSubmitAt: effectiveEnd.toISOString(),
    scaled: spec.scaled,
  };
}

export function formatDuration(totalSec: number): string {
  const s = Math.max(0, Math.round(totalSec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return [h, m, sec].map((v) => String(v).padStart(2, '0')).join(':');
}
