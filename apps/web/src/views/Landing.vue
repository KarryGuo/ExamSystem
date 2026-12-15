<script setup lang="ts">
import { useStaffStore } from '../stores/staff';

const staff = useStaffStore();
</script>

<template>
  <div class="landing">
    <header class="landing__top">
      <div class="wordmark"><b>考试系统</b><span>EXAMINATION</span></div>
      <div class="spacer" />
      <RouterLink to="/student" class="btn btn--ghost btn--sm">学生入口</RouterLink>
      <RouterLink to="/staff/login" class="btn btn--primary btn--sm">教职工登录</RouterLink>
    </header>

    <main class="landing__main">
      <section class="landing__hero">
        <div class="eyebrow">EXAMINATION OPERATIONS · V0.6</div>
        <h1>让每一场考试，<br />都有据可查。</h1>
        <p>
          面向单所学校的在线考试平台：三端协同、服务端时间权威、交卷窗口与差异复核硬门禁。
          首版覆盖从试卷上传、组卷发布到在线作答、阅卷复核与成绩分析的全链路。
        </p>
        <div class="landing__metrics">
          <div><span class="k">DEPLOYMENT</span><b>单校私有化</b></div>
          <div><span class="k">PEAK</span><b>2,000 人 / 场</b></div>
          <div><span class="k">AUDIT</span><b>3 年保留</b></div>
        </div>
      </section>

      <section class="landing__roles">
        <RouterLink to="/student" class="role-card">
          <span class="role-card__idx">01 / STUDENT</span>
          <h2>学生端</h2>
          <p>姓名 + 准考证号 + 口令准入，单设备会话，自动保存与断线续答，交卷窗口内自主交卷。</p>
          <span class="role-card__go">进入考试 →</span>
        </RouterLink>
        <RouterLink to="/teacher/exams" class="role-card">
          <span class="role-card__idx">02 / TEACHER</span>
          <h2>教师端</h2>
          <p>试卷解析校对、采分点配置、班级名单导入、考试发布、考场监控、差异复核与成绩分析。</p>
          <span class="role-card__go">进入工作台 →</span>
        </RouterLink>
        <RouterLink to="/admin" class="role-card">
          <span class="role-card__idx">03 / ADMIN</span>
          <h2>管理端</h2>
          <p>账号与角色、组织班级、全局看板、审计日志、抽查复核与数据保留策略。</p>
          <span class="role-card__go">进入管理台 →</span>
        </RouterLink>
      </section>
    </main>

    <footer class="landing__foot">
      <span>临川第一中学（虚构演示）</span>
      <span>演示数据均为虚构，不含真实考生信息</span>
      <span class="mono">VUE 3 · POSTGRESQL · REDIS · OBJECT STORAGE</span>
    </footer>
  </div>
</template>

<style scoped>
.landing{ min-height:100vh; display:flex; flex-direction:column; background:var(--bg); }
.landing__top{ height:60px; display:flex; align-items:center; padding:0 34px; border-bottom:1px solid var(--line); background:#fff; gap:10px; }
.landing__main{ flex:1; display:grid; grid-template-columns:minmax(0,1.05fr) minmax(0,.95fr); }
.landing__hero{ background:var(--navy-900); color:#fff; padding:8vh 5vw 7vh; display:flex; flex-direction:column; justify-content:center; }
.landing__hero h1{ font-family:var(--serif); font-size:clamp(38px,4.4vw,60px); line-height:1.12; letter-spacing:.01em; margin:18px 0 0; }
.landing__hero p{ color:rgba(255,255,255,.62); font-size:13.5px; line-height:1.85; max-width:520px; margin:22px 0 0; }
.landing__hero .eyebrow{ color:rgba(255,255,255,.42); }
.landing__metrics{ display:flex; gap:44px; margin-top:44px; padding-top:22px; border-top:1px solid rgba(255,255,255,.16); }
.landing__metrics .k{ display:block; font-family:var(--mono); font-size:9px; letter-spacing:.16em; color:rgba(255,255,255,.38); }
.landing__metrics b{ display:block; margin-top:7px; font-family:var(--mono); font-size:15px; font-weight:500; color:#fff; }
.landing__roles{ padding:5vh 4vw; display:flex; flex-direction:column; justify-content:center; gap:12px; }
.role-card{ display:block; padding:26px 26px 22px; background:#fff; border:1px solid var(--line); text-decoration:none; color:inherit; transition:border-color .14s, transform .14s, box-shadow .14s; }
.role-card:hover{ border-color:var(--navy-700); transform:translateY(-2px); box-shadow:0 12px 30px rgba(10,26,43,.08); }
.role-card__idx{ font-family:var(--mono); font-size:9px; letter-spacing:.16em; color:var(--fg-3); }
.role-card h2{ font-family:var(--serif); font-size:23px; margin:10px 0 0; font-weight:700; }
.role-card p{ margin:9px 0 0; color:var(--fg-2); font-size:12px; line-height:1.75; max-width:430px; }
.role-card__go{ display:inline-block; margin-top:16px; font-family:var(--mono); font-size:10px; letter-spacing:.08em; color:var(--navy-700); }
.landing__foot{ display:flex; gap:26px; flex-wrap:wrap; padding:14px 34px; border-top:1px solid var(--line); font-size:10.5px; color:var(--fg-3); background:#fff; }
.landing__foot .mono{ margin-left:auto; }
@media (max-width:900px){
  .landing__main{ grid-template-columns:1fr; }
  .landing__hero{ padding:44px 22px 36px; }
  .landing__metrics{ gap:22px; flex-wrap:wrap; }
  .landing__roles{ padding:18px 14px 30px; }
  .landing__top{ padding:0 16px; }
  .landing__foot{ padding:14px 16px; gap:8px; }
  .landing__foot .mono{ margin-left:0; }
}
</style>
