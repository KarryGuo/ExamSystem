<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { errorMessage, formatDateTime, request, upload } from '../../lib/api';
import { useUiStore } from '../../stores/ui';
import StatusTag from '../../components/StatusTag.vue';

interface PaperItem {
  id: string;
  title: string;
  subject: string;
  fullScore: number;
  status: string;
  questionCount: number;
  currentVersionId: string | null;
  updatedAt: string;
}

const router = useRouter();
const ui = useUiStore();
const papers = ref<PaperItem[]>([]);
const loading = ref(true);
const uploading = ref(false);
const fileInput = ref<HTMLInputElement | null>(null);
const selectedFile = ref<File | null>(null);
const error = ref('');
const keyword = ref('');

async function load() {
  loading.value = true;
  error.value = '';
  try {
    papers.value = await request<PaperItem[]>('/teacher/papers');
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

onMounted(load);

function pickFile(event: Event) {
  const input = event.target as HTMLInputElement;
  selectedFile.value = input.files?.[0] ?? null;
}

async function doUpload() {
  if (!selectedFile.value) {
    error.value = '请选择 docx 或文字型 PDF 文件';
    return;
  }
  uploading.value = true;
  error.value = '';
  try {
    const res = await upload<{ paperId: string; parseJobId: string }>('/teacher/papers', selectedFile.value);
    ui.push('已上传，正在解析题目', 'ok');
    router.push(`/teacher/papers/${res.paperId}`);
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    uploading.value = false;
    if (fileInput.value) fileInput.value.value = '';
    selectedFile.value = null;
  }
}

const filtered = computed(() => {
  const kw = keyword.value.trim();
  if (!kw) return papers.value;
  return papers.value.filter((p) => p.title.includes(kw) || p.subject.includes(kw));
});

const statusLabel: Record<string, string> = { draft: '草稿', ready: '已启用', locked: '已锁定' };
</script>

<template>
  <div class="app-page">
    <div class="page-head">
      <div>
        <div class="eyebrow">T1 · PAPER INTAKE</div>
        <h1 class="h1">试卷管理</h1>
        <p class="sub">
          上传 docx 或文字型 PDF 后由解析服务切题，您在详情页逐题校对题干、选项、答案与采分点；启用后生成不可变版本，被考试引用后锁定。
        </p>
      </div>
      <div class="actions">
        <button class="btn" @click="load">刷新</button>
      </div>
    </div>

    <section class="panel">
      <div class="panel__hd">
        <h3>上传新试卷</h3>
        <span class="hint">仅支持 docx / 文字型 PDF，单文件 ≤ 20MB；扫描件暂不支持</span>
      </div>
      <div class="panel__bd">
        <div class="upload-row">
          <input ref="fileInput" type="file" accept=".docx,.pdf" class="input" @change="pickFile" />
          <button class="btn btn--primary" :disabled="uploading || !selectedFile" @click="doUpload">
            {{ uploading ? '上传中…' : '上传并解析' }}
          </button>
        </div>
        <div v-if="error" class="banner banner--bad mt-16">{{ error }}</div>
        <div class="banner mt-16">
          提示：解析只做辅助切题，最终以校对页确认的内容为准；启用版本后如需修改，请「新建版本」复制草稿，不影响已发布考试。
        </div>
      </div>
    </section>

    <section class="panel">
      <div class="panel__hd">
        <h3>试卷列表</h3>
        <span class="hint">共 {{ papers.length }} 份</span>
        <div class="right">
          <input v-model="keyword" class="input is-sm" style="width: 200px" placeholder="按标题 / 学科筛选" />
        </div>
      </div>
      <div class="panel__bd is-flush">
        <div v-if="loading" class="panel__bd"><div class="skeleton" /><div class="skeleton mt-8" style="width: 70%" /></div>
        <div v-else-if="filtered.length === 0" class="empty">
          <div class="h3">还没有试卷</div>
          <p>先上传一份试卷，解析完成后即可校对并启用。</p>
        </div>
        <div v-else class="table-wrap">
          <table class="tbl">
            <thead>
              <tr>
                <th>试卷</th><th>学科</th><th class="num">题目</th><th class="num">满分</th><th>状态</th><th>更新时间</th><th></th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="p in filtered" :key="p.id" class="is-click" @click="router.push(`/teacher/papers/${p.id}`)">
                <td>
                  <div class="strong">{{ p.title }}</div>
                  <div class="small muted mono">{{ p.id.slice(0, 8) }}</div>
                </td>
                <td>{{ p.subject }}</td>
                <td class="num">{{ p.questionCount }}</td>
                <td class="num">{{ p.fullScore }}</td>
                <td><StatusTag :status="p.status" :label="statusLabel[p.status] ?? p.status" /></td>
                <td class="small muted">{{ formatDateTime(p.updatedAt) }}</td>
                <td class="right"><span class="small">校对 →</span></td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.upload-row{ display:flex; gap:10px; align-items:center; flex-wrap:wrap; }
.upload-row .input{ max-width:420px; }
</style>
