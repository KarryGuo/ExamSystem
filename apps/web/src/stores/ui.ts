import { defineStore } from 'pinia';
import { ref } from 'vue';

export interface Toast {
  id: number;
  type: 'info' | 'ok' | 'warn' | 'bad';
  text: string;
}

let seq = 0;

export const useUiStore = defineStore('ui', () => {
  const toasts = ref<Toast[]>([]);

  function push(text: string, type: Toast['type'] = 'info', ttl = 4200) {
    const id = ++seq;
    toasts.value.push({ id, type, text });
    window.setTimeout(() => {
      toasts.value = toasts.value.filter((t) => t.id !== id);
    }, ttl);
  }

  function remove(id: number) {
    toasts.value = toasts.value.filter((t) => t.id !== id);
  }

  return { toasts, push, remove };
});
