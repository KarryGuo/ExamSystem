<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{ status: string; label?: string }>();

const MAP: Record<string, { label: string; cls: string }> = {
  draft: { label: '草稿', cls: 'tag--muted' },
  published: { label: '已发布', cls: 'tag--accent' },
  running: { label: '进行中', cls: 'tag--accent' },
  ended: { label: '已结束', cls: 'tag--muted' },
  in_progress: { label: '作答中', cls: 'tag--accent' },
  submitted: { label: '已交卷', cls: 'tag--ok' },
  auto_submitted: { label: '超时交卷', cls: 'tag--warn' },
  forced_submitted: { label: '强制交卷', cls: 'tag--warn' },
  voided: { label: '已作废', cls: 'tag--bad' },
  not_joined: { label: '未入场', cls: 'tag--muted' },
  late_absent: { label: '迟到未入场', cls: 'tag--bad' },
  absent: { label: '缺考', cls: 'tag--warn' },
  makeup_assigned: { label: '已安排补考', cls: 'tag--accent' },
  pending: { label: '待阅卷', cls: 'tag--warn' },
  ai_running: { label: 'AI 处理中', cls: 'tag--accent' },
  ai_suggested: { label: 'AI 已建议', cls: 'tag--accent' },
  manual_required: { label: '需人工', cls: 'tag--warn' },
  diff_pending: { label: '待复核', cls: 'tag--bad' },
  diff_resolved: { label: '已复核', cls: 'tag--ok' },
  final: { label: '已确认', cls: 'tag--ok' },
  confirmed: { label: '已确认', cls: 'tag--ok' },
  reviewed: { label: '已阅完', cls: 'tag--ok' },
  published_result: { label: '已发布', cls: 'tag--ok' },
  pending_review: { label: '待阅卷', cls: 'tag--warn' },
  graded: { label: '已判分', cls: 'tag--ok' },
  requires_review: { label: '待人工', cls: 'tag--warn' },
  processing: { label: '处理中', cls: 'tag--accent' },
  failed: { label: '失败', cls: 'tag--bad' },
  completed: { label: '已完成', cls: 'tag--ok' },
  queued: { label: '排队中', cls: 'tag--muted' },
  succeeded: { label: '已完成', cls: 'tag--ok' },
  running_export: { label: '生成中', cls: 'tag--accent' },
  passed: { label: '通过', cls: 'tag--ok' },
  adjusted: { label: '已调整', cls: 'tag--warn' },
  open: { label: '待处理', cls: 'tag--bad' },
  acknowledged: { label: '已确认', cls: 'tag--warn' },
  resolved: { label: '已处理', cls: 'tag--ok' },
  rejected: { label: '已驳回', cls: 'tag--muted' },
  active: { label: '启用', cls: 'tag--ok' },
  disabled: { label: '停用', cls: 'tag--muted' },
  none: { label: '无需复核', cls: 'tag--muted' },
};

const meta = computed(() => MAP[props.status] ?? { label: props.label ?? props.status, cls: 'tag--muted' });
</script>

<template>
  <span class="tag" :class="meta.cls">{{ label ?? meta.label }}</span>
</template>
