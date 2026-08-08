import { useEffect, useLayoutEffect } from 'react';
import { DEFAULT_APP_THEME } from '@shared/types';
import { useAppStore } from '@/store/useAppStore';
import { useChatStore } from '@/store/useChatStore';
import { NavRail } from '@/components/NavRail';
import { OnboardingWizard } from '@/components/OnboardingWizard';
import { DashboardPage } from '@/pages/DashboardPage';
import { AgentsPage } from '@/pages/AgentsPage';
import { TasksPage } from '@/pages/TasksPage';
import { ChatPage } from '@/pages/ChatPage';
import { MemoryPage } from '@/pages/MemoryPage';
import { OperationsPage } from '@/pages/OperationsPage';
import { DataExplorerPage } from '@/pages/DataExplorerPage';
import { McpPage } from '@/pages/McpPage';
import { SettingsPage } from '@/pages/SettingsPage';

export default function App() {
  const ready = useAppStore((s) => s.ready);
  const loadAll = useAppStore((s) => s.loadAll);
  const page = useAppStore((s) => s.page);
  const settings = useAppStore((s) => s.settings);
  const theme = useAppStore((s) => s.settings?.theme ?? DEFAULT_APP_THEME);
  const initChat = useChatStore((s) => s.init);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    void loadAll();
    void initChat();
  }, [loadAll, initChat]);

  if (!ready) {
    return (
      <div className="h-screen flex items-center justify-center text-content-faint text-sm">
        <span className="text-neon neon-text mr-2 animate-pulseGlow">◈</span> Loading…
      </div>
    );
  }

  return (
    <div className="h-screen flex overflow-hidden">
      <NavRail />
      <main className="flex-1 flex flex-col min-w-0">
        {page === 'dashboard' && <DashboardPage />}
        {page === 'agents' && <AgentsPage />}
        {page === 'tasks' && <TasksPage />}
        {page === 'chat' && <ChatPage />}
        {page === 'memory' && <MemoryPage />}
        {page === 'operations' && <OperationsPage />}
        {page === 'data' && <DataExplorerPage />}
        {page === 'mcp' && <McpPage />}
        {page === 'settings' && <SettingsPage />}
      </main>
      {/* First run only: `null` means setup has never been finished or dismissed. */}
      {settings?.onboardingCompletedAt == null && <OnboardingWizard />}
    </div>
  );
}
