import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { LockOpen, RefreshCw, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { api } from '../../api';
import { toast, toastError } from '../../lib';
import { Section, Setting } from '../settings/ui';

interface CacheConfig {
  enabled: boolean;
  maxMB: number;
  ttlDays: number;
}

interface CacheStats extends CacheConfig {
  diskWarning: string | null;
  bytes: number;
  files: number;
  hits: number;
  misses: number;
}

const cachePath = '/admin/attachment-cache';

function cacheSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const unit = bytes < 1024 ** 2 ? 1 : bytes < 1024 ** 3 ? 2 : 3;
  return `${Number((bytes / 1024 ** unit).toFixed(1))} ${['B', 'KiB', 'MiB', 'GiB'][unit]}`;
}

function Refresh({ label, busy, onClick }: { label: string; busy: boolean; onClick: () => void }) {
  return (
    <button type="button" className="btn sm" aria-label={label} disabled={busy} onClick={onClick}>
      <RefreshCw size={14} /> 刷新
    </button>
  );
}

function AttachmentCache() {
  const qc = useQueryClient();
  const cache = useQuery({ queryKey: [cachePath], queryFn: () => api<CacheStats>(cachePath), staleTime: 0 });
  // 只覆盖正在编辑的字段，刷新统计或清空缓存时不丢失输入（包括暂时留空的数字）。
  const [draft, setDraft] = useState<{ enabled?: boolean; maxMB?: string; ttlDays?: string }>({});
  const update = useMutation({
    mutationFn: (body: CacheConfig | null) => api<CacheStats>(cachePath, body ? { method: 'PUT', body } : { method: 'DELETE' }),
    onSuccess: async (saved, body) => {
      await qc.cancelQueries({ queryKey: [cachePath] });
      qc.setQueryData([cachePath], saved);
      if (body) setDraft({});
      if (saved.diskWarning) {
        toast(body ? '设置已保存，但缓存目录异常，请检查清理状态' : '缓存未能清空，请检查目录后重试', { kind: 'error' });
      } else {
        toast(body ? '缓存设置已保存' : '附件缓存已清空');
      }
    },
    onError: toastError,
  });
  const busy = cache.isFetching || update.isPending;
  const stats = cache.data;
  const { enabled, maxMB, ttlDays } = { ...stats, ...draft };
  const changed = enabled !== stats?.enabled || Number(maxMB) !== stats?.maxMB || Number(ttlDays) !== stats?.ttlDays;

  function save(e: FormEvent) {
    e.preventDefault();
    if (!stats || busy || !changed) return;
    if (stats.enabled && !enabled && !confirm('关闭附件缓存会清空所有已缓存的附件，确定保存？')) return;
    update.mutate({ enabled: !!enabled, maxMB: Number(maxMB), ttlDays: Number(ttlDays) });
  }

  return (
    <Section
      title="附件缓存"
      hint="按邮件缓存附件，每封邮件的附件算一组。命中和未命中次数从服务启动时开始统计。"
      action={<Refresh label="刷新附件缓存" busy={busy} onClick={() => cache.refetch()} />}
    >
      {cache.isLoading && <div className="muted" role="status">加载中…</div>}
      {cache.error && <div className="maintenance-error" role="alert">读取缓存失败：{cache.error.message}</div>}
      {stats?.diskWarning && <div className="maintenance-error" role="alert">{stats.diskWarning}</div>}
      {stats && (
        <form className="card cache-form" onSubmit={save}>
          <div className="stat stat4 cache-stats">
            <div><b>{stats.diskWarning ? '—' : cacheSize(stats.bytes)}</b><span className="muted small">已用空间</span></div>
            <div><b>{stats.diskWarning ? '—' : stats.files.toLocaleString()}</b><span className="muted small">附件组数</span></div>
            <div><b>{stats.hits.toLocaleString()}</b><span className="muted small">命中</span></div>
            <div><b>{stats.misses.toLocaleString()}</b><span className="muted small">未命中</span></div>
          </div>
          <Setting title="启用附件缓存" hint="关闭并保存后会清空缓存，不影响邮箱里的原件。">
            <label className="switch">
              <input type="checkbox" aria-label="启用附件缓存" checked={enabled} disabled={update.isPending}
                onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })} />
              <i />
            </label>
          </Setting>
          <div className="grid2">
            <label className="field">
              <span>容量上限（1–10240 MiB）</span>
              <input className="input" type="number" inputMode="numeric" required min={1} max={10240} step={1}
                disabled={update.isPending} value={maxMB} onChange={(e) => setDraft({ ...draft, maxMB: e.target.value })} />
            </label>
            <label className="field">
              <span>闲置多久后清理（1–90 天）</span>
              <input className="input" type="number" inputMode="numeric" required min={1} max={90} step={1}
                disabled={update.isPending} value={ttlDays} onChange={(e) => setDraft({ ...draft, ttlDays: e.target.value })} />
            </label>
          </div>
          <div className="row">
            <button className="btn primary" disabled={busy || !changed}>保存设置</button>
            <button type="button" className="btn ghost danger sm" disabled={busy || (!stats.files && !stats.diskWarning)}
              onClick={() => confirm('确定清空所有附件缓存？邮箱里的原件不会被删除。') && update.mutate(null)}>
              <Trash2 size={14} /> 清空缓存
            </button>
          </div>
        </form>
      )}
    </Section>
  );
}

