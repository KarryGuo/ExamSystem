import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { request } from '../lib/api';

export interface StaffUser {
  id: string;
  name: string;
  role: 'teacher' | 'school_admin' | 'super_admin';
  schoolId?: string;
  mustChangePassword?: boolean;
}

export const useStaffStore = defineStore('staff', () => {
  const user = ref<StaffUser | null>(null);
  const loaded = ref(false);
  const loading = ref(false);

  const isAdmin = computed(() => user.value?.role === 'school_admin' || user.value?.role === 'super_admin');
  const roleLabel = computed(() => {
    if (user.value?.role === 'teacher') return '教师';
    if (user.value?.role === 'school_admin') return '学校管理员';
    if (user.value?.role === 'super_admin') return '超级管理员';
    return '';
  });
  const homePath = computed(() => (isAdmin.value ? '/admin' : '/teacher/exams'));
  const requiresPasswordChange = computed(() => Boolean(user.value?.mustChangePassword));
  const postLoginPath = computed(() => (requiresPasswordChange.value ? '/staff/change-password' : homePath.value));

  async function ensure(force = false): Promise<StaffUser | null> {
    if (loaded.value && !force) return user.value;
    if (loading.value) return user.value;
    loading.value = true;
    try {
      const res = await request<{ user: StaffUser }>('/staff/auth/me');
      user.value = res.user;
    } catch {
      user.value = null;
    } finally {
      loaded.value = true;
      loading.value = false;
    }
    return user.value;
  }

  async function login(loginName: string, password: string): Promise<StaffUser> {
    const res = await request<{ user: StaffUser }>('/staff/auth/login', {
      method: 'POST',
      body: { loginName, password },
    });
    user.value = res.user;
    loaded.value = true;
    return res.user;
  }

  async function logout() {
    await request('/staff/auth/logout', { method: 'POST' }).catch(() => undefined);
    user.value = null;
    loaded.value = true;
  }

  return { user, loaded, loading, isAdmin, roleLabel, homePath, requiresPasswordChange, postLoginPath, ensure, login, logout };
});
