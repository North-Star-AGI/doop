import { afterAll, beforeAll, expect, it } from 'vitest'
import { Client, startServer, type Server } from './harness.ts'

/*
 * Who may open a canvas is what the database says: a change made there by hand (an operator's
 * fix, a script) holds, without a restart, and no save from the server's memory puts it back.
 */

let server: Server
let owner: Client
let canvasId: string
let frameId: string

beforeAll(async () => {
  server = await startServer()
  owner = await new Client(server).signUp('owner@test.dev', 'Owner')
  canvasId = (await (await owner.post('/api/canvases', { name: 'Shared' })).json()).id
  frameId = (await (await owner.post(`/api/canvases/${canvasId}/frames`, { name: 'F1' })).json()).id
}, 70_000)

afterAll(() => server?.stop())

const accessRow = async () =>
  (await server.sql(`select owner_id, link_access from canvases where id = '${canvasId}'`))[0]

it('keeps a share link closed in the database through the next edit', async () => {
  expect((await owner.patch(`/api/canvases/${canvasId}`, { linkAccess: 'edit' })).status).toBe(200)
  await server.settleWrites()
  expect(await accessRow()).toMatchObject({ link_access: 'edit' })

  await server.sql(`update canvases set link_access = null where id = '${canvasId}'`)
  expect((await owner.patch(`/api/frames/${frameId}`, { name: 'Edited' })).status).toBe(200)
  expect((await owner.patch(`/api/canvases/${canvasId}`, { name: 'Renamed' })).status).toBe(200)
  await server.settleWrites()

  expect(await accessRow()).toMatchObject({ link_access: null })
})

it('writes only the access column a change makes, leaving the others as the database has them', async () => {
  const moved = (await (await owner.post('/api/canvases', { name: 'Moved' })).json()).id
  expect((await owner.patch(`/api/canvases/${moved}`, { linkAccess: 'edit' })).status).toBe(200)
  await server.settleWrites()
  await server.sql(`update canvases set link_access = null where id = '${moved}'`)

  const workspaceId = (await (await owner.post('/api/workspaces', { name: 'Studio' })).json()).id
  expect((await owner.put(`/api/canvases/${moved}/workspace`, { workspaceId })).status).toBe(200)
  await server.settleWrites()

  const [row] = await server.sql(`select link_access, workspace_id from canvases where id = '${moved}'`)
  expect(row).toMatchObject({ link_access: null, workspace_id: workspaceId })
})
