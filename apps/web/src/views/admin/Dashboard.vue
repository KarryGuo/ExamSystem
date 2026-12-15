<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { errorMessage, formatDay, request } from '../../lib/api';

interface Dashboard {
  range: { from: string; to: string };
  examCount: number;
  participantCount: number;
  absentRate: number;
  averageTrend: Array<{ examId: string; title: string; date: string; average: number; participants: number }>;
  behaviorEvents: { total: number; byType: Array<{ type: string; count: number }> };
  alerts: number;
  aiDiffRate: number;
  reviewCompletion: number;
  sampling: { batches: number; samples: number; adjusted: number };
  capacity: { designPeak: number; onlineNow: number };
  metricNotes: string[];
}

const data = ref<Dashboard | null>(null);
const loading = ref(true);
const error = ref('');
const from = ref('');
const to = ref('');

function defaultRange() {
  const end = new Date();
  const start = new Date(end.getTime() - 365 * 24 * 3600 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  const fmt = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  from.value = fmt(start);
  to.value = fmt(end);
}

async function load() {
  loading.value = true;
  error.value = '';
  try {
    data.value = await request<Dashboard>('/admin/dashboard', {
      query: { from: from.value || undefined, to: to.value || undefined },
    });
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  defaultRange();
  load();
});

const eventLabel: Record<string, string> = {
  page_hidden: '页面进入后台',
  switch_tab: '切换标签页',
  fullscreen_exit: '退出全屏',
  paste: '粘贴',
};
const maxTrend = computed(() => Math.max(1, ...(data.value?.averageTrend ?? []).map((t) => t.average)));
const eventTotal = computed(() => (data.value?.behaviorEvents.byType ?? []).reduce((a, e) => a + e.count, 0));
</script>

<template>
  <div class="app-page">
    <div class="page-head">
      <div>
        <div class="eyebrow">A1 · OVERVIEW</div>
        <h1 class="h1">全局看板</h1>
        <p class="sub">
          校级视角的考试、参考、行为记录与复核完成度。看板不展示学生答案正文，下钻仅到成绩与异常次数。
        </p>
      </div>
      <div class="actions">
        <input v-model="from" type="date" class="input is-sm" style="width: 140px" />
        <span class="hint">至</span>
        <input v-model="to" type="date" class="input is-sm" style="width: 140px" />
        <button class="btn" @click="load">查询</button>
      </div>
    </div>

    <div v-if="error" class="banner banner--bad">{{ error }}</div>

    <div v-if="loading" class="grid g-4">
      <div v-for="i in 4" :key="i" class="panel"><div class="panel__bd"><div class="skeleton" /></div></div>
    </div>
    <template v-else-if="data">
      <div class="grid g-4">
        <div class="stat-card is-dark"><span class="k">考试场次</span><span class="v">{{ data.examCount }}</span><span class="d">{{ formatDay(data.range.from) }} — {{ formatDay(data.range.to) }}</span></div>
        <div class="stat-card"><span class="k">参考人次</span><span class="v">{{ data.participantCount }}</span><span class="d">以已交卷答卷计</span></div>
        <div class="stat-card"><span class="k">缺考率</span><span class="v">{{ data.absentRate }}<small>%</small></span></div>
        <div class="stat-card"><span class="k">异常告警</span><span class="v">{{ data.alerts }}</span><span class="d">切屏 / 设备冲突</span></div>
      </div>

      <div class="grid g-4">
        <div class="stat-card"><span class="k">AI 差异率</span><span class="v">{{ data.aiDiffRate }}<small>%</small></span><span class="d">教师分与 AI 建议差异占比</span></div>
        <div class="stat-card"><span class="k">复核完成度</span><span class="v">{{ data.reviewCompletion }}<small>%</small></span></div>
        <div class="stat-card"><span class="k">抽查批次</span><span class="v">{{ data.sampling.batches }}</span><span class="d">{{ data.sampling.samples }} 份样本 · 调整 {{ data.sampling.adjusted }}</span></div>
        <div class="stat-card"><span class="k">在线作答</span><span class="v">{{ data.capacity.onlineNow }}</span><span class="d">设计峰值 {{ data.capacity.designPeak }} 人 / 场</span></div>
      </div>

      <div class="split">
        <section class="panel">
          <div class="panel__hd"><h3>平均分趋势</h3><span class="hint">最近 {{ data.averageTrend.length }} 场已发布成绩</span></div>
          <div class="panel__bd">
            <div v-if="data.averageTrend.length === 0" class="empty">区间内暂无已发布成绩</div>
            <div v-else class="trend">
              <div v-for="t in data.averageTrend" :key="t.examId" class="trend-col">
                <span class="trend-val mono">{{ t.average }}</span>
                <div class="trend-bar"><i :style="{ height: `${(t.average / maxTrend) * 100}%` }" /></div>
                <span class="trend-label">{{ t.title }}</span>
                <span class="trend-sub mono">{{ formatDay(t.date) }}</span>
              </div>
            </div>
          </div>
        </section>

        <section class="panel">
          <div class="panel__hd"><h3>行为记录构成</h3><span class="hint">{{ data.behaviorEvents.total }} 条</span></div>
          <div class="panel__bd stack">
            <div v-if="data.behaviorEvents.byType.length === 0" class="empty">区间内暂无行为记录</div>
            <div v-for="e in data.behaviorEvents.byType" :key="e.type">
              <div class="row between small">
                <span>{{ eventLabel[e.type] ?? e.type }}</span>
                <span class="mono">{{ e.count }}</span>
              </div>
              <div class="progress mt-8"><i :style="{ width: `${eventTotal ? (e.count / eventTotal) * 100 : 0}%` }" /></div>
            </div>
          </div>
        </section>
      </div>

      <section class="panel">
        <div class="panel__hd"><h3>指标口径</h3></div>
        <div class="panel__bd">
          <ul class="notes">
            <li v-for="(n, i) in data.metricNotes" :key="i">{{ n }}</li>
          </ul>
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped>
.trend{ display:flex; align-items:flex-end; gap:12px; height:200px; padding-top:10px; overflow-x:auto; }
.trend-col{ flex:1 0 64px; display:flex; flex-direction:column; align-items:center; justify-content:flex-end; gap:5px; height:100%; }
.trend-bar{ width:100%; max-width:56px; height:130px; background:var(--bg-3); display:flex; align-items:flex-end; }
.trend-bar i{ display:block; width:100%; background:var(--navy-700); }
.trend-val{ font-size:10.5px; color:var(--fg-2); }
.trend-label{ font-size:9.5px; color:var(--fg-2); text-align:center; max-width:72px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.trend-sub{ font-size:8.5px; color:var(--fg-3); }
.notes{ margin:0; padding-left:18px; font-size:12px; color:var(--fg-2); line-height:1.9; }
</style>
