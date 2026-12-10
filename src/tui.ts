import type { Context } from "@opencode/plugin/tui/context"
import { ProxyRpc } from "./rpc.js"
import type { ProxyStatus, ProxyTestResult } from "./rpc.js"
import {
  buildProxyMenu,
  deriveProxyName,
  proxyDescription,
  proxyStatusLine,
  testResultText,
  type ProxyMenuValue,
} from "./tui/menu.js"

interface AddedProxy {
  readonly id: string
  readonly status: ProxyStatus
}

/** The RPC contract wraps mutating/read results in `{ status }`. */
interface StatusEnvelope {
  readonly status: ProxyStatus
}

interface ProxyActions {
  readonly status: () => Promise<ProxyStatus | undefined>
  readonly add: (input: {
    readonly name: string
    readonly url: string
  }) => Promise<AddedProxy | undefined>
  readonly remove: (input: { readonly id: string }) => Promise<ProxyStatus | undefined>
  readonly use: (input: { readonly id: string }) => Promise<ProxyStatus | undefined>
  readonly disable: () => Promise<ProxyStatus | undefined>
  readonly setNoProxy: (input: { readonly value: string }) => Promise<ProxyStatus | undefined>
  readonly test: (input: { readonly id: string }) => Promise<ProxyTestResult | undefined>
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === "string" && error) return error
  if (error && typeof error === "object") {
    const message = Reflect.get(error, "message")
    if (typeof message === "string" && message) return message
    const type = Reflect.get(error, "type")
    if (typeof type === "string" && type) return type
  }
  return "Proxy request failed"
}

/** Local URL validation can echo the input; never let that include credentials. */
function redactURLs(message: string): string {
  return message.replace(/[^\s/@]+@/g, "***@")
}

/** Exported for the unit tests; the TUI uses it through the commands below. */
export function createProxyActions(context: Context): ProxyActions {
  // The contract methods use raw JSON schemas, so their output type is
  // `unknown`; each wrapper casts to the matching exported result type.
  const rpc = context.client.rpc(ProxyRpc)

  async function guard<Value>(call: () => Promise<unknown>): Promise<Value | undefined> {
    try {
      return (await call()) as Value
    } catch (error) {
      context.ui.toast.show({
        title: "Proxy",
        message: errorMessage(error),
        variant: "error",
      })
      return undefined
    }
  }

  async function guardStatus(call: () => Promise<unknown>): Promise<ProxyStatus | undefined> {
    const result = await guard<StatusEnvelope>(call)
    return result?.status
  }

  return {
    status: () => guardStatus(() => rpc.status({})),
    add: (input) => guard<AddedProxy>(() => rpc.add(input)),
    remove: (input) => guardStatus(() => rpc.remove(input)),
    use: (input) => guardStatus(() => rpc.use(input)),
    disable: () => guardStatus(() => rpc.disable({})),
    setNoProxy: (input) => guardStatus(() => rpc.setNoProxy(input)),
    test: (input) => guard<ProxyTestResult>(() => rpc.test(input)),
  }
}

export async function openProxyMenu(context: Context): Promise<void> {
  const actions = createProxyActions(context)

  while (true) {
    const status = await actions.status()
    if (!status) return

    const menu = buildProxyMenu(status)
    const choice = await context.ui.dialog.select<ProxyMenuValue>({
      title: menu.title,
      placeholder: "Search proxies and actions",
      current: menu.current,
      options: menu.options,
    })
    if (!choice) return

    switch (choice.type) {
      case "proxy":
        await useProxy(context, actions, status, choice.id)
        break
      case "add":
        await addProxy(context, actions)
        break
      case "test":
        await testProxy(context, actions, status)
        break
      case "no-proxy":
        await setNoProxy(context, actions, status)
        break
      case "disable":
        await disableProxy(context, actions)
        break
      case "remove":
        await removeProxy(context, actions, status)
        break
    }
  }
}

async function useProxy(
  context: Context,
  actions: ProxyActions,
  status: ProxyStatus,
  id: string,
): Promise<void> {
  const proxy = status.proxies.find((item) => item.id === id)
  const result = await actions.use({ id })
  if (!result) return

  const name = proxy?.name ?? id
  const message = !status.enabled
    ? `Enabled ${name}`
    : status.activeID === id
      ? `Active proxy: ${name}`
      : `Switched to ${name}`
  context.ui.toast.show({ title: "Proxy", message, variant: "success" })
}

function proxyURLPrompt(context: Context, value?: string) {
  return context.ui.dialog.prompt({
    title: "Proxy URL",
    description: "HTTP, HTTPS, SOCKS5 or SOCKS5H. Use socks5h:// when DNS should resolve at the proxy.",
    placeholder: "socks5h://user:pass@host:1080",
    value,
  })
}

