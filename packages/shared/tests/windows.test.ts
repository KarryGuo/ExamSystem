import { describe, expect, it } from 'vitest';
import { computeWindowSpec, computeWindowState, computeWindows, canSubmit } from '../src/windows.js';

describe('交卷窗口（R-13 / R-14）', () => {
  it('90 分钟场次：禁止交卷 30 分钟，停留交卷 15 分钟', () => {
    const spec = computeWindowSpec(90);
    expect(spec.banSec).toBe(30 * 60);
    expect(spec.staySec).toBe(15 * 60);
    expect(spec.scaled).toBe(false);

    const locked = computeWindowState(10 * 60, 80 * 60, spec);
    expect(locked.phase).toBe('locked');
    expect(canSubmit(locked)).toBe(false);

    const open = computeWindowState(40 * 60, 50 * 60, spec);
    expect(open.phase).toBe('open');
    expect(canSubmit(open)).toBe(true);

    const stay = computeWindowState(80 * 60, 10 * 60, spec);
    expect(stay.phase).toBe('stay');
    expect(canSubmit(stay)).toBe(true);

    expect(computeWindowState(90 * 60, 0, spec).phase).toBe('overdue');
  });

  it('短场次按时长折算（30 分钟 → 10 分钟）', () => {
    const spec = computeWindowSpec(30);
    expect(spec.banSec).toBe(600);
    expect(spec.staySec).toBe(600);
    expect(spec.scaled).toBe(true);
    expect(computeWindowState(9 * 60, 21 * 60, spec).phase).toBe('locked');
    expect(computeWindowState(11 * 60, 19 * 60, spec).phase).toBe('open');
    expect(computeWindowState(25 * 60, 5 * 60, spec).phase).toBe('stay');
  });

  it('45 分钟边界：按时长折算并标记 scaled', () => {
    const spec = computeWindowSpec(45);
    expect(spec.scaled).toBe(true);
    expect(spec.banSec).toBe(15 * 60);
    expect(spec.staySec).toBe(15 * 60);
  });

  it('绝对窗口：交卷窗口、停留窗口与强制收卷时间', () => {
    const start = '2026-12-15T01:00:00.000Z';
    const w = computeWindows(start, 90, '2026-12-15T02:10:00.000Z');
    expect(w.submitLockedUntil).toBe('2026-12-15T01:30:00.000Z');
    expect(w.stayRequiredFrom).toBe('2026-12-15T02:15:00.000Z');
    expect(w.forceSubmitAt).toBe('2026-12-15T02:10:00.000Z');
    expect(w.scaled).toBe(false);
  });
});
