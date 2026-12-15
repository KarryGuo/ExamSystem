<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { errorMessage, request, upload } from '../../lib/api';
import { useUiStore } from '../../stores/ui';
import AppModal from '../../components/AppModal.vue';
import StatusTag from '../../components/StatusTag.vue';

interface Grade { id: string; name: string; sortNo: number; status: string }
interface ClassItem { id: string; name: string; code: string; gradeId: string; gradeName: string; studentCount: number }
interface Student { id: string; name: string; ticketNo: string; status: string }
interface ImportResult {
  created: number;
  updated: number;
  failed: number;
  rows: Array<{ line: number; status: string; message?: string; name?: string; ticketNo?: string }>;
}

const ui = useUiStore();
const grades = ref<Grade[]>([]);
const classes = ref<ClassItem[]>([]);
const students = ref<Student[]>([]);
const activeId = ref<string>('');
const loading = ref(true);
const loadingStudents = ref(false);
const error = ref('');
const importing = ref(false);
const importResult = ref<ImportResult | null>(null);
const fileInput = ref<HTMLInputElement | null>(null);
const showCreateClass = ref(false);
const newClassName = ref('');
const newClassCode = ref('');
const newClassGrade = ref('');

onMounted(async () => {
  try {
    const [g, c] = await Promise.all([
      request<Grade[]>('/teacher/grades'),
      request<ClassItem[]>('/teacher/classes'),
    ]);
    grades.value = g;
    classes.value = c;
    if (c.length) {
      activeId.value = c[0].id;
      await loadStudents();
    }
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
});

const activeClass = computed(() => classes.value.find((c) => c.id === activeId.value) ?? null);
const grouped = computed(() => {
  const map = new Map<string, ClassItem[]>();
  for (const c of classes.value) {
    if (!map.has(c.gradeName)) map.set(c.gradeName, []);
    map.get(c.gradeName)!.push(c);
  }
  return Array.from(map.entries());
});

async function selectClass(id: string) {
  activeId.value = id;
  await loadStudents();
}

async function loadStudents() {
  if (!activeId.value) return;
  loadingStudents.value = true;
  try {
    students.value = await request<Student[]>(`/teacher/classes/${activeId.value}/students`);
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loadingStudents.value = false;
  }
}

async function importFile(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file || !activeId.value) return;
  importing.value = true;
  error.value = '';
  importResult.value = null;
  try {
    importResult.value = await upload<ImportResult>(`/teacher/classes/${activeId.value}/import`, file);
    ui.push(`导入完成：新增 ${importResult.value.created}，更新 ${importResult.value.updated}，失败 ${importResult.value.failed}`, importResult.value.failed ? 'warn' : 'ok');
    const c = await request<ClassItem[]>('/teacher/classes');
    classes.value = c;
    await loadStudents();
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    importing.value = false;
    input.value = '';
  }
}

async function createClass() {
  if (!newClassName.value.trim() || !newClassGrade.value) {
    error.value = '请填写班级名称并选择年级';
    return;
  }
  try {
    await request('/teacher/classes', {
      method: 'POST',
      body: { name: newClassName.value.trim(), gradeId: newClassGrade.value, code: newClassCode.value.trim() || undefined },
    });
    ui.push('班级已创建', 'ok');
    showCreateClass.value = false;
    newClassName.value = '';
    newClassCode.value = '';
    classes.value = await request<ClassItem[]>('/teacher/classes');
    if (classes.value.length) await selectClass(classes.value[classes.value.length - 1].id);
  } catch (err) {
    error.value = errorMessage(err);
  }
}

async function removeStudent(s: Student) {
  if (!window.confirm(`确认停用学生「${s.name}」？已被考试引用时会被阻止。`)) return;
  try {
    await request(`/teacher/students/${s.id}`, { method: 'DELETE' });
    ui.push('学生已停用', 'ok');
    await loadStudents();
  } catch (err) {
    error.value = errorMessage(err);
  }
}
</script>

