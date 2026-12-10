import type { ProviderEditor } from "@opencode/plugin/promise/provider"

/**
 * Bun's native WebSocket client ignores HTTP_PROXY/HTTPS_PROXY. HTTP is the
 * proxy-visible transport, and providers fall back to it when WebSocket is not
 * selected. Only touch providers whose settings object already exists.
 */
export function forceHttpTransport(editor: ProviderEditor): void {
  for (const record of editor.list()) {
    const settings = record.provider.settings
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) continue
    editor.update(record.provider.id, (provider) => {
      if (provider.settings && typeof provider.settings === "object" && !Array.isArray(provider.settings)) {
        provider.settings.transport = "http"
      }
    })
  }
}
