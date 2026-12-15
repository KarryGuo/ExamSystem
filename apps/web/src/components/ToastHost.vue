<script setup lang="ts">
import { useUiStore } from '../stores/ui';

const ui = useUiStore();
</script>

<template>
  <div class="toast-host" aria-live="polite">
    <div v-for="t in ui.toasts" :key="t.id" class="toast" :class="`toast--${t.type}`" @click="ui.remove(t.id)">
      {{ t.text }}
    </div>
  </div>
</template>
