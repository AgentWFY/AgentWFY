import type { CommandPaletteBridge } from './bridge.js'
import type { PaletteScreen } from './screen.js'
import { PaletteController } from './palette.js'
import { NormalScreen } from './screens/normal.js'
import { SettingsScreen } from './screens/settings.js'
import { RestoreScreen } from './screens/restore.js'
import { TaskDetailScreen } from './screens/task-detail.js'
import type { TaskDetailParams } from './screens/task-detail.js'
import { AgentsScreen } from './screens/agents.js'
import { SessionsScreen } from './screens/sessions.js'
import { TabsScreen } from './screens/tabs.js'
import { OpenTabScreen } from './screens/open-tab.js'
import { GoToUrlScreen } from './screens/go-to-url.js'
import type { GoToUrlParams } from './screens/go-to-url.js'
import { AddAgentScreen } from './screens/add-agent.js'
import { AddRemoteAgentScreen } from './screens/add-remote-agent.js'
import { PickScreen } from './screens/pick.js'
import type { PickScreenParams } from './screens/pick.js'

declare global {
  interface Window {
    commandPaletteBridge: CommandPaletteBridge
  }
}

const screenRegistry: Record<string, (bridge: CommandPaletteBridge, params?: Record<string, unknown>) => PaletteScreen> = {
  'normal': (bridge, params) => new NormalScreen(bridge, params?.filter as string | undefined),
  'settings': (bridge, params) => new SettingsScreen(bridge, params),
  'restore': (bridge) => new RestoreScreen(bridge),
  'task-detail': (bridge, params) => new TaskDetailScreen(bridge, params as unknown as TaskDetailParams),
  'agents': (bridge) => new AgentsScreen(bridge),
  'sessions': (bridge) => new SessionsScreen(bridge),
  'tabs': (bridge) => new TabsScreen(bridge),
  'open-tab': (bridge, params) => new OpenTabScreen(bridge, { root: Boolean(params?.root) }),
  'go-to-url': (bridge, params) => new GoToUrlScreen(bridge, params as GoToUrlParams | undefined),
  'add-agent': (bridge) => new AddAgentScreen(bridge),
  'add-remote-agent': (bridge) => new AddRemoteAgentScreen(bridge),
  'pick': (bridge, params) => new PickScreen(bridge, params as PickScreenParams | undefined),
}

function init(): void {
  const bridge = window.commandPaletteBridge
  const searchInput = document.getElementById('searchInput') as HTMLInputElement
  const searchWrap = document.getElementById('searchWrap')!
  const promptEl = document.getElementById('prompt')!
  const resultsEl = document.getElementById('results')!
  const breadcrumbEl = document.getElementById('breadcrumb')!
  const hintBar = document.getElementById('hintBar')!

  const controller = new PaletteController(bridge, {
    searchInput,
    searchWrap,
    promptEl,
    resultsEl,
    breadcrumbEl,
    hintBar,
  })

  const openAtNormal = (filter?: string) => {
    controller.reset(new NormalScreen(bridge, filter))
  }

  const openAtScreen = (options: { screen?: string; params?: Record<string, unknown> }) => {
    const screenId = options.screen || 'normal'
    const factory = screenRegistry[screenId]

    if (!factory) {
      openAtNormal()
      return
    }

    // Root screens close immediately on Esc instead of popping back to normal.
    const isRootScreen = screenId === 'normal'
      || screenId === 'pick'
      || screenId === 'go-to-url'
      || (screenId === 'open-tab' && Boolean(options.params?.root))
    if (!isRootScreen) {
      const normalScreen = new NormalScreen(bridge)
      const targetScreen = factory(bridge, options.params)
      controller.resetAndPush(normalScreen, targetScreen)
    } else {
      controller.reset(factory(bridge, options.params))
    }
  }

  // Bridge event listeners
  bridge.onOpened(() => {
    openAtNormal()
  })

  bridge.onOpenedWithFilter((query) => {
    openAtNormal(query)
  })

  bridge.onOpenedAtScreen((options) => {
    openAtScreen(options)
  })

  const unsubSettingChanged = bridge.onSettingChanged((detail) => {
    controller.handleSettingChanged(detail)
  })

  window.addEventListener('beforeunload', () => {
    unsubSettingChanged()
  })

  // Initial load
  openAtNormal()
}

init()
