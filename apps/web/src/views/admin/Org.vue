<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { errorMessage, formatDateTime, request } from '../../lib/api';
import { useUiStore } from '../../stores/ui';
import AppModal from '../../components/AppModal.vue';
import StatusTag from '../../components/StatusTag.vue';

interface Grade { id: string; name: string; sortNo: number; status: string }
interface ClassItem { id: string; name: string; code: string; gradeId: string; gradeName: string; studentCount: number }
interface Student { id: string; name: string; ticketNo: string; status: string }
interface Staff { id: string; name: string; role: string; loginName: string }
interface Grant { id: string; classId: string; className: string; teacherId: string; teacherName: string; grantedAt: string }

const ui = useUiStore();
const grades = ref<Grade[]>([]);
const classes = ref<ClassItem[]>([]);
const students = ref<Student[]>([]);
const teachers = ref<Staff[]>([]);
const grants = ref<Grant[]>([]);
const activeId = ref('');
const loading = ref(true);
const error = ref('');
const showGrade = ref(false);
const showClass = ref(false);
const showGrant = ref(false);
const gradeName = ref('');
const className = ref('');
const classCode = ref('');
const classGrade = ref('');
const grantClassId = ref('');
const grantTeacherId = ref('');

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const [g, c, t, gr] = await Promise.all([
      request<Grade[]>('/admin/grades'),
      request<ClassItem[]>('/admin/classes'),
      request<{ items: Staff[] }>('/admin/teachers'),
      request<{ items: Grant[] }>('/admin/class-grants'),
    ]);
    grades.value = g;
    classes.value = c;
    teachers.value = t.items;
    grants.value = gr.items;
    if (!activeId.value && c.length) {
      activeId.value = c[0].id;
      await loadStudents();
    }
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

async function loadStudents() {
  if (!activeId.value) return;
  try {
    students.value = await request<Student[]>(`/admin/classes/${activeId.value}/students`);
  } catch (err) {
    error.value = errorMessage(err);
  }
}

onMounted(load);

const grouped = computed(() => {
  const map = new Map<string, ClassItem[]>();
  for (const c of classes.value) {
    if (!map.has(c.gradeName)) map.set(c.gradeName, []);
    map.get(c.gradeName)!.push(c);
  }
  return Array.from(map.entries());
});

async function createGrade() {
  if (!gradeName.value.trim()) return;
  try {
    await request('/admin/grades', { method: 'POST', body: { name: gradeName.value.trim() } });
    ui.push('年级已创建', 'ok');
    showGrade.value = false;
    gradeName.value = '';
    grades.value = await request<Grade[]>('/admin/grades');
  } catch (err) {
    error.value = errorMessage(err);
  }
}

function openClass() {
  classGrade.value = grades.value[0]?.id ?? '';
  showClass.value = true;
}

async function createClass() {
  if (!className.value.trim() || !classGrade.value) {
    error.value = '请填写班级名称并选择年级';
    return;
  }
  try {
    await request('/admin/classes', {
      method: 'POST',
      body: { name: className.value.trim(), gradeId: classGrade.value, code: classCode.value.trim() || undefined },
    });
    ui.push('班级已创建', 'ok');
    showClass.value = false;
    className.value = '';
    classCode.value = '';
    classes.value = await request<ClassItem[]>('/admin/classes');
  } catch (err) {
    error.value = errorMessage(err);
  }
}

async function createGrant() {
  if (!grantClassId.value || !grantTeacherId.value) {
    error.value = '请选择班级与教师';
    return;
  }
  try {
    await request('/admin/class-grants', { method: 'POST', body: { classId: grantClassId.value, teacherId: grantTeacherId.value } });
    ui.push('已授权教师管理该班级', 'ok');
    showGrant.value = false;
    grants.value = (await request<{ items: Grant[] }>('/admin/class-grants')).items;
  } catch (err) {
    error.value = errorMessage(err);
  }
}

async function revoke(g: Grant) {
  if (!window.confirm(`撤销「${g.teacherName}」对「${g.className}」的权限？`)) return;
  try {
    await request(`/admin/class-grants/${g.id}`, { method: 'DELETE' });
    grants.value = (await request<{ items: Grant[] }>('/admin/class-grants')).items;
    ui.push('授权已撤销', 'ok');
  } catch (err) {
    error.value = errorMessage(err);
  }
}
</script>

