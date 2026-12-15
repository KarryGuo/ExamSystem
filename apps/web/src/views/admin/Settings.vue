<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { errorMessage, formatDateTime, request } from '../../lib/api';
import { useUiStore } from '../../stores/ui';
import StatusTag from '../../components/StatusTag.vue';

interface ConfigsData {
  configs: Record<string, any>;
  admission: { passwordMinLength: number; failThreshold: number; lockMinutes: number };
  ai: { provider: string; model: string; modelVersion: string; dataPolicyVersion: string; billing: string; redaction: string; trace: string };
  noticeVersion: string;
}
interface Retention {
  id: string;
  dataType: string;
  retentionMonths: number | null;
  autoDelete: boolean;
  archiveRequired: boolean;
  updatedAt: string;
  note: string;
}
interface DryRun {
  generatedAt: string;
  policies: Array<{ dataType: string; retentionMonths: number | null; cutoffAt?: string; eligible: number; skipped: boolean; reason?: string }>;
}
interface DeletionJob {
  id: string;
  dataType: string;
  cutoffAt: string | null;
  status: string;
  deletedCount: number | null;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  operatorName: string | null;
}

const ui = useUiStore();
const data = ref<ConfigsData | null>(null);
const retention = ref<Retention[]>([]);
const jobs = ref<DeletionJob[]>([]);
const dryRun = ref<DryRun | null>(null);
const loading = ref(true);
const error = ref('');
const drafts = ref<Record<string, string>>({});
const savingKey = ref('');
const runForm = ref<{ dataType: 'answers' | 'results' | 'behavior_events' | 'audit_logs'; reason: string; confirm: boolean }>({
  dataType: 'answers',
  reason: '',
  confirm: false,
});
const running = ref(false);

const typeLabel: Record<string, string> = {
  answers: '答卷作答',
  results: '成绩记录',
  behavior_events: '行为数据',
  audit_logs: '审计日志',
};

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const [c, r, j] = await Promise.all([
      request<ConfigsData>('/admin/configs'),
      request<{ items: Retention[] }>('/admin/retention-policies'),
      request<{ items: DeletionJob[] }>('/admin/deletion-jobs'),
    ]);
    data.value = c;
    retention.value = r.items;
    jobs.value = j.items;
    drafts.value = {};
    for (const [k, v] of Object.entries(c.configs)) drafts.value[k] = JSON.stringify(v, null, 2);
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

onMounted(load);

async function saveConfig(key: string) {
  savingKey.value = key;
  error.value = '';
  try {
    let parsed: unknown;
    try {
      parsed = JSON.parse(drafts.value[key]);
    } catch {
      error.value = `${key} 不是合法 JSON`;
      return;
    }
    await request(`/admin/configs/${key}`, { method: 'PUT', body: { value: parsed } });
    ui.push(`${key} 已保存`, 'ok');
    await load();
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    savingKey.value = '';
  }
}

async function saveRetention(row: Retention) {
  try {
    await request(`/admin/retention-policies/${row.dataType}`, {
      method: 'PUT',
      body: {
        retentionMonths: row.retentionMonths === null ? null : Number(row.retentionMonths),
        autoDelete: row.autoDelete,
        archiveRequired: row.archiveRequired,
      },
    });
    ui.push('保留策略已更新', 'ok');
    await load();
  } catch (err) {
    error.value = errorMessage(err);
  }
}

async function preview() {
  try {
    dryRun.value = await request<DryRun>('/admin/deletion-jobs/dry-run', { method: 'POST' });
  } catch (err) {
    error.value = errorMessage(err);
  }
}

async function runDeletion() {
  if (!runForm.value.confirm) {
    error.value = '需勾选二次确认';
    return;
  }
  if (runForm.value.reason.trim().length < 2) {
    error.value = '请填写清理原因';
    return;
  }
  running.value = true;
  error.value = '';
  try {
    const res = await request<{ deleted: number }>('/admin/deletion-jobs/run', {
      method: 'POST',
      body: { ...runForm.value, reason: runForm.value.reason.trim() },
    });
    ui.push(`清理完成，处理 ${res.deleted} 条记录`, 'ok');
    runForm.value.confirm = false;
    await load();
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    running.value = false;
  }
}
</script>

