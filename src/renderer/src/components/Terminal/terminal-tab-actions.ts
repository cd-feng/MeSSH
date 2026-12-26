interface CloseTerminalTabDependencies {
  getSessionId: (tabId: string) => string | undefined
  disconnectSftp: (sessionId: string) => void
  disconnectSsh: (sessionId: string) => void
  removeTab: (tabId: string) => void
}

export function closeTerminalTab(
  tabId: string,
  dependencies: CloseTerminalTabDependencies
): boolean {
  const sessionId = dependencies.getSessionId(tabId)
  if (!sessionId) return false

  dependencies.disconnectSftp(sessionId)
  dependencies.disconnectSsh(sessionId)
  dependencies.removeTab(tabId)
  return true
}
