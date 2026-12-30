// LocalChatController — desktop chat controller backed by an in-process
// AgentSessionManager. The session manager already owns the "active session"
// concept, so this is a thin pass-through. The manager is read through a
// getter because local reconnect replaces it in-place.

import type { AgentSessionManager } from '#shared/agent/session_manager.js'
import type {
  AgentChatController,
  ChatCreateSessionOpts,
  ChatSendOpts,
  ChatUnsubscribe,
  SessionListItem,
} from '#shared/agent/chat_controller.js'
import type { AgentSnapshot, FileContent } from '#shared/agent/types.js'
import type { UserInput } from '#shared/agent/provider_types.js'

export class LocalChatController implements AgentChatController {
  constructor(private readonly getSessionManager: () => AgentSessionManager) {}

  private get sessionManager(): AgentSessionManager {
    return this.getSessionManager()
  }

  getDisplayedSessionId(): string | null {
    return this.sessionManager.getSnapshot().activeSessionId
  }

  async setDisplayedSessionId(sessionId: string | null): Promise<void> {
    if (sessionId === null) {
      this.sessionManager.resetActive()
      return
    }
    this.sessionManager.switchTo(sessionId)
  }

  async getSessionList(): Promise<SessionListItem[]> {
    return this.sessionManager.getSessionList()
  }

  getSnapshot(): AgentSnapshot {
    return this.sessionManager.getSnapshot()
  }

  async createSession(opts: ChatCreateSessionOpts): Promise<string | null> {
    if (!opts.prompt) {
      this.sessionManager.resetActive()
      return null
    }
    return this.sessionManager.createSession({
      prompt: opts.prompt,
      label: opts.label,
      providerId: opts.providerId,
      providerOptions: opts.providerOptions,
      files: opts.files,
    })
  }

  async sendMessage(text: string, opts?: ChatSendOpts): Promise<void> {
    await this.sessionManager.sendMessage(text, opts)
  }

  async abort(): Promise<UserInput[]> {
    return this.sessionManager.abortActive()
  }

  async closeSession(): Promise<void> {
    await this.sessionManager.closeActiveSession()
  }

  async loadSession(sessionId: string): Promise<void> {
    await this.sessionManager.openSessionInChat(sessionId)
  }

  async switchTo(sessionId: string): Promise<void> {
    this.sessionManager.switchTo(sessionId)
  }

  async unloadSession(sessionId: string): Promise<void> {
    await this.sessionManager.unloadSession(sessionId)
  }

  async setNotifyOnFinish(value: boolean): Promise<void> {
    this.sessionManager.setNotifyOnFinish(value)
  }

  async skipRetryDelay(): Promise<void> {
    this.sessionManager.skipRetryDelay()
  }

  async removeQueuedMessage(index: number): Promise<UserInput | null> {
    return this.sessionManager.removeQueuedMessage(index)
  }

  async continueTurn(): Promise<void> {
    await this.sessionManager.continueActive()
  }

  async deleteLastMessage(): Promise<void> {
    await this.sessionManager.deleteLastMessage()
  }

  async resendLastMessage(): Promise<void> {
    await this.sessionManager.resendLastMessage()
  }

  async replaceLastMessage(text: string, addFiles?: FileContent[]): Promise<void> {
    await this.sessionManager.replaceLastMessage(text, addFiles)
  }

  subscribe(handler: () => void): ChatUnsubscribe {
    return this.sessionManager.subscribe(handler)
  }
}
