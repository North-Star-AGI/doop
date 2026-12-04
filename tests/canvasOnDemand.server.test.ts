import { afterAll, beforeAll, expect, it } from 'vitest'
import type { Canvas, Frame } from '../shared/types.ts'
import { Client, startServer, type Server } from './harness.ts'

/* CANVASES_ON_DEMAND: a canvas nothing uses leaves the server's memory, and the next route that
   names it reads it again from the database (store.open in the REST load middleware). A short
   CANVAS_IDLE_MS, so the sweep runs every second. */

let server: Server
let owner: Client
let canvas: Canvas
let frame: Frame
/** canvases boot read: none, on demand */
let atBoot: number

beforeAll(async () => {
  server = await startServer({ CANVAS_IDLE_MS: '1000', CANVASES_ON_DEMAND: 'true' })
  atBoot = await inMemory()
  owner = await new Client(server).signUp('ondemand@test.dev', 'On Demand')
  canvas = await (await owner.post('/api/canvases', { name: 'On demand' })).json()
  frame = await (
    await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Card', html: '<p>kept card</p>' })
  ).json()
}, 120_000)

afterAll(() => server?.stop())

/** canvases in the server's memory, as /healthz/store reports them */
async function inMemory(): Promise<number> {
  return ((await (await fetch(`${server.base}/healthz/store`)).json()) as { canvases: number }).canvases
}

it('drops an idle canvas, and a route naming it reads it again', async () => {
  await expect.poll(inMemory, { timeout: 15_000, interval: 250 }).toBe(atBoot)

  /* the canvas route opens it: its metadata, then its frames' html */
  const read = await owner.get(`/api/canvases/${canvas.id}`)
  expect(read.status).toBe(200)
  const loaded: Canvas = await read.json()
  expect(loaded.name).toBe('On demand')
  expect(loaded.frames.find((f) => f.id === frame.id)?.html).toBe('<p>kept card</p>')
  expect(await inMemory()).toBe(atBoot + 1)
  await expect.poll(inMemory, { timeout: 15_000, interval: 250 }).toBe(atBoot)

  /* a frame route, its canvas not in memory: found by the frame's row, then written */
  expect((await owner.patch(`/api/frames/${frame.id}`, { html: '<p>edited card</p>' })).status).toBe(200)
  const again: Canvas = await (await owner.get(`/api/canvases/${canvas.id}`)).json()
  expect(again.frames.find((f) => f.id === frame.id)?.html).toBe('<p>edited card</p>')

  /* a canvas that does not exist is still not found */
  expect((await owner.get('/api/canvases/no-such-canvas')).status).toBe(404)
}, 60_000)

it('joins the room of a dropped canvas, and Home lists it with its frames and preview', async () => {
  const listed = async () => {
    const list: { id: string; frameCount: number; previewFrameId?: string }[] = await (
      await owner.get('/api/canvases')
    ).json()
    const found = list.find((c) => c.id === canvas.id)
    return { frameCount: found?.frameCount, previewFrameId: found?.previewFrameId }
  }
  await (await owner.get(`/api/canvases/${canvas.id}`)).json()
  const held = await listed()
  expect(held.frameCount).toBe(1)
  await expect.poll(inMemory, { timeout: 15_000, interval: 250 }).toBe(atBoot)

  /* from the rows: the same frame count and preview as the server's copy gave */
  expect(await listed()).toEqual(held)

  /* the join opens it, and the room is sent the canvas */
  expect(await owner.joinWs(canvas.id)).toEqual({ kind: 'init' })
}, 60_000)

it('answers a comment by its id once its canvas left memory', async () => {
  const opened: Canvas = await (await owner.get(`/api/canvases/${canvas.id}`)).json()
  const posted = await owner.post(`/api/canvases/${canvas.id}/comments`, {
    pageId: opened.pages?.[0]?.id,
    x: 0,
    y: 0,
    text: 'Look here',
  })
  expect(posted.status, await posted.clone().text()).toBe(200)
  const note = (await posted.json()) as { id: string }
  await expect.poll(inMemory, { timeout: 15_000, interval: 250 }).toBe(atBoot)

  /* the route names only the comment: its canvas is found by the comment's row and opened */
  expect((await owner.post(`/api/comments/${note.id}/replies`, { text: 'Seen' })).status).toBe(200)
  await expect.poll(inMemory, { timeout: 15_000, interval: 250 }).toBe(atBoot)
  expect((await owner.post(`/api/comments/${note.id}/resolve`, {})).status).toBe(200)
}, 60_000)

