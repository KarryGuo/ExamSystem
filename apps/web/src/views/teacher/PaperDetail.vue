<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { QUESTION_TYPES, TYPE_LABEL } from '@exam/shared';
import { ApiError, errorMessage, formatDateTime, request } from '../../lib/api';
import { useUiStore } from '../../stores/ui';
import StatusTag from '../../components/StatusTag.vue';
import AppModal from '../../components/AppModal.vue';

interface DraftOption { key: string; text: string }
interface DraftRubric { description: string; score: number }
interface DraftQuestion {
  tempId: string;
  no: number;
  type: string;
  stem: string;
  options: DraftOption[];
  answer: unknown;
  analysis: string;
  score: number;
  allowPartial: boolean;
  fillConfig: Record<string, unknown>;
  rubrics: DraftRubric[];
}
interface Paper {
  id: string;
  title: string;
  subject: string;
  fullScore: number;
  status: string;
  version: number;
  currentVersionId: string | null;
  draft: { questions: DraftQuestion[]; parseNote: string | null; parseWarnings?: string[] };
  updatedAt: string;
}

const route = useRoute();
const router = useRouter();
const ui = useUiStore();
const paperId = route.params.paperId as string;
const paper = ref<Paper | null>(null);
const loading = ref(true);
const saving = ref(false);
const enabling = ref(false);
const parsing = ref(false);
const error = ref('');
const validation = ref<{ blockers: string[]; warnings: string[]; total: number; fullScore: number } | null>(null);
const selected = ref(0);
const showEnable = ref(false);

let parseTimer: number | undefined;