<template>
  <div class="app-page">
    <div class="page-head">
      <div>
        <div class="eyebrow">T3 · ROSTER</div>
        <h1 class="h1">班级与名单</h1>
        <p class="sub">维护年级、班级与学生名单。支持 xlsx / csv 批量导入，逐行校验并返回失败原因；重复准考证号会更新姓名与班级。</p>
      </div>
      <div class="actions">
        <a class="btn" href="/api/v1/teacher/classes/import-template">下载导入模板</a>
        <button class="btn btn--primary" @click="showCreateClass = true">新建班级</button>
      </div>
    </div>

    <div v-if="error" class="banner banner--bad">{{ error }}</div>

    <div class="split">
      <section class="panel">
        <div class="panel__hd"><h3>班级</h3><span class="hint">{{ classes.length }} 个班级 · {{ grades.length }} 个年级</span></div>
        <div class="panel__bd is-flush">
          <div v-if="loading" class="panel__bd"><div class="skeleton" /><div class="skeleton mt-8" style="width: 70%" /></div>
          <div v-else-if="classes.length === 0" class="empty">
            <div class="h3">还没有班级</div>
            <p>先新建班级，再导入学生名单。</p>
          </div>
          <div v-else>
            <div v-for="[gradeName, list] in grouped" :key="gradeName">
              <div class="grade-label">{{ gradeName }}</div>
              <button
                v-for="c in list"
                :key="c.id"
                type="button"
                class="class-item"
                :class="{ 'is-on': c.id === activeId }"
                @click="selectClass(c.id)"
              >
                <span class="strong">{{ c.name }}</span>
                <span class="mono small muted">{{ c.code }}</span>
                <span class="spacer" />
                <span class="small muted">{{ c.studentCount }} 人</span>
              </button>
            </div>
          </div>
        </div>
      </section>

      <section class="panel">
        <div class="panel__hd">
          <h3>{{ activeClass ? activeClass.name : '学生名单' }}</h3>
          <span v-if="activeClass" class="hint">{{ activeClass.gradeName }} · {{ activeClass.code }}</span>
          <div class="right">
            <input ref="fileInput" type="file" accept=".xlsx,.csv,.txt" hidden @change="importFile" />
            <button class="btn btn--sm" :disabled="!activeId || importing" @click="fileInput?.click()">
              {{ importing ? '导入中…' : '导入名单' }}
            </button>
          </div>
        </div>
        <div class="panel__bd is-flush">
          <div v-if="!activeId" class="empty">请选择左侧班级</div>
          <div v-else-if="loadingStudents" class="panel__bd"><div class="skeleton" /></div>
          <div v-else-if="students.length === 0" class="empty">
            <div class="h3">该班级暂无学生</div>
            <p>使用「导入名单」上传 xlsx 或 csv，表头需包含姓名、准考证号。</p>
          </div>
          <div v-else class="table-wrap">
            <table class="tbl">
              <thead><tr><th>姓名</th><th>准考证号</th><th>状态</th><th></th></tr></thead>
              <tbody>
                <tr v-for="s in students" :key="s.id">
                  <td class="strong">{{ s.name }}</td>
                  <td class="mono">{{ s.ticketNo }}</td>
                  <td><StatusTag :status="s.status" /></td>
                  <td class="right"><button class="btn btn--sm btn--ghost" @click="removeStudent(s)">停用</button></td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </div>

    <section v-if="importResult" class="panel">
      <div class="panel__hd">
        <h3>导入结果</h3>
        <span class="hint">新增 {{ importResult.created }} · 更新 {{ importResult.updated }} · 失败 {{ importResult.failed }}</span>
        <div class="right"><button class="btn btn--sm btn--ghost" @click="importResult = null">关闭</button></div>
      </div>
      <div class="panel__bd is-flush table-wrap">
        <table class="tbl">
          <thead><tr><th class="num">行号</th><th>姓名</th><th>准考证号</th><th>结果</th><th>说明</th></tr></thead>
          <tbody>
            <tr v-for="r in importResult.rows" :key="r.line">
              <td class="num">{{ r.line }}</td>
              <td>{{ r.name ?? '—' }}</td>
              <td class="mono">{{ r.ticketNo ?? '—' }}</td>
              <td><StatusTag :status="r.status === 'created' ? 'active' : r.status === 'updated' ? 'published' : 'failed'" :label="r.status === 'created' ? '新增' : r.status === 'updated' ? '更新' : '失败'" /></td>
              <td class="small muted">{{ r.message ?? '—' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <AppModal v-if="showCreateClass" title="新建班级" @close="showCreateClass = false">
      <div class="stack">
        <div class="field">
          <label>班级名称</label>
          <input v-model="newClassName" class="input" placeholder="如：高二(4)班" />
        </div>
        <div class="field">
          <label>所属年级</label>
          <select v-model="newClassGrade" class="input">
            <option value="">请选择</option>
            <option v-for="g in grades" :key="g.id" :value="g.id">{{ g.name }}</option>
          </select>
        </div>
        <div class="field">
          <label>班级编码（可选）</label>
          <input v-model="newClassCode" class="input mono" placeholder="如：G2C4" />
        </div>
        <div v-if="grades.length === 0" class="banner banner--warn">尚未创建年级，请先联系管理员在「组织与班级」中新增年级。</div>
      </div>
      <template #footer>
        <button class="btn" @click="showCreateClass = false">取消</button>
        <button class="btn btn--primary" @click="createClass">创建</button>
      </template>
    </AppModal>
  </div>
</template>

<style scoped>
.grade-label{ padding:12px 18px 6px; font-family:var(--mono); font-size:9px; letter-spacing:.14em; text-transform:uppercase; color:var(--fg-3); background:var(--bg-2); border-bottom:1px solid var(--line); }
.class-item{ display:flex; align-items:center; gap:10px; width:100%; padding:12px 18px; border:0; border-bottom:1px solid var(--line); background:#fff; cursor:pointer; text-align:left; font-size:12.5px; }
.class-item:hover{ background:var(--bg-2); }
.class-item.is-on{ background:#F1F5F9; box-shadow:inset 2px 0 0 var(--navy-700); }
</style>
