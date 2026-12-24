import type { PaletteScreen, ScreenResult } from '../screen.js'
import type { CommandPaletteBridge } from '../bridge.js'
import type { CommandPaletteItem } from '../../types.js'
import { displayHostForTitle, normalizeUserUrl } from '../../../../shared/page/url-utils.js'

export interface GoToUrlParams {
  tabId?: string
  url?: string
}

export class GoToUrlScreen implements PaletteScreen {
  readonly id = 'go-to-url'
  readonly breadcrumb = 'Go to URL'
  readonly placeholder = 'Enter a URL (e.g. example.com, localhost:3000)\u2026'
  readonly emptyText = 'Enter a valid URL (e.g. example.com)'
  readonly hints = [
    { key: 'Enter', label: 'navigate' },
    { key: 'Alt+Enter', label: 'new tab' },
    { key: 'Esc', label: 'close' },
  ]
  readonly searchIsFilter = true
  readonly navigable = true
  readonly showTypeLabels = true
  readonly selectInitialSearch = true
  readonly initialSearchValue: string

  private readonly tabId: string

  constructor(_bridge: CommandPaletteBridge, params?: GoToUrlParams) {
    this.tabId = typeof params?.tabId === 'string' ? params.tabId : ''
    this.initialSearchValue = typeof params?.url === 'string' ? params.url : ''
  }

  getItems(): CommandPaletteItem[] {
    return []
  }

  filterItems(_items: CommandPaletteItem[], rawQuery: string): CommandPaletteItem[] {
    const normalized = normalizeUserUrl(rawQuery)
    if (!normalized) return []
    const host = displayHostForTitle(normalized)
    if (this.tabId) {
      return [{
        id: `go-to-url:${normalized}`,
        title: `Go to ${host}`,
        subtitle: normalized,
        group: 'URL',
        typeLabel: 'url',
        action: { type: 'navigate-url', tabId: this.tabId, url: normalized },
      }]
    }
    return [{
      id: `open-url:${normalized}`,
      title: `Open ${host}`,
      subtitle: normalized,
      group: 'URL',
      typeLabel: 'url',
      action: { type: 'open-url', url: normalized, title: host },
    }]
  }

  onKeyDown(event: KeyboardEvent): ScreenResult | null {
    if (event.key === 'Enter' && event.altKey) {
      const input = document.getElementById('searchInput') as HTMLInputElement | null
      const normalized = normalizeUserUrl(input?.value ?? '')
      if (!normalized) return { type: 'none' }
      event.preventDefault()
      return {
        type: 'action',
        action: { type: 'open-url', url: normalized, title: displayHostForTitle(normalized) },
      }
    }
    return null
  }

  async onEnter(ctx: { selectedItem: CommandPaletteItem | null; searchValue: string; selectedIndex: number }): Promise<ScreenResult> {
    if (!ctx.selectedItem) return { type: 'none' }
    return { type: 'action', action: ctx.selectedItem.action }
  }
}