<template>
  <div class="app-page">
    <div class="page-head">
      <div>
        <div class="eyebrow">A6 · SYSTEM & RETENTION</div>
        <h1 class="h1">系统与保留</h1>
        <p class="sub">
          系统配置按学校生效并写入审计；保留策略默认答卷与成绩 12 个月、行为数据 1 学年、审计日志 3 年，均可调整。清理需先预览、再填写原因并二次确认。
        </p>
      </div>
      <div class="actions"><button class="btn" @click="load">刷新</button></div>
    </div>

    <div v-if="error" class="banner banner--bad">{{ error }}</div>

    <div v-if="loading" class="panel"><div class="panel__bd"><div class="skeleton" /></div></div>

    <template v-else>
      <div class="split">
        <section class="panel">
          <div class="panel__hd"><h3>系统配置</h3><span class="hint">值为 JSON，保存前会校验格式</span></div>
          <div class="panel__bd stack">
            <div v-if="Object.keys(drafts).length === 0" class="empty">暂无自定义配置</div>
            <div v-for="(text, key) in drafts" :key="key" class="field">
              <div class="row between">
                <label class="mono">{{ key }}</label>
                <button class="btn btn--sm" :disabled="savingKey === key" @click="saveConfig(String(key))">
                  {{ savingKey === key ? '保存中…' : '保存' }}
                </button>
              </div>
              <textarea v-model="drafts[key]" class="input mono" rows="6" />
            </div>
          </div>
        </section>

        <section class="panel">
          <div class="panel__hd"><h3>运行参数</h3><span class="hint">只读</span></div>
          <div class="panel__bd">
            <div class="kv">
              <dt>须知版本</dt><dd class="mono">{{ data?.noticeVersion }}</dd>
              <dt>口令策略</dt><dd>最少 {{ data?.admission.passwordMinLength }} 位 · 连续失败 {{ data?.admission.failThreshold }} 次锁定 {{ data?.admission.lockMinutes }} 分钟</dd>
              <dt>AI 提供方</dt><dd class="mono">{{ data?.ai.provider }} / {{ data?.ai.model }}</dd>
              <dt>模型版本</dt><dd class="mono">{{ data?.ai.modelVersion }}</dd>
              <dt>数据政策</dt><dd class="mono">{{ data?.ai.dataPolicyVersion }}</dd>
              <dt>身份剥离</dt><dd class="small">{{ data?.ai.redaction }}</dd>
              <dt>调用留痕</dt><dd class="small">{{ data?.ai.trace }}</dd>
            </div>
          </div>
        </section>
      </div>

      <section class="panel">
        <div class="panel__hd"><h3>保留策略</h3><span class="hint">到期自动清理需显式开启</span></div>
        <div class="panel__bd is-flush">
          <div class="table-wrap">
            <table class="tbl">
              <thead><tr><th>数据类型</th><th class="num">保留月数</th><th>自动清理</th><th>需归档</th><th>说明</th><th></th></tr></thead>
              <tbody>
                <tr v-for="r in retention" :key="r.id">
                  <td class="strong">{{ typeLabel[r.dataType] ?? r.dataType }}</td>
                  <td class="num">
                    <input v-model.number="r.retentionMonths" type="number" min="1" max="120" class="input is-sm" style="width: 90px" />
                  </td>
                  <td><label class="check"><input v-model="r.autoDelete" type="checkbox" /></label></td>
                  <td><label class="check"><input v-model="r.archiveRequired" type="checkbox" /></label></td>
                  <td class="small muted">{{ r.note }}</td>
                  <td class="right"><button class="btn btn--sm" @click="saveRetention(r)">保存</button></td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <div class="split">
        <section class="panel">
          <div class="panel__hd"><h3>清理预览</h3><div class="right"><button class="btn btn--sm" @click="preview">生成预览</button></div></div>
          <div class="panel__bd">
            <div v-if="!dryRun" class="hint">预览只统计到期记录数量，不删除数据。</div>
            <div v-else class="stack">
              <div class="hint">生成于 {{ formatDateTime(dryRun.generatedAt) }}</div>
              <div v-for="p in dryRun.policies" :key="p.dataType" class="row between small">
                <span>{{ typeLabel[p.dataType] ?? p.dataType }}</span>
                <span class="mono">{{ p.skipped ? '跳过' : `${p.eligible} 条` }}</span>
              </div>
            </div>
          </div>
        </section>

        <section class="panel">
          <div class="panel__hd"><h3>执行清理</h3><span class="hint">不可撤销</span></div>
          <div class="panel__bd stack">
            <div class="field">
              <label>数据类型</label>
              <select v-model="runForm.dataType" class="input">
                <option value="answers">答卷作答</option>
                <option value="results">成绩记录</option>
                <option value="behavior_events">行为数据</option>
                <option value="audit_logs">审计日志</option>
              </select>
            </div>
            <div class="field">
              <label>清理原因</label>
              <input v-model="runForm.reason" class="input" placeholder="如：按保留策略清理上一学年数据" />
            </div>
            <label class="check"><input v-model="runForm.confirm" type="checkbox" /><span>我已确认影响范围，理解清理不可撤销</span></label>
            <div class="row end">
              <button class="btn btn--danger" :disabled="running" @click="runDeletion">{{ running ? '执行中…' : '执行清理' }}</button>
            </div>
          </div>
        </section>
      </div>

      <section class="panel">
        <div class="panel__hd"><h3>清理记录</h3></div>
        <div class="panel__bd is-flush">
          <div v-if="jobs.length === 0" class="empty">暂无清理记录</div>
          <div v-else class="table-wrap">
            <table class="tbl">
              <thead><tr><th>数据类型</th><th>截止时间</th><th>状态</th><th class="num">删除数</th><th>操作人</th><th>开始</th></tr></thead>
              <tbody>
                <tr v-for="j in jobs" :key="j.id">
                  <td>{{ typeLabel[j.dataType] ?? j.dataType }}</td>
                  <td class="small mono">{{ formatDateTime(j.cutoffAt) }}</td>
                  <td><StatusTag :status="j.status" /></td>
                  <td class="num">{{ j.deletedCount ?? '—' }}</td>
                  <td class="small">{{ j.operatorName ?? '—' }}</td>
                  <td class="small muted">{{ formatDateTime(j.startedAt) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </template>
  </div>
</template>
