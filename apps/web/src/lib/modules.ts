import { useQueries } from '@tanstack/react-query';
import { BugIcon, ChartLineIcon, LifeBuoyIcon, MailIcon, MessageSquareTextIcon, SlidersHorizontalIcon, type LucideIcon } from 'lucide-react';
import { api } from '@/lib/api';

/**
 * The six database types (FD-001), once: the words, icon, hue and address each one has
 * wherever it is listed. The hue is the `--feedback`, `--crash`, `--analytics`, `--config`,
 * `--email` or `--support` token; it is never shown without the icon and the name.
 */
export type ModuleKey = 'feedback' | 'crash' | 'analytics' | 'config' | 'email' | 'support';

export const MODULES: Record<ModuleKey, { label: string; icon: LucideIcon; text: string; tint: string; href: (id: string) => string }> = {
  feedback: { label: 'Feedback', icon: MessageSquareTextIcon, text: 'text-feedback', tint: 'bg-feedback/12', href: (id) => `/databases/${id}` },
  crash: { label: 'Crash reports', icon: BugIcon, text: 'text-crash', tint: 'bg-crash/12', href: (id) => `/crash-databases/${id}` },
  analytics: { label: 'Analytics', icon: ChartLineIcon, text: 'text-analytics', tint: 'bg-analytics/12', href: (id) => `/analytics-databases/${id}` },
  config: { label: 'Remote config', icon: SlidersHorizontalIcon, text: 'text-config', tint: 'bg-config/12', href: (id) => `/config-databases/${id}` },
  email: { label: 'Email', icon: MailIcon, text: 'text-email', tint: 'bg-email/12', href: (id) => `/email-databases/${id}` },
  support: { label: 'Support', icon: LifeBuoyIcon, text: 'text-support', tint: 'bg-support/12', href: (id) => `/support-databases/${id}` },
};

export const MODULE_KEYS = Object.keys(MODULES) as ModuleKey[];

export type DatabaseEntry = { id: string; name: string; module: ModuleKey };

/** The six lists of one project, under the query keys the project page already uses. */
export function databaseQueries(projectId: string, enabled = true) {
  return [
    { queryKey: ['databases', projectId], queryFn: () => api.listDatabases(projectId), enabled },
    { queryKey: ['crash-databases', projectId], queryFn: () => api.listCrashDatabases(projectId), enabled },
    { queryKey: ['analytics-databases', projectId], queryFn: () => api.listAnalyticsDatabases(projectId), enabled },
    { queryKey: ['config-databases', projectId], queryFn: () => api.listConfigDatabases(projectId), enabled },
    { queryKey: ['email-databases', projectId], queryFn: () => api.listEmailDatabases(projectId), enabled },
    { queryKey: ['support-databases', projectId], queryFn: () => api.listSupportDatabases(projectId), enabled },
  ] as const;
}

/** Every database of a project, by type. A type the caller may not list is simply absent. */
export function useProjectDatabases(projectId: string | undefined, enabled = true): { groups: { module: ModuleKey; databases: DatabaseEntry[] }[]; isLoading: boolean } {
  const lists = useQueries({ queries: databaseQueries(projectId ?? '', enabled && Boolean(projectId)) });
  return {
    groups: MODULE_KEYS.map((module, index) => ({
      module,
      databases: ((lists[index]?.data ?? []) as { id: string; name: string }[]).map(({ id, name }) => ({ id, name, module })),
    })).filter((group) => group.databases.length > 0),
    isLoading: lists.some((list) => list.isLoading),
  };
}
