<script setup lang="ts">
import { useRoute } from 'vue-router';
import ToastHost from './components/ToastHost.vue';

const route = useRoute();
</script>

<template>
  <RouterView :key="route.fullPath" />
  <ToastHost />
</template>
