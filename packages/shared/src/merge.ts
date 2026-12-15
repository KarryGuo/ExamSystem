/**
 * 答案合并规则（4.3.4）
 * 服务端按 clientSeq 优先、时间戳兜底的顺序判定是否接受本次写入。
 */

export interface AnswerMutation {
  questionId: string;
  /** 仅更新标记时 value 可省略 */
  value?: unknown;
  clientSeq: number;
  clientUpdatedAt: string;
  clientMutationId: string;
  /** 标记本题（可选，与答案一起保存） */
  flagged?: boolean;
}

export interface ExistingAnswer {
  clientSeq: number;
  clientUpdatedAt: string;
  clientMutationId: string;
  value: unknown;
}

export type MergeDecision = 'accept' | 'duplicate' | 'stale';

/**
 * @param existing 服务端已有答案，未作答时为 null
 * @param incoming 本次上报的变更
 */
export function mergeDecision(existing: ExistingAnswer | null, incoming: AnswerMutation): MergeDecision {
  if (!existing) return 'accept';

  // 同一 mutation 重复上报：幂等成功，不增加 revision
  if (existing.clientMutationId === incoming.clientMutationId) {
    return JSON.stringify(existing.value) === JSON.stringify(incoming.value) ? 'duplicate' : 'stale';
  }

  // 客户端序号单调，优先按序号
  if (incoming.clientSeq < existing.clientSeq) return 'stale';
  if (incoming.clientSeq > existing.clientSeq) return 'accept';

  // 序号相同：按客户端时间戳兜底
  const incomingTs = Date.parse(incoming.clientUpdatedAt);
  const existingTs = Date.parse(existing.clientUpdatedAt);
  if (Number.isFinite(incomingTs) && Number.isFinite(existingTs)) {
    if (incomingTs < existingTs) return 'stale';
    if (incomingTs === existingTs) {
      // 时间戳相同：按 mutationId 字典序稳定决策
      return incoming.clientMutationId > existing.clientMutationId ? 'accept' : 'stale';
    }
  }
  return 'accept';
}

/**
 * 校正客户端时间：超过服务端时间 5 分钟的按服务端时间处理，防止改本地时钟覆盖已保存答案。
 */
export function clampClientTime(clientUpdatedAt: string, serverNow: Date): string {
  const ts = Date.parse(clientUpdatedAt);
  if (!Number.isFinite(ts)) return serverNow.toISOString();
  const max = serverNow.getTime() + 5 * 60 * 1000;
  return new Date(Math.min(ts, max)).toISOString();
}
