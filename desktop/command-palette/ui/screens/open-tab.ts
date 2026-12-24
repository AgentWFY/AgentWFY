import type { PaletteScreen, ScreenResult } from '../screen.js'
import type { CommandPaletteBridge } from '../bridge.js'
import type { CommandPaletteItem } from '../../types.js'
import { displayHostForTitle, normalizeUserUrl } from '../../../../shared/page/url-utils.js'

export class OpenTabScreen implements PaletteScreen {
  readonly id = 'open-tab'
  readonly breadcrumb: string | null
  readonly placeholder = 'Search views or enter a URL\u2026'
  readonly emptyText = 'No matching views \u2014 enter a URL (e.g. example.com)'
  readonly hints = [
    { key: 'Enter', label: 'open' },
    { key: 'Esc', label: 'close' },
    { key: '\u2191\u2193', label: 'navigate' },
  ]
  readonly searchIsFilter = true
  readonly navigable = true
  readonly showSectionHeaders = true
  readonly showTypeLabels = true

  private readonly bridge: CommandPaletteBridge

  constructor(bridge: CommandPaletteBridge, options?: { root?: boolean }) {
    this.bridge = bridge
    this.breadcrumb = options?.root ? null : 'Open Tab'
  }

  async getItems(): Promise<CommandPaletteItem[]> {
    try {
      return await this.bridge.listOpenTabItems()
    } catch (error) {
      console.error('Failed to list open-tab items:', error)
      return []
    }
  }

  filterItems(items: CommandPaletteItem[], rawQuery: string): CommandPaletteItem[] {
    const query = rawQuery.trim()
    if (!query) return items

    const normalizedUrl = normalizeUserUrl(query)
    if (normalizedUrl) {
      const host = displayHostForTitle(normalizedUrl)
      const primary: CommandPaletteItem = {
        id: `open-url:${normalizedUrl}`,
        title: `Open ${host}`,
        subtitle: normalizedUrl,
        group: 'URL',
        typeLabel: 'url',
        action: { type: 'open-url', url: normalizedUrl, title: host },
      }
      const ql = query.toLowerCase()
      const normLower = normalizedUrl.toLowerCase()
      const matchingRecentUrls = items.filter((item) => {
        if (item.group !== 'Recent' || item.action.type !== 'open-url') return false
        const url = item.action.url.toLowerCase()
        return url !== normLower && (url.includes(ql) || item.title.toLowerCase().includes(ql))
      })
      return [primary, ...matchingRecentUrls]
    }

    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean)
    const isExplicitView = tokens[0] === 'view' || tokens[0] === 'views'
    const searchTokens = isExplicitView ? tokens.slice(1) : tokens

    const viewItems: CommandPaletteItem[] = []
    const recentUrlItems: CommandPaletteItem[] = []

    for (const item of items) {
      if (item.action.type === 'open-view') {
        if (searchTokens.length === 0) {
          viewItems.push({ ...item, group: 'Views' })
        } else {
          const hay = `${item.title} ${item.subtitle || ''} ${item.typeLabel || ''} view`.toLowerCase()
          if (searchTokens.every((t) => hay.includes(t))) {
            viewItems.push({ ...item, group: 'Views' })
          }
        }
      } else if (!isExplicitView && item.action.type === 'open-url') {
        const hay = `${item.title} ${item.subtitle || ''} ${item.action.url}`.toLowerCase()
        if (tokens.every((t) => hay.includes(t))) {
          recentUrlItems.push(item)
        }
      }
    }

    return [...viewItems, ...recentUrlItems]
  }

  async onEnter(ctx: { selectedItem: CommandPaletteItem | null; searchValue: string; selectedIndex: number }): Promise<ScreenResult> {
    if (!ctx.selectedItem) return { type: 'none' }
    return { type: 'action', action: ctx.selectedItem.action }
  }
}
