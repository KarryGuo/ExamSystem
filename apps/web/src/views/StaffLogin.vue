<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useStaffStore } from '../stores/staff';
import { errorMessage } from '../lib/api';

const router = useRouter();
const route = useRoute();
const staff = useStaffStore();

const loginName = ref('');
const password = ref('');
const error = ref('');
const loading = ref(false);

onMounted(async () => {
  const user = await staff.ensure();
  if (user) router.replace(user.mustChangePassword ? '/staff/change-password' : (route.query.next as string) || staff.homePath);
});

async function submit() {
  error.value = '';
  if (!loginName.value || !password.value) {
    error.value = '请输入账号与密码';
    return;
  }
  loading.value = true;
  try {
    const user = await staff.login(loginName.value.trim(), password.value);
    if (user.mustChangePassword) {
      router.replace({ path: '/staff/change-password', query: { next: route.query.next as string | undefined } });
      return;
    }
    const next = (route.query.next as string) || (user.role === 'teacher' ? '/teacher/exams' : '/admin');
    router.replace(next);
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="login-page">
    <section class="login-page__left">
      <div class="eyebrow" style="color: rgba(255,255,255,.42)">STAFF CONSOLE · 2026</div>
      <h1>考试工作台</h1>
      <p>试卷、考试、阅卷与成绩在同一条数据链路上。所有关键动作留痕，所有分数可追溯。</p>
      <ul>
        <li><span class="mono">01</span> 开考即快照，试卷与名单在发布时冻结</li>
        <li><span class="mono">02</span> 服务端时间为权威，截止即强制收卷</li>
        <li><span class="mono">03</span> AI 建议分仅作参考，差异必复核</li>
      </ul>
    </section>
    <section class="login-page__right">
      <div class="login-box">
        <div class="wordmark"><b>考试系统</b><span>EXAMINATION</span></div>
        <h2 class="h2 mt-16">教职工登录</h2>
        <p class="hint">使用学校分配的账号进入。首次登录后请及时修改密码。</p>
        <form class="stack mt-24" @submit.prevent="submit">
          <div class="field">
            <label class="label">登录名</label>
            <input v-model="loginName" class="input" autocomplete="username" placeholder="如 teacher01" />
          </div>
          <div class="field">
            <label class="label">密码</label>
            <input v-model="password" class="input" type="password" autocomplete="current-password" placeholder="请输入密码" />
          </div>
          <div v-if="error" class="banner banner--bad">{{ error }}</div>
          <button class="btn btn--primary btn--lg btn--block" type="submit" :disabled="loading">
            {{ loading ? '登录中…' : '登录工作台' }}
          </button>
        </form>
        <div class="demo-box">
          <div class="eyebrow">DEMO ACCOUNTS</div>
          <div class="demo-row"><span>教师</span><b class="mono">teacher01 / Exam@2026</b></div>
          <div class="demo-row"><span>管理</span><b class="mono">admin / Exam@2026</b></div>
          <p class="hint">演示账号与数据均为虚构，请勿录入真实考生信息。</p>
        </div>
        <RouterLink to="/" class="back">← 返回首页</RouterLink>
      </div>
    </section>
  </div>
</template>

<style scoped>
.login-page{ min-height:100vh; display:grid; grid-template-columns:minmax(0,1fr) minmax(420px,520px); background:#fff; }
.login-page__left{ background:var(--navy-900); color:#fff; padding:8vh 5vw; display:flex; flex-direction:column; justify-content:center; }
.login-page__left h1{ font-family:var(--serif); font-size:clamp(36px,4vw,54px); margin:18px 0 0; line-height:1.1; }
.login-page__left p{ color:rgba(255,255,255,.6); font-size:13px; line-height:1.85; max-width:440px; margin-top:18px; }
.login-page__left ul{ list-style:none; padding:0; margin:36px 0 0; border-top:1px solid rgba(255,255,255,.15); max-width:460px; }
.login-page__left li{ padding:13px 0; border-bottom:1px solid rgba(255,255,255,.1); font-size:11.5px; color:rgba(255,255,255,.66); }
.login-page__left li .mono{ color:rgba(255,255,255,.34); margin-right:10px; font-size:10px; }
.login-page__right{ display:flex; align-items:center; padding:40px; }
.login-box{ width:100%; max-width:360px; margin:0 auto; }
.demo-box{ margin-top:26px; border:1px solid var(--line); background:var(--bg-2); padding:14px; }
.demo-row{ display:flex; justify-content:space-between; gap:10px; font-size:11px; color:var(--fg-2); padding:4px 0; }
.demo-box .hint{ margin:8px 0 0; }
.back{ display:inline-block; margin-top:20px; font-size:11px; color:var(--fg-3); text-decoration:none; }
.back:hover{ color:var(--fg); }
@media (max-width:900px){
  .login-page{ grid-template-columns:1fr; }
  .login-page__left{ padding:32px 22px; }
  .login-page__left ul{ display:none; }
  .login-page__right{ padding:26px 20px 40px; align-items:flex-start; }
}
</style>
