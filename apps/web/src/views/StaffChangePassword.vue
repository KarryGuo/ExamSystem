<script setup lang="ts">
import { ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { errorMessage, request } from '../lib/api';
import { useStaffStore } from '../stores/staff';

const route = useRoute();
const router = useRouter();
const staff = useStaffStore();
const currentPassword = ref('');
const newPassword = ref('');
const confirmPassword = ref('');
const error = ref('');
const loading = ref(false);

async function submit() {
  error.value = '';
  if (!currentPassword.value || !newPassword.value) {
    error.value = '请填写当前密码与新密码';
    return;
  }
  if (newPassword.value.length < 8) {
    error.value = '新密码至少 8 位';
    return;
  }
  if (newPassword.value !== confirmPassword.value) {
    error.value = '两次输入的新密码不一致';
    return;
  }
  if (newPassword.value === currentPassword.value) {
    error.value = '新密码不能与当前密码相同';
    return;
  }
  loading.value = true;
  try {
    await request('/staff/auth/change-password', {
      method: 'POST',
      body: { currentPassword: currentPassword.value, newPassword: newPassword.value },
    });
    if (staff.user) staff.user.mustChangePassword = false;
    const next = (route.query.next as string) || staff.homePath;
    router.replace(next);
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

async function logout() {
  await staff.logout();
  router.replace('/staff/login');
}
</script>

<template>
  <div class="login-page">
    <section class="login-page__left">
      <div class="eyebrow" style="color: rgba(255,255,255,.42)">SECURITY · FIRST LOGIN</div>
      <h1>先设置新密码</h1>
      <p>首次登录或管理员重置密码后，需要先修改密码才能进入工作台。请勿使用学校统一发放的初始密码继续使用。</p>
      <ul>
        <li><span class="mono">01</span> 新密码至少 8 位</li>
        <li><span class="mono">02</span> 不得与当前密码相同</li>
        <li><span class="mono">03</span> 修改动作会写入审计日志</li>
      </ul>
    </section>
    <section class="login-page__right">
      <div class="login-box">
        <div class="wordmark"><b>考试系统</b><span>EXAMINATION</span></div>
        <h2 class="h2 mt-16">修改密码</h2>
        <p class="hint">账号：{{ staff.user?.name ?? '—' }}</p>
        <form class="stack mt-24" @submit.prevent="submit">
          <div class="field">
            <label class="label">当前密码</label>
            <input v-model="currentPassword" class="input" type="password" autocomplete="current-password" placeholder="请输入当前密码" />
          </div>
          <div class="field">
            <label class="label">新密码</label>
            <input v-model="newPassword" class="input" type="password" autocomplete="new-password" placeholder="至少 8 位" />
          </div>
          <div class="field">
            <label class="label">确认新密码</label>
            <input v-model="confirmPassword" class="input" type="password" autocomplete="new-password" placeholder="再次输入新密码" />
          </div>
          <div v-if="error" class="banner banner--bad">{{ error }}</div>
          <button class="btn btn--primary btn--lg btn--block" type="submit" :disabled="loading">
            {{ loading ? '提交中…' : '保存并进入工作台' }}
          </button>
          <button class="btn btn--ghost btn--block" type="button" @click="logout">退出登录</button>
        </form>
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
@media (max-width:900px){
  .login-page{ grid-template-columns:1fr; }
  .login-page__left{ padding:32px 22px; }
  .login-page__left ul{ display:none; }
  .login-page__right{ padding:26px 20px 40px; align-items:flex-start; }
}
</style>
