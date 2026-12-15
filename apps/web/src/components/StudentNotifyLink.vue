<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import { request } from '../lib/api';

const route = useRoute();
const unread = ref(0);

onMounted(async () => {
  try {
    const res = await request<{ unreadCount: number }>('/student/notifications?limit=1');
    unread.value = res.unreadCount;
  } catch {
    // 未完成身份校验时不展示未读数，不影响页面
  }
});
</script>

<template>
  <RouterLink :to="`/student/${route.params.examId}/notifications`" class="btn btn--ghost btn--sm notify-link">
    消息<template v-if="unread > 0"> · {{ unread }}</template>
  </RouterLink>
</template>