<template>
  <div class="app-page">
    <div class="page-head">
      <div>
        <div class="eyebrow">A2 · ORG</div>
        <h1 class="h1">组织与班级</h1>
        <p class="sub">维护年级、班级与班级授权。教师只能看到被授权班级的名单与考试；管理员可查看全校数据。</p>
      </div>
      <div class="actions">
        <button class="btn" @click="showGrade = true">新增年级</button>
        <button class="btn" @click="openClass">新建班级</button>
        <button class="btn btn--primary" @click="showGrant = true">班级授权</button>
      </div>
    </div>

    <div v-if="error" class="banner banner--bad">{{ error }}</div>

    <div class="split">
      <section class="panel">
        <div class="panel__hd"><h3>年级与班级</h3><span class="hint">{{ grades.length }} 年级 · {{ classes.length }} 班级</span></div>
        <div class="panel__bd is-flush">
          <div v-if="loading" class="panel__bd"><div class="skeleton" /></div>
          <div v-else-if="classes.length === 0" class="empty">
            <div class="h3">还没有班级</div>
            <p>先新增年级，再创建班级。</p>
          </div>
          <div v-else>
            <div v-for="[g, list] in grouped" :key="g">
              <div class="grade-label">{{ g }}</div>
              <button
                v-for="c in list"
                :key="c.id"
                type="button"
                class="class-item"
                :class="{ 'is-on': c.id === activeId }"
                @click="activeId = c.id; loadStudents()"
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
        <div class="panel__hd"><h3>学生名单</h3><span class="hint">{{ students.length }} 人</span></div>
        <div class="panel__bd is-flush">
          <div v-if="students.length === 0" class="empty">该班级暂无学生</div>
          <div v-else class="table-wrap scroll-y">
            <table class="tbl">
              <thead><tr><th>姓名</th><th>准考证号</th><th>状态</th></tr></thead>
              <tbody>
                <tr v-for="s in students" :key="s.id">
                  <td class="strong">{{ s.name }}</td>
                  <td class="mono">{{ s.ticketNo }}</td>
                  <td><StatusTag :status="s.status" /></td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </div>

    <section class="panel">
      <div class="panel__hd"><h3>班级授权</h3><span class="hint">{{ grants.length }} 条</span></div>
      <div class="panel__bd is-flush">
        <div v-if="grants.length === 0" class="empty">尚未授权任何班级</div>
        <div v-else class="table-wrap">
          <table class="tbl">
            <thead><tr><th>班级</th><th>教师</th><th>授权时间</th><th></th></tr></thead>
            <tbody>
              <tr v-for="g in grants" :key="g.id">
                <td>{{ g.className }}</td>
                <td>{{ g.teacherName }}</td>
                <td class="small muted">{{ formatDateTime(g.grantedAt) }}</td>
                <td class="right"><button class="btn btn--sm btn--ghost" @click="revoke(g)">撤销</button></td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <AppModal v-if="showGrade" title="新增年级" @close="showGrade = false">
      <div class="field">
        <label>年级名称</label>
        <input v-model="gradeName" class="input" placeholder="如：高二年级" />
      </div>
      <template #footer>
        <button class="btn" @click="showGrade = false">取消</button>
        <button class="btn btn--primary" @click="createGrade">创建</button>
      </template>
    </AppModal>

    <AppModal v-if="showClass" title="新建班级" @close="showClass = false">
      <div class="stack">
        <div class="field">
          <label>班级名称</label>
          <input v-model="className" class="input" placeholder="如：高二(5)班" />
        </div>
        <div class="field">
          <label>年级</label>
          <select v-model="classGrade" class="input">
            <option value="">请选择</option>
            <option v-for="g in grades" :key="g.id" :value="g.id">{{ g.name }}</option>
          </select>
        </div>
        <div class="field">
          <label>班级编码（可选）</label>
          <input v-model="classCode" class="input mono" />
        </div>
      </div>
      <template #footer>
        <button class="btn" @click="showClass = false">取消</button>
        <button class="btn btn--primary" @click="createClass">创建</button>
      </template>
    </AppModal>

    <AppModal v-if="showGrant" title="班级授权" @close="showGrant = false">
      <div class="stack">
        <div class="field">
          <label>班级</label>
          <select v-model="grantClassId" class="input">
            <option value="">请选择</option>
            <option v-for="c in classes" :key="c.id" :value="c.id">{{ c.gradeName }} · {{ c.name }}</option>
          </select>
        </div>
        <div class="field">
          <label>教师</label>
          <select v-model="grantTeacherId" class="input">
            <option value="">请选择</option>
            <option v-for="t in teachers" :key="t.id" :value="t.id">{{ t.name }}（{{ t.loginName }}）</option>
          </select>
        </div>
        <div v-if="teachers.length === 0" class="banner banner--warn">还没有教师账号，请先在「账号与角色」创建。</div>
      </div>
      <template #footer>
        <button class="btn" @click="showGrant = false">取消</button>
        <button class="btn btn--primary" @click="createGrant">授权</button>
      </template>
    </AppModal>
  </div>
</template>

<style scoped>
.grade-label{ padding:12px 18px 6px; font-family:var(--mono); font-size:9px; letter-spacing:.14em; text-transform:uppercase; color:var(--fg-3); background:var(--bg-2); border-bottom:1px solid var(--line); }
.class-item{ display:flex; align-items:center; gap:10px; width:100%; padding:12px 18px; border:0; border-bottom:1px solid var(--line); background:#fff; cursor:pointer; text-align:left; font-size:12.5px; }
.class-item:hover{ background:var(--bg-2); }
.class-item.is-on{ background:#F1F5F9; box-shadow:inset 2px 0 0 var(--navy-700); }
.scroll-y{ max-height:52vh; }
</style>