it('reads a dropped library again when a canvas of its workspace opens, and the canvases an import reads', async () => {
  const workspaceId = ((await (await owner.post('/api/workspaces', { name: 'Team' })).json()) as { id: string }).id
  const made = async (name: string, inWorkspace: boolean) =>
    ((await (await owner.post('/api/canvases', { name, ...(inWorkspace ? { workspaceId } : {}) })).json()) as Canvas).id
  const libraryId = await made('Design system', true)
  const consumerId = await made('Landing', true)
  const sourceId = await made('Sketches', false)
  const component = (canvasId: string, name: string) =>
    owner.post(`/api/canvases/${canvasId}/components`, { name, html: `<div class="${name}">${name}</div>`, css: '' })
  expect((await component(libraryId, 'Button')).status).toBe(200)
  expect((await component(sourceId, 'Card')).status).toBe(200)
  expect((await owner.post(`/api/canvases/${libraryId}/library/publish`, {})).status).toBe(200)
  await expect.poll(inMemory, { timeout: 15_000, interval: 250 }).toBe(atBoot)

  /* opening the consumer opens its workspace's library with it */
  const offered = (await (await owner.get(`/api/canvases/${consumerId}/component-libraries`)).json()) as {
    id: string
    library?: boolean
    components: { name: string }[]
  }[]
  expect(offered.find((entry) => entry.library)).toMatchObject({ id: libraryId, components: [{ name: 'Button' }] })
  /* a frame naming the published component takes it up */
  const frame = await owner.post(`/api/canvases/${consumerId}/frames`, {
    name: 'Hero',
    html: '<!doctype html><html><head></head><body><doop-use component="Button"></doop-use></body></html>',
  })
  expect(frame.status).toBe(200)
  await expect.poll(inMemory, { timeout: 15_000, interval: 250 }).toBe(atBoot)

  /* a copy from a canvas that left memory, and the library asked who uses it */
  const imported = await owner.post(`/api/canvases/${consumerId}/components/import`, {
    sourceCanvasId: sourceId,
    component: 'Card',
  })
  expect(imported.status, await imported.clone().text()).toBe(200)
  await expect.poll(inMemory, { timeout: 15_000, interval: 250 }).toBe(atBoot)
  const libraries = (await (await owner.get(`/api/workspaces/${workspaceId}/libraries`)).json()) as {
    id: string
    usedBy: number
  }[]
  expect(libraries).toEqual([expect.objectContaining({ id: libraryId, usedBy: 1 })])
}, 120_000)

it('boots with no canvas in memory, and opens one when asked', async () => {
  await server.stop({ keepData: true })
  server = await startServer({ CANVAS_IDLE_MS: '1000', CANVASES_ON_DEMAND: 'true' }, server.dataDir)
  owner = new Client(server)
  const signedIn = await owner.post('/api/auth/sign-in/email', {
    email: 'ondemand@test.dev',
    password: 'password12345',
  })
  expect(signedIn.status).toBe(200)

  /* boot read no canvas, and made no second welcome canvas */
  expect(await inMemory()).toBe(0)
  expect(await server.sql(`select id from canvases where name = 'Welcome Canvas'`)).toHaveLength(1)

  /* a route opens a canvas, which leaves again, and a room joins it */
  const read: Canvas = await (await owner.get(`/api/canvases/${canvas.id}`)).json()
  expect(read.frames.find((f) => f.id === frame.id)?.html).toBe('<p>edited card</p>')
  expect(await inMemory()).toBe(1)
  await expect.poll(inMemory, { timeout: 15_000, interval: 250 }).toBe(0)
  expect(await owner.joinWs(canvas.id)).toEqual({ kind: 'init' })
}, 120_000)
