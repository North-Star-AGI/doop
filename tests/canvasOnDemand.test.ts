import { expect, it, vi } from 'vitest'
import type { Canvas } from '../shared/types.ts'

/* CANVASES_ON_DEMAND, in the store itself: a lookup of a canvas that is not in memory throws
   rather than answering "no such canvas", and a canvas with no row still answers none. The
   route side is canvasOnDemand.server.test.ts. */

vi.mock('../server/db/persist.ts', () => ({
  readCanvas: async (id: string): Promise<Canvas | undefined> =>
    id.startsWith('kept') ? { id, name: 'Kept', createdAt: 1, updatedAt: 1, frames: [] } : undefined,
  canvasWritesPending: () => false,
  forgetRevisionsFiled: () => {},
}))
vi.mock('../server/db/index.ts', () => ({ db: {} }))

const { CanvasNotLoadedError, store } = await import('../server/store.ts')
const { transaction } = await import('../server/journal.ts')

it('throws on a lookup of a canvas nothing opened, and answers none for one with no row', async () => {
  store.loadOnDemand()
  expect(() => store.getCanvas('kept')).toThrow(CanvasNotLoadedError)

  expect((await store.open('kept'))?.name).toBe('Kept')
  expect(store.getCanvas('kept')?.name).toBe('Kept')

  /* idle: dropped, and a lookup without opening throws again */
  store.evictIdle(1_000, Date.now() + 2_000)
  expect(store.canvasIfLoaded('kept')).toBeUndefined()
  expect(() => store.getCanvas('kept')).toThrow(CanvasNotLoadedError)

  expect(await store.open('missing')).toBeUndefined()
  expect(store.getCanvas('missing')).toBeUndefined()

  /* another canvas's reader reads a dropped one again, and leaves out one with no row */
  expect(await store.loadOthers(['kept', 'missing'], { tolerant: false })).toEqual(new Set())
  expect(store.componentsIfLoaded('kept')).toEqual([])
  expect(store.componentsIfLoaded('missing')).toBeUndefined()
})

it('does not take in a canvas deleted while an open was reading it', async () => {
  store.loadOnDemand()
  const opening = store.open('kept-deleted')
  transaction(() => store.deleteCanvas('kept-deleted'))
  expect(await opening).toBeUndefined()
  expect(store.getCanvas('kept-deleted')).toBeUndefined()
})

it('asks again on the next open for a library it could not read', async () => {
  store.loadOnDemand()
  let unread = new Set(['library'])
  let asked = 0
  store.setContentReach(
    () => [],
    async () => {
      asked++
      return unread
    },
  )
  await store.open('kept-consumer')
  expect(asked).toBe(1)
  /* not settled while the library is missing: the next open asks again */
  unread = new Set()
  await store.open('kept-consumer')
  expect(asked).toBe(2)
  /* settled once read */
  await store.open('kept-consumer')
  expect(asked).toBe(2)
})
