<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { request, formatDay, formatTime, errorMessage } from '../../lib/api';
import type { StatusTag } from '../../components/StatusTag.vue';
import StatusTagComp from '../../components/StatusTag.vue';

interface PublicExam {
  id: string;
  title: string;
  subject: string;
  startAt: string;
  endAt: string;
  durationMin: number;
  status: string;
  entryOpen: boolean;
}

const exams = ref<PublicExam[]>([]);
const loading = ref(true);
const error = ref('');

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const res = await request<{ items: PublicExam[] }>('/public/exams');
    exams.value = res.items;
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="home">
    <header class="stu-top">
      <div class="wordmark"><b>考试系统</b><span>STUDENT</span></div>
      <div class="spacer" />
      <RouterLink to="/query" class="btn btn--ghost btn--sm">成绩查询</RouterLink>
      <RouterLink to="/" class="btn btn--ghost btn--sm">返回首页</RouterLink>
    </header>

    <main class="home__main">
      <div class="eyebrow">STUDENT ENTRY · 2026</div>
      <h1 class="h1">选择考试场次</h1>
      <p class="home__lead">
        请选择教师发布的考试，输入姓名、准考证号与口令进入。开考后请保持网络稳定；同一账号仅允许一台设备在线。
      </p>

      <div v-if="loading" class="grid g-3 mt-24">
        <div v-for="i in 3" :key="i" class="panel"><div class="panel__bd"><div class="skeleton" style="width: 40%" /><div class="skeleton mt-16" style="width: 80%" /><div class="skeleton mt-8" style="width: 60%" /></div></div>
      </div>
      <div v-else-if="error" class="banner banner--bad mt-24">{{ error }}</div>
      <div v-else-if="exams.length === 0" class="empty panel mt-24">
        <div class="h3">当前没有可进入的考试</div>
        <p>请等待教师发布考试，或联系监考教师确认场次。</p>
      </div>
      <div v-else class="grid g-3 mt-24">
        <article v-for="exam in exams" :key="exam.id" class="exam-card">
          <div class="row between">
            <span class="eyebrow">{{ exam.subject }}</span>
            <StatusTagComp :status="exam.status" />
          </div>
          <h2>{{ exam.title }}</h2>
          <div class="exam-card__meta">
            <div><span>日期</span><b class="mono">{{ formatDay(exam.startAt) }}</b></div>
            <div><span>开考</span><b class="mono">{{ formatTime(exam.startAt) }}</b></div>
            <div><span>时长</span><b class="mono">{{ exam.durationMin }} 分钟</b></div>
          </div>
          <RouterLink :to="`/student/${exam.id}/entry`" class="btn" :class="exam.entryOpen ? 'btn--primary' : ''">
            {{ exam.entryOpen ? '进入考试 →' : exam.status === 'ended' ? '查看成绩 / 详情' : '查看详情' }}
          </RouterLink>
        </article>
      </div>

      <section class="demo panel mt-24">
        <div class="panel__hd"><h3>演示账号</h3><span class="hint">数据均为虚构</span></div>
        <div class="panel__bd demo-grid">
          <div>
            <span class="k">进行中 · 数据结构</span>
            <div class="mono">陈知远 / 2024103001</div>
            <div class="mono">周砚 / 2024103006</div>
            <div class="hint">口令 K7M2QP · 已有作答现场可用陈知远</div>
          </div>
          <div>
            <span class="k">已发布成绩 · 线性代数</span>
            <div class="mono">白露 / 2024105001</div>
            <div class="hint">口令 M4QX7B · 结束场次可查看成绩</div>
          </div>
          <div>
            <span class="k">规则提示</span>
            <div class="hint">默认开考 15 分钟后禁止入场（以本场设置为准）；迟到不补时；开考 30 分钟内不可交卷。</div>
          </div>
        </div>
      </section>
    </main>
  </div>
</template>

<style scoped>
.home{ min-height:100vh; background:var(--bg); }
.home__main{ max-width:1180px; margin:0 auto; padding:46px 24px 80px; }
.home__lead{ max-width:720px; color:var(--fg-2); font-size:13px; line-height:1.85; margin-top:14px; }
.exam-card{ background:#fff; border:1px solid var(--line); padding:22px; display:flex; flex-direction:column; gap:12px; }
.exam-card h2{ font-family:var(--serif); font-size:21px; margin:0; font-weight:700; }
.exam-card__meta{ display:grid; grid-template-columns:repeat(3,1fr); gap:8px; border-top:1px solid var(--line); border-bottom:1px solid var(--line); padding:12px 0; }
.exam-card__meta span{ display:block; font-family:var(--mono); font-size:8.5px; letter-spacing:.12em; color:var(--fg-3); text-transform:uppercase; }
.exam-card__meta b{ font-weight:500; font-size:11.5px; }
.exam-card .btn{ align-self:flex-start; }
.demo-grid{ display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:20px; }
.demo-grid .k{ display:block; font-family:var(--mono); font-size:9px; letter-spacing:.12em; color:var(--fg-3); text-transform:uppercase; margin-bottom:7px; }
.demo-grid .mono{ font-size:11.5px; line-height:1.8; }
@media (max-width:900px){
  .home__main{ padding:26px 16px 60px; }
  .demo-grid{ grid-template-columns:1fr; }
  .exam-card__meta{ grid-template-columns:repeat(3,1fr); }
}
</style>
