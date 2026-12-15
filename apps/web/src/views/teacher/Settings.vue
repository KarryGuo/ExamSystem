<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { errorMessage, formatDateTime, request } from '../../lib/api';
import { useUiStore } from '../../stores/ui';

interface RiskDefaults {
  autoSubmit: boolean;
  switchThreshold: number;
  diffThreshold: number;
  adminSampleRatio: number;
  lateEntryLimitEnabled: boolean;
  lateEntryLimitMin: number;
  resultVisibility: { showQuestionScores: boolean; showCorrectAnswers: boolean; showAnalysis: boolean };
  updatedAt: string | null;
}

const ui = useUiStore();
const form = ref<RiskDefaults | null>(null);
const loading = ref(true);
const saving = ref(false);
const error = ref('');

async function load() {
  loading.value = true;
  try {
    form.value = await request<RiskDefaults>('/teacher/settings/risk-defaults');
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

onMounted(load);

async function save() {
  if (!form.value) return;
  saving.value = true;
  error.value = '';
  try {
    await request('/teacher/settings/risk-defaults', { method: 'PUT', body: form.value });
    ui.push('默认值已保存，将用于之后发布的考试', 'ok');
    await load();
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="app-page">
    <div class="page-head">
      <div>
        <div class="eyebrow">T8 · RISK DEFAULTS</div>
        <h1 class="h1">风控默认值</h1>
        <p class="sub">
          这里的值作为发布考试时的默认策略，逐场仍可覆盖。迟到入场默认开启，截止为开考后 15 分钟；关闭时允许迟到但不补时。切屏仅记录并提示，达到阈值可自动交卷。
        </p>
      </div>
      <div class="actions">
        <button class="btn" @click="load">刷新</button>
        <button class="btn btn--primary" :disabled="saving || !form" @click="save">{{ saving ? '保存中…' : '保存' }}</button>
      </div>
    </div>

    <div v-if="error" class="banner banner--bad">{{ error }}</div>

    <div v-if="loading" class="panel"><div class="panel__bd"><div class="skeleton" /></div></div>

    <template v-else-if="form">
      <div class="split">
        <section class="panel">
          <div class="panel__hd"><h3>入场与行为</h3><span class="hint">最后更新 {{ formatDateTime(form.updatedAt) }}</span></div>
          <div class="panel__bd">
            <div class="form-grid">
              <div class="field">
                <label>迟到入场限制默认值</label>
                <label class="check"><input v-model="form.lateEntryLimitEnabled" type="checkbox" /><span>默认开启迟到入场限制</span></label>
                <span class="help">开启后超时拒绝入场并记入迟到/缺考名单；关闭时允许迟到，但不补时。</span>
              </div>
              <div class="field">
                <label>迟到入场截止（开考后分钟）</label>
                <input v-model.number="form.lateEntryLimitMin" type="number" min="1" max="60" class="input" :disabled="!form.lateEntryLimitEnabled" />
                <span class="help">默认 15 分钟；被拒考生只能安排补考。</span>
              </div>
              <div class="field">
                <label>切屏告警阈值（次）</label>
                <input v-model.number="form.switchThreshold" type="number" min="2" max="5" class="input" />
                <span class="help">达到阈值时提示监考教师，默认不自动交卷。</span>
              </div>
              <div class="field span-2">
                <label class="check"><input v-model="form.autoSubmit" type="checkbox" /><span>达到切屏阈值后自动交卷</span></label>
                <span class="help">自动交卷会在交卷记录中标记为「超时/风控自动」，并写入审计。</span>
              </div>
            </div>
          </div>
        </section>

        <section class="panel">
          <div class="panel__hd"><h3>阅卷与抽查</h3></div>
          <div class="panel__bd">
            <div class="form-grid">
              <div class="field">
                <label>AI 差异阈值</label>
                <input v-model.number="form.diffThreshold" type="number" min="0.1" max="0.3" step="0.01" class="input" />
                <span class="help">教师分与 AI 建议分差异超过该比例时进入复核队列，未复核不得发布。</span>
              </div>
              <div class="field">
                <label>管理员抽查比例</label>
                <input v-model.number="form.adminSampleRatio" type="number" min="0" max="0.5" step="0.01" class="input" />
                <span class="help">默认 10%，用于发布后抽查；实际抽取在管理端执行。</span>
              </div>
            </div>
          </div>
        </section>
      </div>

      <section class="panel">
        <div class="panel__hd"><h3>默认成绩可见范围</h3><span class="hint">发布考试成绩页的默认设置</span></div>
        <div class="panel__bd stack">
          <label class="check"><input v-model="form.resultVisibility.showQuestionScores" type="checkbox" /><span>公布逐题得分</span></label>
          <label class="check"><input v-model="form.resultVisibility.showCorrectAnswers" type="checkbox" /><span>公布正确答案</span></label>
          <label class="check"><input v-model="form.resultVisibility.showAnalysis" type="checkbox" /><span>公布解析与采分点</span></label>
          <div class="banner">关闭的字段不会出现在学生成绩接口响应中，而不是前端隐藏。</div>
        </div>
      </section>
    </template>
  </div>
</template>
