/* What the access gate reads from the database (server/accessReads.ts), taken from the server's
   memory instead, for a unit test that runs with no database: a person's workspaces, folders and
   grants from server/workspaces.ts and server/folders.ts (real or mocked by the test), and each
   canvas as the store's copy has it, every workspace sharing by link and approving as editors.

     vi.mock('../server/accessReads.ts', () => import('./memoryAccess.ts'))
*/
import type { CanvasAccess, FolderNode, PersonAccess, WorkspacePolicies } from '../server/accessReads.ts'
import { toLinkAccess } from '../shared/canvasRole.ts'
import type { FolderRole } from '../shared/folders.ts'
import type { WorkspaceRole } from '../shared/types.ts'

/** a module the test mocked may leave a function out: that part of the person is empty */
function tried<T>(read: () => T, fallback: T): T {
  try {
    return read()
  } catch {
    return fallback
  }
}

/* read when asked, not when this module loads: those modules import the one this stands in for */
async function person(userId: string): Promise<PersonAccess> {
  const workspaces = await import('../server/workspaces.ts')
  const folders = await import('../server/folders.ts')
  const { store } = await import('../server/store.ts')
  /* the workspaces they are in: as the module lists them, or as a mock answers for its canvases */
  const candidates = new Set(tried(() => workspaces.workspaceIdsFor(userId), [] as string[]))
  for (const canvas of store.allCanvases())
    if (canvas.workspaceId && tried(() => workspaces.isWorkspaceMember(canvas.workspaceId!, userId), false))
      candidates.add(canvas.workspaceId)
  const roles = new Map<string, WorkspaceRole>()
  for (const id of candidates) {
    const role: WorkspaceRole = tried(() => workspaces.hasRole(id, userId, 'owner'), false)
      ? 'owner'
      : tried(() => workspaces.hasRole(id, userId, 'admin'), false)
        ? 'admin'
        : 'member'
    roles.set(id, role)
  }
  const nodes = new Map<string, FolderNode>()
  const grants = new Map<string, FolderRole>()
  for (const id of roles.keys())
    for (const folder of tried(() => folders.foldersIn(id), [])) {
      nodes.set(folder.id, folder)
      const granted = tried(() => folders.grantedRole(folder.id, userId), null)
      if (granted) grants.set(folder.id, granted)
    }
  return { userId, workspaces: roles, folders: nodes, grants }
}

/* the canvas as the store holds it, undefined when it does not */
async function canvas(canvasId: string): Promise<CanvasAccess | undefined> {
  const { store } = await import('../server/store.ts')
  const held = store.getCanvas(canvasId)
  if (!held) return undefined
  return {
    id: held.id,
    ...(held.ownerId ? { ownerId: held.ownerId } : {}),
    linkAccess: toLinkAccess(held.linkAccess),
    ...(held.workspaceId ? { workspaceId: held.workspaceId } : {}),
    ...(held.workspaceId && held.folderId ? { folderId: held.folderId } : {}),
    invites: new Map((held.memberIds ?? []).map((id) => [id, held.memberRoles?.[id] ?? 'edit'])),
    linkSharing: 'allowed',
    approvals: 'editors',
  }
}

export async function accessOn(userId: string, canvasId: string): Promise<[PersonAccess, CanvasAccess | undefined]> {
  return [await person(userId), await canvas(canvasId)]
}

export function personAccess(userId: string): Promise<PersonAccess> {
  return person(userId)
}

export async function readPeopleAccess(userIds: readonly string[]): Promise<Map<string, PersonAccess>> {
  return new Map(await Promise.all(userIds.map(async (id) => [id, await person(id)] as const)))
}

export async function readCanvasesAccess(canvasIds: readonly string[]): Promise<Map<string, CanvasAccess>> {
  const found = new Map<string, CanvasAccess>()
  for (const id of canvasIds) {
    const access = await canvas(id)
    if (access) found.set(id, access)
  }
  return found
}

/* every workspace is there, sharing by link and approving as editors */
export async function workspacePolicies(ids: readonly string[]): Promise<Map<string, WorkspacePolicies>> {
  return new Map(ids.map((id) => [id, { linkSharing: 'allowed', approvals: 'editors' }]))
}

export async function accessWrite<T>(write: PromiseLike<T>): Promise<T> {
  return write
}

export class AccessNotSaved extends Error {}

export function forgetPeopleAccess(): void {}
