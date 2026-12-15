<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { errorMessage, formatDateTime, request } from '../../lib/api';
import { useUiStore } from '../../stores/ui';
import AppModal from '../../components/AppModal.vue';
import StatusTag from '../../components/StatusTag.vue';

interface ExamItem { id: string; title: string; subject: string; status: string; startAt: string }
interface ResultRow {
  attemptId: string;
  name: string;
  ticketNo: string;
  className: string;
  status: string;
  totalScore: number | null;
  gradeStatus: string;
  submittedAt: string | null;
  publishedAt: string | null;
  published: boolean;
  resultVersion: number | null;
}

const ui = useUiStore();
const exams = ref<ExamItem[]>([]);
const examId = ref('');
const rows = ref<ResultRow[]>([]);
const loading = ref(true);
const loadingRows = ref(false);
const error = ref('');
const showAdjust = ref(false);
const target = ref<ResultRow | null>(null);
const adjustScore = ref<number | null>(null);
const reason = ref('');
const saving = ref(false);

const currentExam = computed(() => exams.value.find((e) => e.id === examId.value));

async function loadExams() {
  loading.value = true;
  error.value = '';
  try {
    exams.value = await request<ExamItem[]>('/teacher/exams');
    if (!examId.value && exams.value.length) examId.value = exams.value[0].id;
    if (examId.value) await loadRows();
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

async function loadRows() {
  if (!examId.value) return;
  loadingRows.value = true;
  try {
    const res = await request<{ items: ResultRow[] }>(`/teacher/exams/${examId.value}/results`);
    rows.value = res.items;
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loadingRows.value = false;
  }
}

function openAdjust(row: ResultRow) {
  target.value = row;
  adjustScore.value = row.totalScore;
  reason.value = '';
  showAdjust.value = true;
}

async function submitAdjust() {
  if (!target.value || !examId.value) return;
  if (adjustScore.value === null || !Number.isFinite(adjustScore.value)) {
    ui.push('请输入合法分数', 'bad');
    return;
  }
  if (reason.value.trim().length < 2) {
    ui.push('请填写改分原因', 'bad');
    return;
  }
  saving.value = true;
  try {
    const res = await request<{ prePublish: boolean; version: number; totalScore: number }>(
      `/admin/exams/${examId.value}/results/${target.value.attemptId}/adjust`,
      { method: 'POST', body: { totalScore: Number(adjustScore.value), reason: reason.value.trim() } },
    );
    ui.push(res.prePublish ? '发布前总分已修改，发布时生效' : `已生成成绩 v${res.version} 并通知学生`, 'ok');
    showAdjust.value = false;
    await loadRows();
  } catch (err) {
    ui.push(errorMessage(err), 'bad');
  } finally {
    saving.value = false;
  }
}

onMounted(loadExams);
</script>

<template>
  <div class="app-page">
    <div class="page-head">
      <div>
        <div class="eyebrow">A6 · RESULT ADJUSTMENT</div>
        <h1 class="h1">成绩改分</h1>
        <p class="sub">发布前可直接修改最终分；发布后改分会生成新成绩版本、通知学生并写入审计。所有改分必须填写原因。</p>
      </div>
      <button class="btn" :disabled="loadingRows" @click="loadRows">刷新</button>
    </div>

    <div v-if="error" class="banner banner--bad">{{ error }}</div>

    <section class="panel">
      <div class="panel__hd"><h3>选择考试</h3><span class="hint">按开考时间倒序</span></div>
      <div class="panel__bd">
        <select v-model="examId" class="input" style="max-width: 520px" @change="loadRows">
          <option v-for="e in exams" :key="e.id" :value="e.id">{{ e.title }} · {{ e.subject }} · {{ e.status }}</option>
        </select>
        <span v-if="currentExam" class="hint" style="margin-left: 12px">开考 {{ formatDateTime(currentExam.startAt) }}</span>
      </div>
    </section>

    <section class="panel mt-16">
      <div class="panel__hd">
        <h3>答卷与成绩</h3>
        <span class="hint">发布前改分修改总分；发布后改分生成新版本</span>
      </div>
      <div class="panel__bd" style="padding: 0">
        <table class="table">
          <thead>
            <tr><th>考生</th><th>准考证号</th><th>班级</th><th>答卷状态</th><th>总分</th><th>成绩状态</th><th>发布时间</th><th style="width: 120px">操作</th></tr>
          </thead>
          <tbody>
            <tr v-if="loadingRows"><td colspan="8" class="empty">加载中…</td></tr>
            <tr v-else-if="rows.length === 0"><td colspan="8" class="empty">该场次暂无答卷</td></tr>
            <tr v-for="r in rows" :key="r.attemptId">
              <td>{{ r.name }}</td>
              <td class="mono">{{ r.ticketNo }}</td>
              <td>{{ r.className ?? '—' }}</td>
              <td><StatusTag :status="r.status" /></td>
              <td class="mono">{{ r.totalScore ?? '—' }}</td>
              <td>
                <span v-if="r.published" class="tag tag--ok">已发布 v{{ r.resultVersion }}</span>
                <span v-else class="tag tag--muted">未发布</span>
              </td>
              <td class="mono">{{ r.publishedAt ? formatDateTime(r.publishedAt) : '—' }}</td>
              <td><button class="btn btn--sm" @click="openAdjust(r)">改分</button></td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <AppModal v-if="showAdjust" title="管理员改分" @close="showAdjust = false">
      <div class="stack">
        <div class="banner" :class="target?.published ? 'banner--warn' : 'banner--ok'">
          {{ target?.published ? '该成绩已发布：保存后将生成新成绩版本并通知学生。' : '该成绩尚未发布：保存后直接修改总分，发布时生效。' }}
        </div>
        <div class="kv">
          <dt>考生</dt><dd>{{ target?.name }} · {{ target?.ticketNo }}</dd>
          <dt>当前总分</dt><dd class="mono">{{ target?.totalScore ?? '—' }}</dd>
        </div>
        <div class="field">
          <label class="label">新的最终分</label>
          <input v-model.number="adjustScore" class="input" type="number" min="0" step="0.5" />
        </div>
        <div class="field">
          <label class="label">改分原因（必填，写入审计）</label>
          <textarea v-model="reason" class="textarea" rows="3" maxlength="300" placeholder="如：复核后发现第 3 题采分点误判" />
        </div>
      </div>
      <template #footer>
        <button class="btn" @click="showAdjust = false">取消</button>
        <button class="btn btn--primary" :disabled="saving" @click="submitAdjust">{{ saving ? '保存中…' : '确认改分' }}</button>
      </template>
    </AppModal>
  </div>
</template>
