import type { CommandPaletteAction, CommandPaletteItem, SettingsListResponse } from '../types.js'

export interface CommandPaletteBridge {
  listItems(): Promise<CommandPaletteItem[]>
  runAction(action: CommandPaletteAction): Promise<void>
  close(): Promise<void>
  onOpened(callback: () => void): () => void
  onOpenedWithFilter(callback: (query: string) => void): () => void
  onOpenedAtScreen(callback: (options: { screen: string; params?: Record<string, unknown> }) => void): () => void
  listSettings(): Promise<SettingsListResponse>
  updateSetting(key: string, value: unknown, scope?: 'agent' | 'global'): Promise<{ success: boolean; error?: string }>
  clearToDefault(key: string): Promise<void>
  openSettingsFile(): Promise<void>
  listBackups(): Promise<CommandPaletteItem[]>
  listTasks(): Promise<CommandPaletteItem[]>
  listAgents(): Promise<CommandPaletteItem[]>
  listSessions(): Promise<CommandPaletteItem[]>
  listTabs(): Promise<CommandPaletteItem[]>
  listOpenTabItems(): Promise<CommandPaletteItem[]>
  resize(size: { width?: number; height?: number }): Promise<void>
  onSettingChanged(callback: (detail: { key: string; value: unknown }) => void): () => void
  listPickItems(): Promise<CommandPaletteItem[]>
  resolvePick(index: number): Promise<void>
}
