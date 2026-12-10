/**
 * Minimal local declarations for the subset of `bun:test` used by this repo.
 *
 * Bun ships these types, but the project intentionally avoids adding another
 * dev dependency just for `tsc --noEmit`; the suite itself runs under Bun.
 */
declare module "bun:test" {
  export interface Matchers {
    toBe(expected: unknown): void
    toEqual(expected: unknown): void
    toBeTruthy(): void
    toBeNull(): void
    toBeUndefined(): void
    toBeDefined(): void
    toBeGreaterThan(expected: number): void
    toBeGreaterThanOrEqual(expected: number): void
    toContain(expected: string): void
    toStartWith(expected: string): void
    toHaveLength(expected: number): void
    toMatchObject(expected: Record<string, unknown>): void
    toThrow(expected?: string | RegExp): void
  }

  export interface AsyncMatchers {
    toThrow(expected?: string | RegExp): Promise<void>
    toBe(expected: unknown): Promise<void>
  }

  export interface Expectation extends Matchers {
    readonly not: Matchers
    readonly rejects: AsyncMatchers
    readonly resolves: AsyncMatchers
  }

  export function expect(value: unknown): Expectation

  export interface TestContext {
    readonly name: string
  }

  export interface TestFunction {
    (name: string, fn: (context: TestContext) => void | Promise<void>, timeout?: number): void
    skip: TestFunction
    only: TestFunction
    todo: (name: string) => void
  }

  export const test: TestFunction
  export const it: TestFunction
  export function describe(name: string, fn: () => void): void
  export function beforeEach(fn: () => void | Promise<void>): void
  export function afterEach(fn: () => void | Promise<void>): void
  export function beforeAll(fn: () => void | Promise<void>): void
  export function afterAll(fn: () => void | Promise<void>): void
}
