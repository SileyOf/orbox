import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarCheck, Mail as MailIcon, Palette, Settings as SettingsIcon, Sparkles } from 'lucide-react';
import { Suspense, createContext, lazy, useContext, useEffect, useState } from 'react';
import { NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { ApiError, api } from './api';
import type { Account, SiteInfo, Task, User } from './api';
import { applyAppearance, copyText, dismissToast, toast, useToasts } from './lib';
// 各页面按需加载：首次打开只下载外壳和当前页面，其他页面切过去时再下载（之后浏览器会缓存）
const named = <K extends string>(load: () => Promise<Record<K, React.ComponentType<any>>>, name: K) =>
  lazy(() => load().then((m) => ({ default: m[name] })));
const MailPage = named(() => import('./pages/Mail'), 'MailPage');
const Planner = named(() => import('./pages/Planner'), 'Planner');
const Settings = named(() => import('./pages/Settings'), 'Settings');
const Admin = named(() => import('./pages/Admin'), 'Admin');
const Login = named(() => import('./pages/Login'), 'Login');
const Setup = named(() => import('./pages/Setup'), 'Setup');
const SecurityPage = named(() => import('./pages/settings/Security'), 'SecurityPage');
const Assistant = named(() => import('./components/Assistant'), 'Assistant');
const AppearanceDialog = named(() => import('./components/AppearanceDialog'), 'AppearanceDialog');

/** 页面还在下载时的占位 */
const Loading = () => <div className="empty" style={{ height: '100%' }}>正在加载…</div>;

const UserContext = createContext<User>(null!);
export const useUser = () => useContext(UserContext);

/** 登录页和外壳都要用的站点状态；setup 为 true 表示还没有完成首次安装 */
const useAuthStatus = () =>
  useQuery({ queryKey: ['auth-status'], queryFn: () => api<{ site: SiteInfo; setup?: boolean }>('/auth/status'), staleTime: 5 * 60_000 });

/** 站点外观（名称、Logo 等），登录前后都需要 */
export function useSite(): SiteInfo | undefined {
  const status = useAuthStatus();
  const site = status.data?.site;
  useEffect(() => {
    if (!site) return;
    document.title = site.name;
    const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (icon) icon.href = site.hasLogo ? '/api/site/logo' : '/logo.svg';
  }, [site?.name, site?.hasLogo]);
  return site;
}

export const useAccounts = () => useQuery({ queryKey: ['accounts'], queryFn: () => api<Account[]>('/accounts') });
export const useTasks = (status: 'open' | 'done' = 'open') =>
  useQuery({ queryKey: ['tasks', status], queryFn: () => api<Task[]>(`/tasks?status=${status}`) });

export function useSaveSettings() {
  const qc = useQueryClient();
  return async (patch: Record<string, unknown>) => {
    const user = await api<User>('/me', { method: 'PATCH', body: patch });
    qc.setQueryData(['me'], user);
    return user;
  };
}

function Toasts() {
  const toasts = useToasts();
  return (
    <div className="toasts" role="status">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          <span>{t.text}</span>
          {t.action && (
            <button
              onClick={() => {
                t.action!.run();
                dismissToast(t.id);
              }}
            >
              {t.action.label}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

/** 订阅服务端事件：数据有变就让对应查询失效，提醒和新邮件弹提示 */
function useServerEvents() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  useEffect(() => {
    const es = new EventSource('/api/events');
    const desktop = (title: string, body: string) => {
      if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
        new Notification(title, { body, icon: '/logo.svg' });
      }
    };
    es.onmessage = (e) => {
      const ev = JSON.parse(e.data);
      if (ev.type === 'security-policy') {
        void qc.invalidateQueries({ queryKey: ['me'] });
        void qc.invalidateQueries({ queryKey: ['security'] });
      } else if (ev.type === 'mail') {
        qc.invalidateQueries({ queryKey: ['messages'] });
        qc.invalidateQueries({ queryKey: ['accounts'] });
      } else if (ev.type === 'accounts') {
        qc.invalidateQueries({ queryKey: ['accounts'] });
      } else if (ev.type === 'tasks') {
        qc.invalidateQueries({ queryKey: ['tasks'] });
      } else if (ev.type === 'notes') {
        qc.invalidateQueries({ queryKey: ['notes'] });
      } else if (ev.type === 'reminder') {
        toast(`⏰ ${ev.title}`, { ms: 12_000, action: { label: '查看', run: () => navigate('/planner') } });
        desktop('计划提醒', ev.title);
      } else if (ev.type === 'outbox') {
        qc.invalidateQueries({ queryKey: ['outbox'] });
      } else if (ev.type === 'new-mail' && ev.code) {
        // 验证码邮件：提示里直接给出验证码，一点即复制
        toast(`🔑 ${ev.code} · ${ev.from}`, { ms: 30_000, action: { label: '复制', run: () => copyText(ev.code) } });
        desktop(`验证码 ${ev.code}`, `${ev.from} · ${ev.subject}`);
      } else if (ev.type === 'new-mail') {
        toast(`${ev.from}：${ev.subject || '(无主题)'}`, {
          ms: 8000,
          action: { label: '打开', run: () => navigate(`/mail?open=${ev.id}`) },
        });
        desktop(ev.from, ev.subject);
      }
    };
    return () => es.close();
  }, [qc, navigate]);
}

/** 管理员要求开启两步验证、这个用户还没开：只显示安全设置，开启后自动进入 */
function ForcedTwoFactor() {
  const qc = useQueryClient();
  const site = useSite();
  // 等待设置时没有邮件事件流。仅当管理员撤销要求时退出，不能打断恢复码弹窗。
  const policy = useQuery({
    queryKey: ['forced-policy'],
    queryFn: () => api<{ required: boolean }>('/me/security'),
    refetchInterval: 15_000,
    refetchOnWindowFocus: 'always',
    gcTime: 0,
  });
  useEffect(() => {
    if (policy.data?.required === false) void qc.invalidateQueries({ queryKey: ['me'] });
  }, [policy.data?.required, qc]);
  const logout = async () => {
    await api('/auth/logout', { method: 'POST' });
    qc.clear();
    location.href = '/';
  };
  return (
    <div className="forced-2fa">
      <div className="forced-2fa-inner">
        <div className="forced-2fa-head">
          <img src={site?.hasLogo ? '/api/site/logo' : '/logo.svg'} alt="" />
          <div className="grow">
            <h2>先开启两步验证</h2>
            <div className="muted small">根据 {site?.name} 的安全策略，你的账号需要开启两步验证。</div>
          </div>
          <button className="btn sm ghost" onClick={logout}>
            退出登录
          </button>
        </div>
        <Suspense fallback={<div className="muted">加载中…</div>}>
          <SecurityPage />
        </Suspense>
      </div>
    </div>
  );
}

function Shell({ user }: { user: User }) {
  useServerEvents();
  const { data: accounts } = useAccounts();
  const { data: tasks } = useTasks();
  const unread = (accounts || []).flatMap((a) => a.folders).filter((f) => f.role === 'inbox').reduce((n, f) => n + f.unread, 0);
  const dueNow = (tasks || []).filter((t) => t.due_at && new Date(t.due_at).getTime() <= Date.now()).length;

  const [assistant, setAssistant] = useState(false);
  const site = useSite();
  const location = useLocation();
  const [look, setLook] = useState(false);
  const link = ({ isActive }: { isActive: boolean }) => `rail-btn${isActive ? ' active' : ''}`;

  return (
    <div className="app">
      <nav className="rail">
        <img className="rail-logo" src={site?.hasLogo ? '/api/site/logo' : '/logo.svg'} alt={site?.name} title={site?.name} />
        <NavLink to="/mail" className={link} title="邮件">
          <MailIcon size={20} />
          {unread > 0 && <span className="badge">{unread > 99 ? '99+' : unread}</span>}
        </NavLink>
        <NavLink to="/planner" className={link} title="计划">
          <CalendarCheck size={20} />
          {dueNow > 0 && <span className="badge">{dueNow}</span>}
        </NavLink>
        <button className={`rail-btn${assistant ? ' active' : ''}`} title="助手" onClick={() => setAssistant(!assistant)}>
          <Sparkles size={20} />
        </button>
        <div className="rail-spacer" />
        <button className={`rail-btn${look ? ' active' : ''}`} title="外观设置" aria-label="外观设置" onClick={() => setLook(true)}>
          <Palette size={19} />
        </button>
        <NavLink to="/settings/mailboxes" className={() => link({ isActive: location.pathname.startsWith('/settings') || (!!user.adminPath && location.pathname.startsWith(`/${user.adminPath}`)) })} title="设置">
          <SettingsIcon size={20} />
        </NavLink>
      </nav>
      <main className="main">
        <Suspense fallback={<Loading />}>
        <Routes>
          <Route path="/mail" element={<MailPage />} />
          <Route path="/planner" element={<Planner />} />
          <Route path="/settings/:section?" element={<Settings />} />
          {user.adminPath && <Route path={`/${user.adminPath}/:section?`} element={<Admin />} />}
          <Route path="*" element={<Navigate to="/mail" replace />} />
        </Routes>
        </Suspense>
      </main>
      <Suspense fallback={null}>
        {assistant && <Assistant onClose={() => setAssistant(false)} />}
        {look && <AppearanceDialog onClose={() => setLook(false)} />}
      </Suspense>
    </div>
  );
}

export function App() {
  const me = useQuery({
    queryKey: ['me'],
    // 503 是首次安装还没完成，由下面的安装向导接手
    queryFn: () => api<User>('/me').catch((e) => (e instanceof ApiError && (e.status === 401 || e.status === 503) ? null : Promise.reject(e))),
    staleTime: Infinity,
  });
  const user = me.data;

  const siteAccent = useSite()?.accent;
  const needSetup = !!useAuthStatus().data?.setup;

  useEffect(() => {
    if (!user) return;
    applyAppearance(user.settings, siteAccent);
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => applyAppearance(user.settings, siteAccent);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [user, siteAccent]);

  if (needSetup)
    return (
      <>
        <Suspense fallback={<Loading />}>
          <Setup />
        </Suspense>
        <Toasts />
      </>
    );
  if (me.isLoading) return <div className="empty" style={{ height: '100dvh' }}>正在加载…</div>;
  return (
    <>
      {user ? (
        <UserContext.Provider value={user}>{user.mustSetup2fa ? <ForcedTwoFactor /> : <Shell user={user} />}</UserContext.Provider>
      ) : me.isError ? (
        <div className="empty">
          无法连接服务器
          <button className="btn" onClick={() => me.refetch()}>
            重试
          </button>
        </div>
      ) : (
        <Suspense fallback={<Loading />}>
          <Login />
        </Suspense>
      )}
      <Toasts />
    </>
  );
}