async function load(silent = false) {
  if (!silent) loading.value = true;
  try {
    const data = await request<Paper>(`/teacher/papers/${paperId}`);
    paper.value = data;
    if (selected.value >= data.draft.questions.length) selected.value = Math.max(0, data.draft.questions.length - 1);
    // 解析任务尚未回填草稿时继续轮询，避免用户手动刷新
    if (data.status === 'draft' && data.draft.questions.length === 0) {
      parsing.value = true;
      if (!parseTimer) parseTimer = window.setInterval(() => load(true), 2500);
    } else {
      parsing.value = false;
      if (parseTimer) {
        window.clearInterval(parseTimer);
        parseTimer = undefined;
      }
    }
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

onMounted(() => load());
onUnmounted(() => {
  if (parseTimer) window.clearInterval(parseTimer);
});

const questions = computed(() => paper.value?.draft.questions ?? []);
const current = computed<DraftQuestion | null>(() => questions.value[selected.value] ?? null);
const totalScore = computed(() => Math.round(questions.value.reduce((a, q) => a + Number(q.score || 0), 0) * 100) / 100);
const missingScoreCount = computed(() => questions.value.filter((q) => !(Number(q.score) > 0)).length);
const parseWarnings = computed(() => paper.value?.draft.parseWarnings ?? []);
const scoreMismatch = computed(() => Boolean(paper.value) && Math.abs(totalScore.value - Number(paper.value!.fullScore)) > 0.001);
const editable = computed(() => paper.value?.status === 'draft');
const canReopen = computed(() => Boolean(paper.value?.currentVersionId) && paper.value?.status !== 'draft');

function typeChanged(q: DraftQuestion) {
  if (q.type === 'single' || q.type === 'multiple' || q.type === 'judge') {
    q.rubrics = [];
    if (q.type === 'single' || q.type === 'multiple') {
      if (q.options.length === 0) q.options = ['A', 'B', 'C', 'D'].map((k) => ({ key: k, text: '' }));
    } else {
      q.options = [];
    }
  } else if (q.type === 'fill') {
    q.options = [];
    q.rubrics = [];
  } else if (q.rubrics.length === 0) {
    q.rubrics = [{ description: '关键结论正确', score: Number(q.score) }];
  }
}

function addQuestion() {
  const q: DraftQuestion = {
    tempId: `q_${Date.now()}`,
    no: questions.value.length + 1,
    type: 'single',
    stem: '',
    options: ['A', 'B', 'C', 'D'].map((k) => ({ key: k, text: '' })),
    answer: '',
    analysis: '',
    score: 5,
    allowPartial: false,
    fillConfig: {},
    rubrics: [],
  };
  paper.value!.draft.questions.push(q);
  renumber();
  selected.value = questions.value.length - 1;
}

function removeQuestion(index: number) {
  paper.value!.draft.questions.splice(index, 1);
  renumber();
  selected.value = Math.min(selected.value, questions.value.length - 1);
  if (selected.value < 0) selected.value = 0;
}

function renumber() {
  paper.value?.draft.questions.forEach((q, idx) => (q.no = idx + 1));
}

function addOption(q: DraftQuestion) {
  const next = String.fromCharCode(65 + q.options.length);
  q.options.push({ key: next, text: '' });
}

function removeOption(q: DraftQuestion, idx: number) {
  q.options.splice(idx, 1);
}

function answerText(q: DraftQuestion): string {
  if (q.type === 'multiple') return Array.isArray(q.answer) ? q.answer.join(',') : String(q.answer ?? '');
  if (q.type === 'fill') return Array.isArray(q.answer) ? q.answer.join(' ; ') : String(q.answer ?? '');
  if (q.type === 'judge') return q.answer === true || q.answer === 'T' ? 'T' : q.answer === false || q.answer === 'F' ? 'F' : '';
  return typeof q.answer === 'string' ? q.answer : q.answer === null || q.answer === undefined ? '' : String(q.answer);
}

function setAnswer(q: DraftQuestion, raw: string) {
  if (q.type === 'multiple') {
    q.answer = raw
      .split(/[,，、\s]+/)
      .map((x) => x.trim().toUpperCase())
      .filter(Boolean);
  } else if (q.type === 'fill') {
    const parts = raw
      .split(/[;；\n]/)
      .map((x) => x.trim())
      .filter(Boolean);
    q.answer = parts.length ? parts : [''];
  } else {
    q.answer = raw;
  }
}

function onAnswerInput(q: DraftQuestion, event: Event) {
  setAnswer(q, (event.target as HTMLInputElement | HTMLSelectElement).value);
}

function addRubric(q: DraftQuestion) {
  q.rubrics.push({ description: '', score: 0 });
}

function removeRubric(q: DraftQuestion, idx: number) {
  q.rubrics.splice(idx, 1);
}

const rubricSum = computed(() => (current.value ? Math.round(current.value.rubrics.reduce((a, r) => a + Number(r.score || 0), 0) * 100) / 100 : 0));

async function save() {
  if (!paper.value) return;
  saving.value = true;
  error.value = '';
  try {
    renumber();
    const res = await request<{ version: number }>(`/teacher/papers/${paperId}/draft`, {
      method: 'PUT',
      body: {
        title: paper.value.title,
        subject: paper.value.subject,
        fullScore: Number(paper.value.fullScore),
        questions: questions.value,
        version: paper.value.version,
      },
    });
    paper.value.version = res.version;
    ui.push('草稿已保存', 'ok');
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    saving.value = false;
  }
}

async function validate() {
  error.value = '';
  try {
    validation.value = await request(`/teacher/papers/${paperId}/validate`, { method: 'POST' });
  } catch (err) {
    error.value = errorMessage(err);
  }
}

async function enable() {
  enabling.value = true;
  error.value = '';
  try {
    const res = await request<{ versionNo: number }>(`/teacher/papers/${paperId}/enable`, { method: 'POST' });
    ui.push(`已生成不可变版本 v${res.versionNo}`, 'ok');
    showEnable.value = false;
    await load();
  } catch (err) {
    if (err instanceof ApiError && err.details?.blockers) {
      validation.value = { blockers: err.details.blockers, warnings: err.details.warnings ?? [], total: totalScore.value, fullScore: Number(paper.value?.fullScore ?? 0) };
    }
    error.value = errorMessage(err);
  } finally {
    enabling.value = false;
  }
}

async function reopen() {
  try {
    await request(`/teacher/papers/${paperId}/reopen`, { method: 'POST' });
    ui.push('已复制当前版本为新草稿，可继续修改', 'ok');
    await load();
  } catch (err) {
    error.value = errorMessage(err);
  }
}
</script>

<template>
  <div class="app-page">
    <div class="page-head">
      <div>
        <div class="eyebrow">T1-T2 · PAPER REVIEW</div>
        <div class="row" style="gap: 10px">
          <h1 class="h1">{{ paper?.title ?? '试卷校对' }}</h1>
          <StatusTag v-if="paper" :status="paper.status" :label="paper.status === 'ready' ? '已启用' : paper.status === 'locked' ? '已锁定' : '草稿'" />
          <span v-if="missingScoreCount" class="tag tag--warn">待填分值 {{ missingScoreCount }} 题</span>
        </div>
        <p class="sub">
          逐题校对解析结果。客观题需填写参考答案，主观题需配置采分点且合计等于题分；保存草稿后可校验并启用版本。
        </p>
      </div>
      <div class="actions">
        <button class="btn" @click="router.push('/teacher/papers')">← 返回列表</button>
        <button class="btn" :disabled="!editable" @click="save">{{ saving ? '保存中…' : '保存草稿' }}</button>
        <button class="btn" :disabled="!editable" @click="validate">校验</button>
        <button class="btn btn--primary" :disabled="!editable" @click="showEnable = true">启用版本</button>
        <button v-if="canReopen" class="btn" @click="reopen">新建版本</button>
      </div>
    </div>

    <div v-if="error" class="banner banner--bad">{{ error }}</div>
    <div v-if="parsing" class="banner banner--warn">
      正在解析上传的文件并切题，通常数秒内完成；页面会自动刷新，请勿关闭。
    </div>
    <div v-if="paper && paper.status !== 'draft'" class="banner">
      当前版本已启用且不可直接修改。如需调整内容，请点右上角「新建版本」复制为新草稿；已发布考试仍引用原版本。
    </div>

    <div v-if="loading" class="panel"><div class="panel__bd"><div class="skeleton" /><div class="skeleton mt-8" style="width: 60%" /></div></div>

    <template v-else-if="paper">
      <section class="panel">
        <div class="panel__hd"><h3>试卷信息</h3><span class="hint">版本 rev.{{ paper.version }} · 更新于 {{ formatDateTime(paper.updatedAt) }}</span></div>
        <div class="panel__bd">
          <div class="form-grid">
            <div class="field">
              <label>试卷标题</label>
              <input v-model="paper.title" class="input" :disabled="!editable" />
            </div>
            <div class="field">
              <label>学科</label>
              <input v-model="paper.subject" class="input" :disabled="!editable" />
            </div>
            <div class="field">
              <label>满分</label>
              <input v-model.number="paper.fullScore" type="number" min="1" class="input" :disabled="!editable" />
            </div>
            <div class="field">
              <label>题目合计</label>
              <div class="input" style="display: flex; align-items: center; justify-content: space-between">
                <span class="mono">{{ totalScore }}</span>
                <span class="hint" :style="scoreMismatch ? 'color:var(--red)' : ''">{{ scoreMismatch ? '与满分不一致' : '与满分一致' }}</span>
              </div>
            </div>
          </div>
          <div v-if="paper.draft.parseNote" class="banner mt-16">{{ paper.draft.parseNote }}</div>
          <div v-if="parseWarnings.length" class="banner banner--bad mt-12">
            <div class="strong">解析提示（{{ parseWarnings.length }}）</div>
            <ul class="list">
              <li v-for="(w, i) in parseWarnings" :key="i">{{ w }}</li>
            </ul>
            <div class="small mt-8">公式、图片与缺失分值不会被静默丢弃；请逐题核对后再启用版本。</div>
          </div>
          <div v-if="paper.currentVersionId" class="kv mt-16">
            <dt>当前版本</dt><dd class="mono">{{ paper.currentVersionId }}</dd>
          </div>
        </div>
      </section>

      <div v-if="validation" class="panel">
        <div class="panel__hd">
          <h3>校验结果</h3>
          <span class="hint">合计 {{ validation.total }} / {{ validation.fullScore }} 分</span>
          <div class="right"><button class="btn btn--sm btn--ghost" @click="validation = null">收起</button></div>
        </div>
        <div class="panel__bd stack">
          <div v-if="validation.blockers.length" class="banner banner--bad">
            <div class="strong">阻止启用（{{ validation.blockers.length }}）</div>
            <ul class="list"><li v-for="(b, i) in validation.blockers" :key="i">{{ b }}</li></ul>
          </div>
          <div v-else class="banner banner--ok">校验通过，可以启用版本。</div>
          <div v-if="validation.warnings.length" class="banner banner--warn">
            <div class="strong">提醒（{{ validation.warnings.length }}）</div>
            <ul class="list"><li v-for="(w, i) in validation.warnings" :key="i">{{ w }}</li></ul>
          </div>
        </div>
      </div>

      <div class="split">
        <section class="panel">
          <div class="panel__hd">
            <h3>题目列表</h3>
            <span class="hint">{{ questions.length }} 题</span>
            <div class="right"><button class="btn btn--sm" :disabled="!editable" @click="addQuestion">+ 新增题目</button></div>
          </div>
          <div class="panel__bd is-flush">
            <div v-if="questions.length === 0" class="empty">
              <div class="h3">{{ parsing ? '正在解析…' : '还没有题目' }}</div>
              <p>{{ parsing ? '解析完成后会自动出现在这里。' : '可等待解析，或手工新增题目。' }}</p>
            </div>
            <button
              v-for="(q, idx) in questions"
              :key="q.tempId"
              type="button"
              class="q-item"
              :class="{ 'is-on': idx === selected }"
              @click="selected = idx"
            >
              <span class="q-item__no mono">{{ q.no }}</span>
              <span class="q-item__body">
                <span class="q-item__stem">{{ q.stem || '（未填写题干）' }}</span>
                <span class="q-item__meta">{{ TYPE_LABEL[q.type] ?? q.type }} · {{ q.score }} 分<template v-if="!(Number(q.score) > 0)"> · <b class="need-score">待填分值</b></template></span>
              </span>
            </button>
          </div>
        </section>

        <section v-if="current" class="panel">
          <div class="panel__hd">
            <h3>第 {{ current.no }} 题</h3>
            <div class="right">
              <button class="btn btn--sm btn--danger" :disabled="!editable" @click="removeQuestion(selected)">删除</button>
            </div>
          </div>
          <div class="panel__bd stack">
            <div class="form-grid">
              <div class="field">
                <label>题型</label>
                <select v-model="current.type" class="input" :disabled="!editable" @change="typeChanged(current)">
                  <option v-for="t in QUESTION_TYPES" :key="t.value" :value="t.value">{{ t.label }}</option>
                </select>
              </div>
              <div class="field">
                <label>题分 <span v-if="!(Number(current.score) > 0)" class="need-score">待填</span></label>
                <input
                  v-model.number="current.score"
                  type="number"
                  min="0"
                  step="0.5"
                  class="input"
                  :class="{ 'is-missing': !(Number(current.score) > 0) }"
                  :disabled="!editable"
                />
                <span v-if="!(Number(current.score) > 0)" class="hint" style="color: var(--red)">解析未识别到分值，请填写后再启用</span>
              </div>
            </div>

            <div class="field">
              <label>题干</label>
              <textarea v-model="current.stem" class="input" rows="4" :disabled="!editable" placeholder="支持换行；填空处在答题页会自动渲染为输入框" />
            </div>

            <div v-if="current.type === 'single' || current.type === 'multiple'" class="field">
              <label>选项</label>
              <div class="stack">
                <div v-for="(opt, oi) in current.options" :key="oi" class="row" style="flex-wrap: nowrap">
                  <input v-model="opt.key" class="input mono" style="width: 54px; text-align: center" :disabled="!editable" />
                  <input v-model="opt.text" class="input" :disabled="!editable" placeholder="选项内容" />
                  <button class="btn btn--sm" :disabled="!editable" @click="removeOption(current, oi)">×</button>
                </div>
                <button class="btn btn--sm" style="align-self: flex-start" :disabled="!editable" @click="addOption(current)">+ 添加选项</button>
              </div>
            </div>

            <div class="field">
              <label>
                参考答案
                <span class="hint">{{ current.type === 'multiple' ? '（用逗号分隔，如 A,C）' : current.type === 'fill' ? '（多空用分号分隔；同一空多个同义答案用 | 分隔）' : current.type === 'judge' ? '（T = 正确，F = 错误）' : '' }}</span>
              </label>
              <input
                v-if="current.type !== 'judge'"
                :value="answerText(current)"
                class="input mono"
                :disabled="!editable"
                @input="onAnswerInput(current, $event)"
              />
              <select v-else :value="answerText(current)" class="input" :disabled="!editable" @change="onAnswerInput(current, $event)">
                <option value="">请选择</option>
                <option value="T">正确（T）</option>
                <option value="F">错误（F）</option>
              </select>
            </div>

            <div v-if="current.type === 'multiple'" class="check">
              <input v-model="current.allowPartial" type="checkbox" :disabled="!editable" />
              <span>漏选按命中比例给分（默认关闭）</span>
            </div>

            <div class="field">
              <label>解析（可选）</label>
              <textarea v-model="current.analysis" class="input" rows="3" :disabled="!editable" placeholder="解析会在成绩页按可见范围展示" />
            </div>

            <div v-if="['analysis', 'comprehensive', 'program'].includes(current.type)" class="field">
              <div class="row between">
                <label>采分点 <span class="hint">合计 {{ rubricSum }} / {{ current.score }} 分</span></label>
                <button class="btn btn--sm" :disabled="!editable" @click="addRubric(current)">+ 添加</button>
              </div>
              <div class="stack">
                <div v-for="(r, ri) in current.rubrics" :key="ri" class="row" style="flex-wrap: nowrap">
                  <input v-model="r.description" class="input" :disabled="!editable" placeholder="采分点描述" />
                  <input v-model.number="r.score" type="number" min="0" step="0.5" class="input" style="width: 84px" :disabled="!editable" />
                  <button class="btn btn--sm" :disabled="!editable" @click="removeRubric(current, ri)">×</button>
                </div>
                <div v-if="current.rubrics.length === 0" class="hint">未配置采分点时，该题将直接进入人工阅卷队列。</div>
                <div v-else-if="Math.abs(rubricSum - current.score) > 0.001" class="banner banner--warn">采分点合计与题分不一致，启用时会被阻止。</div>
              </div>
            </div>
          </div>
        </section>
        <section v-else class="panel"><div class="empty"><div class="h3">请选择或新增一道题目</div></div></section>
      </div>
    </template>

    <AppModal v-if="showEnable" title="启用试卷版本" @close="showEnable = false">
      <div class="stack">
        <p class="hint" style="margin: 0">
          启用后将生成不可变版本，内容哈希会写入考试快照。启用后试卷不可直接修改；如需调整请新建版本，旧版本与已发布考试不受影响。
        </p>
        <div class="kv">
          <dt>题目数</dt><dd class="mono">{{ questions.length }}</dd>
          <dt>总分</dt><dd class="mono">{{ totalScore }} / {{ paper?.fullScore }}</dd>
        </div>
        <div v-if="scoreMismatch || validation?.blockers.length" class="banner banner--bad">仍有校验问题，建议先执行「校验」并修正。</div>
      </div>
      <template #footer>
        <button class="btn" @click="showEnable = false">取消</button>
        <button class="btn btn--primary" :disabled="enabling" @click="enable">{{ enabling ? '启用中…' : '确认启用' }}</button>
      </template>
    </AppModal>
  </div>
</template>

<style scoped>
.list{ margin:8px 0 0; padding-left:18px; }
.list li{ margin-top:4px; }
.q-item{ display:flex; gap:12px; width:100%; text-align:left; padding:12px 16px; border:0; border-bottom:1px solid var(--line); background:#fff; cursor:pointer; align-items:flex-start; }
.q-item:hover{ background:var(--bg-2); }
.q-item.is-on{ background:#F1F5F9; box-shadow:inset 2px 0 0 var(--navy-700); }
.q-item__no{ font-size:12px; color:var(--fg-3); width:22px; flex:0 0 auto; padding-top:1px; }
.q-item__body{ display:flex; flex-direction:column; gap:3px; min-width:0; }
.q-item__stem{ font-size:12.5px; color:var(--fg); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:100%; }
.q-item__meta{ font-size:10.5px; color:var(--fg-3); }
.need-score{ color:var(--red); font-weight:600; }
.input.is-missing{ border-color:var(--red); background:#FBF1F0; box-shadow:inset 0 0 0 1px var(--red); }
</style>
