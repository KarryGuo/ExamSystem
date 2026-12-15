<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { errorMessage, formatDateTime, request } from '../../lib/api';
import { useUiStore } from '../../stores/ui';
import AppModal from '../../components/AppModal.vue';
import StatusTag from '../../components/StatusTag.vue';

interface StaffRow {
  id: string;
  name: string;
  role: string;
  loginName: string;
  status: string;
  lastLoginAt: string | null;
}
interface StudentRow {
  id: string;
  name: string;
  ticketNo: string;
  status: string;
  className: string | null;
}

const ui = useUiStore();
const tab = ref<'staff' | 'student'>('staff');
const staff = ref<StaffRow[]>([]);
const students = ref<StudentRow[]>([]);
const loading = ref(true);
const error = ref('');
const keyword = ref('');
const showCreate = ref(false);
const showReset = ref<StaffRow | null>(null);
const newStaff = ref({ role: 'teacher', name: '', loginName: '', password: '' });
const newPassword = ref('');
const submitting = ref(false);

const roleLabel: Record<string, string> = { teacher: '教师', school_admin: '学校管理员', super_admin: '超级管理员' };

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const [s, st] = await Promise.all([
      request<{ items: StaffRow[] }>('/admin/users'),
      request<{ items: StudentRow[] }>('/admin/users', { query: { role: 'student' } }),
    ]);
    staff.value = s.items;
    students.value = st.items;
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

onMounted(load);

async function createStaff() {
  if (!newStaff.value.name.trim() || !newStaff.value.loginName.trim() || newStaff.value.password.length < 8) {
    error.value = '请填写姓名、登录名，密码至少 8 位';
    return;
  }
  submitting.value = true;
  try {
    await request('/admin/users/staff', { method: 'POST', body: { ...newStaff.value } });
    ui.push('账号已创建', 'ok');
    showCreate.value = false;
    newStaff.value = { role: 'teacher', name: '', loginName: '', password: '' };
    await load();
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    submitting.value = false;
  }
}

async function resetPassword() {
  if (!showReset.value) return;
  if (newPassword.value.length < 8) {
    error.value = '密码至少 8 位';
    return;
  }
  submitting.value = true;
  try {
    await request(`/admin/users/${showReset.value.id}/reset-password`, { method: 'POST', body: { password: newPassword.value } });
    ui.push('密码已重置，该账号下次登录需修改', 'ok');
    showReset.value = null;
    newPassword.value = '';
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    submitting.value = false;
  }
}

async function toggle(row: StaffRow) {
  const next = row.status === 'active' ? 'disabled' : 'active';
  if (!window.confirm(`确认${next === 'disabled' ? '停用' : '启用'}「${row.name}」？停用会立即撤销其登录会话。`)) return;
  try {
    await request(`/admin/users/${row.id}/status`, { method: 'PUT', body: { status: next } });
    ui.push('状态已更新', 'ok');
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
        <div class="eyebrow">A3 · ACCOUNTS</div>
        <h1 class="h1">账号与角色</h1>
        <p class="sub">
          教师、学校管理员与超级管理员使用登录名 + 密码；学生使用姓名 + 准考证号 + 入场口令。停用账号会立即撤销其活动会话。
        </p>
      </div>
      <div class="actions">
        <div class="seg">
          <button :class="{ 'is-on': tab === 'staff' }" @click="tab = 'staff'">教职工</button>
          <button :class="{ 'is-on': tab === 'student' }" @click="tab = 'student'">学生</button>
        </div>
        <button class="btn btn--primary" @click="showCreate = true">新建教职工账号</button>
      </div>
    </div>

    <div v-if="error" class="banner banner--bad">{{ error }}</div>

    <section class="panel">
      <div class="panel__hd">
        <h3>{{ tab === 'staff' ? '教职工账号' : '学生账号' }}</h3>
        <span class="hint">{{ tab === 'staff' ? staff.length : students.length }} 个</span>
        <div class="right"><input v-model="keyword" class="input is-sm" style="width: 200px" placeholder="按姓名 / 账号筛选" /></div>
      </div>
      <div class="panel__bd is-flush">
        <div v-if="loading" class="panel__bd"><div class="skeleton" /></div>
        <div v-else-if="tab === 'staff'" class="table-wrap">
          <table class="tbl">
            <thead><tr><th>姓名</th><th>登录名</th><th>角色</th><th>状态</th><th>最近登录</th><th></th></tr></thead>
            <tbody>
              <tr v-for="u in staff.filter((s) => !keyword || s.name.includes(keyword) || s.loginName.includes(keyword))" :key="u.id">
                <td class="strong">{{ u.name }}</td>
                <td class="mono">{{ u.loginName }}</td>
                <td>{{ roleLabel[u.role] ?? u.role }}</td>
                <td><StatusTag :status="u.status" /></td>
                <td class="small muted">{{ formatDateTime(u.lastLoginAt) }}</td>
                <td class="right">
                  <div class="row end" style="gap: 6px; flex-wrap: nowrap">
                    <button class="btn btn--sm" @click="showReset = u">重置密码</button>
                    <button class="btn btn--sm" :class="u.status === 'active' ? 'btn--danger' : ''" @click="toggle(u)">
                      {{ u.status === 'active' ? '停用' : '启用' }}
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="table-wrap">
          <table class="tbl">
            <thead><tr><th>姓名</th><th>准考证号</th><th>班级</th><th>状态</th></tr></thead>
            <tbody>
              <tr v-for="u in students.filter((s) => !keyword || s.name.includes(keyword) || s.ticketNo.includes(keyword))" :key="u.id">
                <td class="strong">{{ u.name }}</td>
                <td class="mono">{{ u.ticketNo }}</td>
                <td>{{ u.className ?? '—' }}</td>
                <td><StatusTag :status="u.status" /></td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <AppModal v-if="showCreate" title="新建教职工账号" @close="showCreate = false">
      <div class="stack">
        <div class="form-grid">
          <div class="field">
            <label>姓名</label>
            <input v-model="newStaff.name" class="input" />
          </div>
          <div class="field">
            <label>角色</label>
            <select v-model="newStaff.role" class="input">
              <option value="teacher">教师</option>
              <option value="school_admin">学校管理员</option>
              <option value="super_admin">超级管理员</option>
            </select>
          </div>
          <div class="field">
            <label>登录名</label>
            <input v-model="newStaff.loginName" class="input mono" placeholder="如：teacher02" />
          </div>
          <div class="field">
            <label>初始密码</label>
            <input v-model="newStaff.password" type="password" class="input" placeholder="至少 8 位" />
          </div>
        </div>
        <div class="banner">新账号首次登录后会被要求修改密码。</div>
      </div>
      <template #footer>
        <button class="btn" @click="showCreate = false">取消</button>
        <button class="btn btn--primary" :disabled="submitting" @click="createStaff">创建</button>
      </template>
    </AppModal>

    <AppModal v-if="showReset" :title="`重置密码 · ${showReset.name}`" @close="showReset = null">
      <div class="stack">
        <div class="field">
          <label>新密码</label>
          <input v-model="newPassword" type="password" class="input" placeholder="至少 8 位" />
        </div>
        <div class="banner banner--warn">重置会写入审计日志；该账号下次登录需修改密码。</div>
      </div>
      <template #footer>
        <button class="btn" @click="showReset = null">取消</button>
        <button class="btn btn--primary" :disabled="submitting" @click="resetPassword">确认重置</button>
      </template>
    </AppModal>
  </div>
</template>