async function addProxy(context: Context, actions: ProxyActions): Promise<void> {
  const name = await context.ui.dialog.prompt({
    title: "Add proxy",
    description: "Optional name. Leave blank to use host:port.",
    placeholder: "Work proxy",
  })
  if (name === undefined) return

  let input = await proxyURLPrompt(context)
  while (input !== undefined) {
    const url = input.trim()
    if (!url) {
      await context.ui.dialog.alert({
        title: "Invalid proxy URL",
        message: "A proxy URL is required.",
      })
      input = await proxyURLPrompt(context, input)
      continue
    }

    let label: string
    try {
      label = name.trim() || deriveProxyName(url)
    } catch (error) {
      await context.ui.dialog.alert({
        title: "Invalid proxy URL",
        message: redactURLs(errorMessage(error)),
      })
      input = await proxyURLPrompt(context, url)
      continue
    }

    const added = await actions.add({ name: label, url })
    if (!added) {
      const retry = await context.ui.dialog.confirm({
        title: "Add proxy",
        message: "The proxy could not be added. Try again?",
        label: { confirm: "Try again", cancel: "Back" },
      })
      if (!retry) return
      input = await proxyURLPrompt(context, url)
      continue
    }

    context.ui.toast.show({
      title: "Proxy",
      message: `Added ${label}`,
      variant: "success",
    })

    const use = await context.ui.dialog.confirm({
      title: "Add proxy",
      message: `Use ${label} now?`,
      label: { confirm: "Use it now", cancel: "Not now" },
    })
    if (use) {
      const used = await actions.use({ id: added.id })
      if (used) {
        context.ui.toast.show({
          title: "Proxy",
          message: `Enabled ${label}`,
          variant: "success",
        })
      }
    }
    return
  }
}

async function testProxy(
  context: Context,
  actions: ProxyActions,
  status: ProxyStatus,
): Promise<void> {
  const active = status.active
  if (!active) {
    await context.ui.dialog.alert({
      title: "Proxy test",
      message: "There is no active proxy to test.",
    })
    return
  }

  const result = await actions.test({ id: active.id })
  if (!result) return
  await context.ui.dialog.alert({
    title: "Proxy test",
    message: testResultText(result),
  })
}

async function setNoProxy(
  context: Context,
  actions: ProxyActions,
  status: ProxyStatus,
): Promise<void> {
  const value = await context.ui.dialog.prompt({
    title: "Set NO_PROXY",
    description: "Comma-separated hosts that bypass the proxy. Loopback is always included.",
    placeholder: "localhost,127.0.0.1,.internal",
    value: status.noProxy,
  })
  if (value === undefined) return

  const result = await actions.setNoProxy({ value })
  if (!result) return
  context.ui.toast.show({
    title: "Proxy",
    message: value.trim() ? "NO_PROXY updated" : "NO_PROXY cleared",
    variant: "success",
  })
}

async function disableProxy(context: Context, actions: ProxyActions): Promise<void> {
  const confirmed = await context.ui.dialog.confirm({
    title: "Disable proxy",
    message: "Stop routing provider traffic through a proxy?",
    label: { confirm: "Disable", cancel: "Cancel" },
  })
  if (!confirmed) return

  const result = await actions.disable()
  if (!result) return
  context.ui.toast.show({
    title: "Proxy",
    message: "Proxy disabled",
    variant: "success",
  })
}

async function removeProxy(
  context: Context,
  actions: ProxyActions,
  status: ProxyStatus,
): Promise<void> {
  const id = await context.ui.dialog.select<string>({
    title: "Remove proxy",
    placeholder: "Select a proxy to remove",
    options: status.proxies.map((proxy) => ({
      title: `${proxy.active ? "● " : ""}${proxy.name}`,
      description: proxyDescription(proxy),
      value: proxy.id,
    })),
  })
  if (id === undefined) return

  const proxy = status.proxies.find((item) => item.id === id)
  const confirmed = await context.ui.dialog.confirm({
    title: "Remove proxy",
    message: proxy ? `Remove ${proxy.name}?` : "Remove the selected proxy?",
    label: { confirm: "Remove", cancel: "Cancel" },
  })
  if (!confirmed) return

  const result = await actions.remove({ id })
  if (!result) return
  context.ui.toast.show({
    title: "Proxy",
    message: `Removed ${proxy?.name ?? "proxy"}`,
    variant: "success",
  })
}

async function showProxyStatus(context: Context): Promise<void> {
  const status = await createProxyActions(context).status()
  if (!status) return
  context.ui.toast.show({
    title: "Proxy",
    message: proxyStatusLine(status),
    variant: status.enabled ? "success" : "info",
  })
}

const plugin = {
  id: "proxy-manager.tui",
  setup(context: Context): void {
    // The factory is pure and contains no awaits; async work starts in `run`.
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "proxy.manage",
          title: "Proxy manager",
          description: "Add, switch, test and disable provider proxies.",
          group: "Proxy",
          palette: true,
          slash: { name: "proxy", aliases: ["proxies", "proxy-manager"] },
          run: async () => {
            await openProxyMenu(context)
          },
        },
        {
          id: "proxy.status",
          title: "Proxy status",
          description: "Show whether proxying is enabled and which proxy is active.",
          group: "Proxy",
          palette: true,
          slash: { name: "proxy-status" },
          run: async () => {
            await showProxyStatus(context)
          },
        },
      ],
    }))
  },
}

export default plugin
