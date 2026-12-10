/**
 * Storage plumbing for the proxy manager.
 *
 * OpenCode creates one plugin instance per location. The proxy manager itself is
 * process-wide, so the store must be able to follow a replacement storage
 * backend when a plugin instance reloads. `StorageAdapter` is handed to the
 * store once; later setups only swap the underlying storage.
 */

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

export interface StorageEntryLike {
  readonly key: string
  readonly value: JsonValue
}

export interface StorageScanOptionsLike {
  readonly prefix: string
  readonly after?: string
  readonly limit?: number
}

export interface StorageScanResultLike {
  readonly entries: readonly StorageEntryLike[]
  readonly next?: string
}

export interface StorageLike {
  get(key: string): Promise<JsonValue | undefined>
  set(key: string, value: JsonValue): Promise<void>
  remove(key: string): Promise<void>
  scan(options: StorageScanOptionsLike): Promise<StorageScanResultLike>
}

export class StorageAdapter implements StorageLike {
  private current: StorageLike

  constructor(storage: StorageLike) {
    this.current = storage
  }

  /**
   * Point the adapter at the storage of the latest plugin instance. The store
   * keeps this adapter, so persisted state follows plugin reloads.
   */
  replace(storage: StorageLike): void {
    this.current = storage
  }

  get(key: string): Promise<JsonValue | undefined> {
    return this.current.get(key)
  }

  set(key: string, value: JsonValue): Promise<void> {
    return this.current.set(key, value)
  }

  remove(key: string): Promise<void> {
    return this.current.remove(key)
  }

  scan(options: StorageScanOptionsLike): Promise<StorageScanResultLike> {
    return this.current.scan(options)
  }
}
