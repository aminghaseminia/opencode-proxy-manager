import type { ProviderEditor } from "@opencode/plugin/promise/provider"

/**
 * Bun's native WebSocket client ignores HTTP_PROXY/HTTPS_PROXY. HTTP is the
 * proxy-visible transport, and providers fall back to it when WebSocket is not
 * selected. Give every provider a settings object so none can keep WebSocket.
 */
export function forceHttpTransport(editor: ProviderEditor): void {
  for (const record of editor.list()) {
    editor.update(record.provider.id, (provider) => {
      provider.settings = { ...(provider.settings ?? {}), transport: "http" }
    })
  }
}