const limitsPath = '/admin/login-limits';
const kinds = { email: '登录邮箱', ip: '登录 IP', register: '注册 IP' };

interface LoginLimit {
  id: string;
  kind: keyof typeof kinds;
  label: string;
  count: number;
  limit: number;
  expiresAt: string;
  updatedAt: string;
}

function LoginLimits() {
  const limits = useQuery({ queryKey: [limitsPath], queryFn: () => api<LoginLimit[]>(limitsPath), staleTime: 0 });
  const release = useMutation({
    mutationFn: (id: string) => api<{ ok: true }>(`${limitsPath}/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSuccess: async () => {
      toast('已解除这条记录的限制');
      await limits.refetch();
    },
    onError: toastError,
  });
  const busy = limits.isFetching || release.isPending;
  return (
    <Section
      title="登录与注册限流"
      hint="显示当前尝试次数和上限。达到上限后需等到期才能重试，手动解除只会重置所选记录。"
      action={<Refresh label="刷新限流记录" busy={busy} onClick={() => limits.refetch()} />}
    >
      {limits.isLoading && <div className="muted" role="status">加载中…</div>}
      {limits.error && <div className="maintenance-error" role="alert">读取限流记录失败：{limits.error.message}</div>}
      {limits.data && (
        <div className="card login-limits">
          {!limits.data.length && <div className="setting muted">当前没有限流记录</div>}
          {limits.data.map((item) => {
            const blocked = item.count >= item.limit;
            const target = `${kinds[item.kind]}「${item.label}」`;
            return (
              <Setting
                key={item.id}
                title={<bdi>{item.label}</bdi>}
                hint={<>{kinds[item.kind]} · <time dateTime={item.expiresAt}>{new Date(item.expiresAt).toLocaleString()}</time> 到期</>}
              >
                <span className={`chip${blocked ? ' danger' : ''}`}>
                  {blocked ? '已限流' : '计数中'} · {item.count} / {item.limit}
                </span>
                <button type="button" className="btn sm" disabled={busy} aria-label={`解除${target}的限流`}
                  onClick={() => confirm(`解除${target}的限流并清零尝试次数？`) && release.mutate(item.id)}>
                  <LockOpen size={14} /> 解除
                </button>
              </Setting>
            );
          })}
        </div>
      )}
    </Section>
  );
}

export function Maintenance() {
  return (
    <>
      <AttachmentCache />
      <LoginLimits />
    </>
  );
}
