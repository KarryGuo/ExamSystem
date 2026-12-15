<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import { errorMessage, formatDateTime, request } from '../../lib/api';

interface NoticeItem {
  id: string;
  type: string;
  title: string;
  body: string;
  read: boolean;
  readAt: string | null;
  createdAt: string;
}

const route = useRoute();
const examId = route.params.examId as string;
const items = ref<NoticeItem[]>([]);
const unreadCount = ref(0);
const loading = ref(true);
const error = ref('');

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const res = await request<{ items: NoticeItem[]; unreadCount: number }>('/student/notifications');
    items.value = res.items;
    unreadCount.value = res.unreadCount;
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

async function markRead(item: NoticeItem) {
  if (item.read) return;
  await request(`/student/notifications/${item.id}/read`, { method: 'POST' });
  item.read = true;
  item.readAt = new Date().toISOString();
  unreadCount.value = Math.max(0, unreadCount.value - 1);
}

async function markAll() {
  await request('/student/notifications/read-all', { method: 'POST' });
  for (const item of items.value) item.read = true;
  unreadCount.value = 0;
}

onMounted(load);
</script>

<template>
  <div>
    <header class="stu-top">
      <div class="wordmark"><b>考试系统</b><span>NOTIFICATIONS</span></div>
      <span class="exam-name"><b>站内消息</b></span>
      <div class="spacer" />
      <RouterLink :to="`/student/${examId}/result`" class="btn btn--ghost btn--sm">返回成绩页</RouterLink>
    </header>

    <main class="app-page" style="max-width: 900px">
      <div class="page-head">
        <div>
          <div class="eyebrow">STUDENT · INBOX</div>
          <h1 class="h1">站内消息</h1>
          <p class="sub">考前提醒、成绩发布与成绩更正会在这里通知。未读 {{ unreadCount }} 条。</p>
        </div>
        <button class="btn" :disabled="unreadCount === 0" @click="markAll">全部标为已读</button>
      </div>

      <div v-if="loading" class="panel"><div class="panel__bd"><div class="skeleton" style="width: 60%" /></div></div>
      <div v-else-if="error" class="banner banner--bad">{{ error }}</div>
      <div v-else-if="items.length === 0" class="empty panel"><div class="h3">暂无消息</div><p>考试发布、成绩发布后会在这里收到通知。</p></div>
      <div v-else class="stack">
        <article v-for="item in items" :key="item.id" class="panel" :style="item.read ? '' : 'border-left:3px solid var(--navy-700)'">
          <div class="panel__hd">
            <div class="row" style="gap: 8px; align-items: center">
              <span class="tag" :class="item.read ? 'tag--muted' : 'tag--accent'">{{ item.read ? '已读' : '未读' }}</span>
              <h3>{{ item.title }}</h3>
            </div>
            <span class="hint mono">{{ formatDateTime(item.createdAt) }}</span>
          </div>
          <div class="panel__bd">
            <p style="white-space: pre-wrap">{{ item.body }}</p>
            <button v-if="!item.read" class="btn btn--sm mt-8" @click="markRead(item)">标为已读</button>
          </div>
        </article>
      </div>
    </main>
  </div>
</template>
