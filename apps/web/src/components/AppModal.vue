<script setup lang="ts">
defineProps<{ title: string; wide?: boolean }>();
const emit = defineEmits<{ close: [] }>();
</script>

<template>
  <div class="app-modal-mask" @mousedown.self="emit('close')">
    <div class="app-modal" :class="{ 'is-wide': wide }" role="dialog" aria-modal="true">
      <div class="app-modal__hd">
        <h3>{{ title }}</h3>
        <button class="x" type="button" aria-label="关闭" @click="emit('close')">×</button>
      </div>
      <div class="app-modal__bd"><slot /></div>
      <div v-if="$slots.footer" class="app-modal__ft"><slot name="footer" /></div>
    </div>
  </div>
</template>
