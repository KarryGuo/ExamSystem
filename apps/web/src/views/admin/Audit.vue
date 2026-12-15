<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { errorMessage, formatDateTime, request } from '../../lib/api';

interface AuditRow {
  id: string;
  actorId: string | null;
  actorRole: string | null;
  action: string;
  objectType: string | null;
  objectId: string | null;
  examId: string | null;
  ip: string | null;
  result: string | null;
  before: any;
  after: any;
  occurredAt: string | null;
  hashSelf: string | null;
  hashPrev: string | null;
}

const rows = ref<AuditRow[]>([]);
const loading = ref(true);
const error = ref('');
const action = ref('');
const objectType = ref('');
const from = ref('');
const to = ref('');
const limit = ref(50);

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const res = await request<{ items: AuditRow[] }>('/admin/audit-logs', {
      query: {
        action: action.value || undefined,
        objectType: objectType.value || undefined,
        from: from.value ? `${from.value}T00:00:00` : undefined,
        to: to.value ? `${to.value}T23:59:59` : undefined,
        limit: limit.value,
      },
    });
    rows.value = res.items;
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

onMounted(load);

function shortHash(h: string | null): string {
  return h ? `${h.slice(0, 10)}…` : '—';
}

function json(v: unknown): string {
  if (v === null || v === undefined) return '—';
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}
</script>

<template>
  <div class="app-page">
    <div class="page-head">
      <div>
        <div class="eyebrow">A4 · AUDIT TRAIL</div>
        <h1 class="h1">审计日志</h1>
        <p class="sub">
          审计为追加写，记录操作者、对象、前后值与请求 ID；每校一条哈希链，便于校验是否被篡改。默认保留 3 年，可在系统配置中调整。
        </p>
      </div>
      <div class="actions"><button class="btn" @click="load">刷新</button></div>
    </div>

    <div v-if="error" class="banner banner--bad">{{ error }}</div>

    <section class="panel">
      <div class="panel__hd">
        <h3>筛选</h3>
        <div class="right">
          <input v-model="action" class="input is-sm" style="width: 160px" placeholder="动作，如 exam.publish" />
          <select v-model="objectType" class="input is-sm" style="width: 140px">
            <option value="">全部对象</option>
            <option value="exam">考试</option>
            <option value="paper">试卷</option>
            <option value="attempt">答卷</option>
            <option value="user">账号</option>
            <option value="class">班级</option>
            <option value="system_config">系统配置</option>
            <option value="retention_policy">保留策略</option>
          </select>
          <input v-model="from" type="date" class="input is-sm" style="width: 140px" />
          <input v-model="to" type="date" class="input is-sm" style="width: 140px" />
          <button class="btn btn--sm btn--primary" @click="load">查询</button>
        </div>
      </div>
      <div class="panel__bd is-flush">
        <div v-if="loading" class="panel__bd"><div class="skeleton" /><div class="skeleton mt-8" style="width: 80%" /></div>
        <div v-else-if="rows.length === 0" class="empty">没有符合条件的日志</div>
        <div v-else class="table-wrap">
          <table class="tbl">
            <thead><tr><th>时间</th><th>动作</th><th>对象</th><th>操作者</th><th>IP</th><th>结果</th><th>哈希</th><th></th></tr></thead>
            <tbody>
              <template v-for="r in rows" :key="r.id">
                <tr>
                  <td class="mono small">{{ formatDateTime(r.occurredAt) }}</td>
                  <td class="mono small strong">{{ r.action }}</td>
                  <td class="small">
                    {{ r.objectType ?? '—' }}
                    <span class="mono muted">{{ r.objectId ? r.objectId.slice(0, 8) : '' }}</span>
                  </td>
                  <td class="small">
                    {{ r.actorRole ?? '系统' }}
                    <span v-if="r.actorId" class="mono muted">{{ r.actorId.slice(0, 8) }}</span>
                  </td>
                  <td class="mono small">{{ r.ip ?? '—' }}</td>
                  <td><span class="tag" :class="r.result === 'denied' ? 'tag--bad' : 'tag--ok'">{{ r.result ?? 'ok' }}</span></td>
                  <td class="mono small" :title="r.hashSelf ?? ''">{{ shortHash(r.hashSelf) }}</td>
                  <td class="right">
                    <details class="detail">
                      <summary class="btn btn--sm btn--ghost">明细</summary>
                      <div class="detail__body">
                        <div class="eyebrow">BEFORE</div>
                        <pre>{{ json(r.before) }}</pre>
                        <div class="eyebrow mt-8">AFTER</div>
                        <pre>{{ json(r.after) }}</pre>
                        <div class="kv mt-8">
                          <dt>hashPrev</dt><dd class="mono wrap">{{ r.hashPrev ?? '—' }}</dd>
                          <dt>hashSelf</dt><dd class="mono wrap">{{ r.hashSelf ?? '—' }}</dd>
                        </div>
                      </div>
                    </details>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.detail{ position:relative; }
.detail summary{ display:inline-flex; }
.detail__body{ position:absolute; right:0; top:110%; z-index:20; width:380px; background:#fff; border:1px solid var(--line-2); padding:12px; box-shadow:0 16px 40px rgba(10,26,43,.18); }
.detail pre{ margin:6px 0 0; padding:8px; background:var(--bg-2); border:1px solid var(--line); font-family:var(--mono); font-size:10px; max-height:180px; overflow:auto; white-space:pre-wrap; }
@media (max-width:700px){
  .detail__body{ position:fixed; left:14px; right:14px; width:auto; }
}
</style>
