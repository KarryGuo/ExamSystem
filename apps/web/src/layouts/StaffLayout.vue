<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useStaffStore } from '../stores/staff';
import { serverNow } from '../lib/api';

const route = useRoute();
const router = useRouter();
const staff = useStaffStore();
const clock = ref('');
let timer: number | undefined;

onMounted(async () => {
  await staff.ensure();
  const tick = () => {
    clock.value = new Date(serverNow()).toLocaleTimeString('zh-CN', { hour12: false });
  };
  tick();
  timer = window.setInterval(tick, 1000);
});
onUnmounted(() => {
  if (timer) window.clearInterval(timer);
});

const teacherNav = [
  { to: '/teacher/papers', label: '试卷管理', idx: 'T1-T2', match: '/teacher/papers' },
  { to: '/teacher/classes', label: '班级与名单', idx: 'T3', match: '/teacher/classes' },
  { to: '/teacher/exams', label: '考试与监控', idx: 'T4-T5', match: '/teacher/exams' },
  { to: '/teacher/settings', label: '风控默认值', idx: 'T8', match: '/teacher/settings' },
];
const adminNav = [
  { to: '/admin', label: '全局看板', idx: 'A1', match: '/admin' },
  { to: '/admin/org', label: '组织与班级', idx: 'A2', match: '/admin/org' },
  { to: '/admin/accounts', label: '账号与角色', idx: 'A3', match: '/admin/accounts' },
  { to: '/admin/audit', label: '审计日志', idx: 'A4', match: '/admin/audit' },
  { to: '/admin/results', label: '成绩改分', idx: 'A7', match: '/admin/results' },
  { to: '/admin/sampling', label: '抽查复核', idx: 'A5', match: '/admin/sampling' },
  { to: '/admin/settings', label: '系统与保留', idx: 'A6', match: '/admin/settings' },
];

const nav = computed(() => (staff.isAdmin ? adminNav : teacherNav));
const mobileNav = computed(() => nav.value.slice(0, 5));
const section = computed(() => {
  const found = [...teacherNav, ...adminNav].find((n) => route.path.startsWith(n.match));
  return found?.label ?? '工作台';
});

function isOn(match: string) {
  return match === '/admin' ? route.path === '/admin' : route.path.startsWith(match);
}

async function logout() {
  await staff.logout();
  router.replace('/staff/login');
}
</script>

<template>
  <div class="staff-shell">
    <aside class="rail">
      <div class="rail__brand">
        <div class="mark">考</div>
        <h1>考试系统</h1>
        <p>EXAMINATION · 2026</p>
      </div>
      <nav class="rail__nav">
        <div v-if="staff.isAdmin" class="rail__group">管理域</div>
        <template v-if="staff.isAdmin">
          <RouterLink v-for="n in adminNav" :key="n.to" :to="n.to" class="rail__link" :class="{ 'is-on': isOn(n.match) }">
            <span class="idx">{{ n.idx }}</span>{{ n.label }}
          </RouterLink>
        </template>
        <div class="rail__group">教学运营</div>
        <RouterLink v-for="n in teacherNav" :key="n.to" :to="n.to" class="rail__link" :class="{ 'is-on': isOn(n.match) }">
          <span class="idx">{{ n.idx }}</span>{{ n.label }}
        </RouterLink>
        <div class="rail__group">入口</div>
        <RouterLink to="/student" class="rail__link"><span class="idx">S</span>学生端预览</RouterLink>
      </nav>
      <div class="rail__foot">
        <div class="who">{{ staff.user?.name ?? '—' }}</div>
        <div>{{ staff.roleLabel }}</div>
        <a @click="logout">退出登录 →</a>
      </div>
    </aside>

    <div class="staff-main">
      <header class="staff-top">
        <span class="crumb">WORKSPACE / {{ section }}</span>
        <div class="spacer" />
        <span class="pill desktop-only">服务端 <b class="mono">{{ clock }}</b></span>
        <RouterLink to="/student" class="btn btn--ghost btn--sm desktop-only">学生入口</RouterLink>
      </header>
      <div class="staff-body">
        <RouterView :key="route.fullPath" />
      </div>
    </div>

    <nav class="mobile-nav">
      <RouterLink v-for="n in mobileNav" :key="n.to" :to="n.to" :class="{ 'is-on': isOn(n.match) }">{{ n.label }}</RouterLink>
    </nav>
  </div>
</template>
