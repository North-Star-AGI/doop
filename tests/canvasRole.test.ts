import { describe, expect, it, vi } from 'vitest'
import type { Canvas } from '../shared/types.ts'

/* The access matrix behind every canvas gate (REST, the WS room, MCP): who
 * reads, who comments, who edits and who approves. Workspace membership,
 * folders and their grants are stubbed so the matrix needs no database. */
const world = vi.hoisted(() => ({
  /* who is in each workspace; 'ws-locked' has switched link sharing off */
  members: { 'ws-1': ['owner', 'teammate', 'admin', 'approver', 'viewer'], 'ws-locked': ['owner'] } as Record<
    string,
    string[]
  >,
  approvals: 'editors' as 'editors' | 'approvers',
  folders: new Map<string, { id: string; workspaceId: string; parentId: string | null; access: string }>(),
  /* folder id -> user id -> role */
  grants: new Map<string, Record<string, string>>(),
}))
vi.mock('../server/workspaces.ts', () => ({
  getWorkspace: (id: string) => (world.members[id] ? { id, approvals: world.approvals } : undefined),
  isWorkspaceMember: (workspaceId: string, userId: string | undefined) =>
    !!userId && !!world.members[workspaceId]?.includes(userId),
  hasRole: (workspaceId: string, userId: string | undefined) =>
    userId === 'admin' && !!world.members[workspaceId]?.includes(userId),
  linkSharingAllowed: (workspaceId: string | undefined) => workspaceId !== 'ws-locked',
}))
vi.mock('../server/folders.ts', () => ({
  getFolder: (id: string | undefined) => (id ? world.folders.get(id) : undefined),
  rootFolder: (id: string) => {
    let folder = world.folders.get(id)
    while (folder?.parentId) folder = world.folders.get(folder.parentId)
    return folder
  },
  grantedRole: (folderId: string, userId: string) => world.grants.get(folderId)?.[userId] ?? null,
}))

const {
  canAccessCanvas,
  canApproveCanvas,
  canCommentCanvas,
  canEditCanvas,
  canManageCanvas,
  canvasRole,
  guestCanvasRole,
  hasDurableCanvasAccess,
  roomMessageNeeds,
} = await import('../server/access.ts')
const { roleAllows, storedLinkAccess, toLinkAccess } = await import('../shared/canvasRole.ts')

function canvas(overrides: Partial<Canvas> = {}): Canvas {
  return {
    id: 'c1',
    name: 'Matrix',
    ownerId: 'owner',
    memberIds: ['member'],
    workspaceId: 'ws-1',
    createdAt: 0,
    updatedAt: 0,
    frames: [],
    ...overrides,
  }
}

describe('canvasRole', () => {
  it.each([
    [undefined, 'none'],
    ['none', 'none'],
    ['view', 'view'],
    ['comment', 'comment'],
    ['edit', 'edit'],
  ] as const)('a stranger on a %s link gets %s', (link, expected) => {
    const c = canvas({ linkAccess: link })
    expect(canvasRole('stranger', c)).toBe(expected === 'none' ? null : expected)
  })

  it.each(['owner', 'member', 'teammate'])('%s edits whatever the link says', (user) => {
    for (const link of [undefined, 'none', 'view', 'comment', 'edit'] as const) {
      expect(canvasRole(user, canvas({ linkAccess: link }))).toBe('edit')
    }
  })

  it('reads an unknown stored value as private', () => {
    const c = canvas({ linkAccess: 'admin' as unknown as Canvas['linkAccess'] })
    expect(canvasRole('stranger', c)).toBeNull()
  })

  it('gives signed-out callers nothing, even on an edit link', () => {
    expect(canvasRole(undefined, canvas({ linkAccess: 'edit' }))).toBeNull()
  })

  it.each(['view', 'comment', 'edit'] as const)(
    'closes a %s link in a workspace that switched link sharing off',
    (link) => {
      const c = canvas({ linkAccess: link, workspaceId: 'ws-locked' })
      expect(canvasRole('stranger', c)).toBeNull()
      expect(guestCanvasRole(c)).toBeNull()
      expect(canvasRole('owner', c)).toBe('edit')
      expect(canvasRole('member', c)).toBe('edit')
    },
  )

  it('keeps ownerless legacy canvases open so they can be claimed', () => {
    expect(canvasRole(undefined, canvas({ ownerId: undefined }))).toBe('edit')
  })
})

describe('folders, invites and approvers', () => {
  world.folders.set('board', { id: 'board', workspaceId: 'ws-1', parentId: null, access: 'none' })
  world.folders.set('board-q3', { id: 'board-q3', workspaceId: 'ws-1', parentId: 'board', access: 'edit' })
  world.folders.set('marketing', { id: 'marketing', workspaceId: 'ws-1', parentId: null, access: 'view' })
  world.grants.set('board', { viewer: 'view' })
  world.grants.set('marketing', { approver: 'approve', viewer: 'edit' })

  it('a private folder shows its canvases to the people it is shared with and to admins only', () => {
    const deck = canvas({ folderId: 'board', memberIds: [] })
    expect(canvasRole('teammate', deck)).toBeNull()
    expect(canvasRole('viewer', deck)).toBe('view')
    expect(canvasRole('admin', deck)).toBe('edit')
    /* having made it grants nothing inside a workspace */
    expect(canvasRole('owner', deck)).toBeNull()
    expect(canManageCanvas('owner', deck)).toBe(false)
    expect(canManageCanvas('admin', deck)).toBe(true)
  })

  it('a subfolder follows its top-level folder, whatever it stores', () => {
    const deck = canvas({ folderId: 'board-q3', memberIds: [] })
    expect(canvasRole('teammate', deck)).toBeNull()
    expect(canvasRole('viewer', deck)).toBe('view')
  })

  it('an open folder gives everyone its level, and its grants more', () => {
    const ebook = canvas({ folderId: 'marketing', memberIds: [] })
    expect(canvasRole('teammate', ebook)).toBe('view')
    expect(canvasRole('viewer', ebook)).toBe('edit')
    expect(canvasRole('approver', ebook)).toBe('edit')
  })

  it('a folder that is gone gives members nothing', () => {
    const lost = canvas({ folderId: 'deleted', memberIds: [] })
    expect(canvasRole('teammate', lost)).toBeNull()
    expect(canvasRole('admin', lost)).toBe('edit')
  })

  it('an invite carries its own role, and the highest grant wins', () => {
    const invited = canvas({ folderId: 'board', memberIds: ['teammate'], memberRoles: { teammate: 'comment' } })
    expect(canvasRole('teammate', invited)).toBe('comment')
    expect(canvasRole('teammate', canvas({ workspaceId: undefined, memberRoles: { member: 'view' } }))).toBe(null)
    expect(canvasRole('member', canvas({ workspaceId: undefined, memberRoles: { member: 'view' } }))).toBe('view')
    expect(canvasRole('teammate', canvas({ folderId: 'marketing', memberIds: ['teammate'] }))).toBe('edit')
  })

  it('someone who left the workspace keeps only what an invite or link gives them', () => {
    const made = canvas({ ownerId: 'leaver', memberIds: [] })
    expect(canvasRole('leaver', made)).toBeNull()
    expect(hasDurableCanvasAccess('leaver', made, 'view')).toBe(false)
  })

  it('approvers only: editors edit but only approvers and admins approve', () => {
    const ebook = canvas({ folderId: 'marketing', memberIds: [], linkAccess: 'edit' })
    const loose = canvas({ memberIds: [] })
    expect(canApproveCanvas('viewer', ebook)).toBe(true)
    world.approvals = 'approvers'
    try {
      expect(canEditCanvas('viewer', ebook)).toBe(true)
      expect(canApproveCanvas('viewer', ebook)).toBe(false)
      expect(canApproveCanvas('approver', ebook)).toBe(true)
      expect(canApproveCanvas('admin', ebook)).toBe(true)
      expect(canApproveCanvas('stranger', ebook)).toBe(false) // an edit link
      expect(canApproveCanvas('teammate', loose)).toBe(false) // the top level: admins only
      expect(canApproveCanvas('admin', loose)).toBe(true)
      expect(canApproveCanvas('teammate', ebook)).toBe(false) // views it
    } finally {
      world.approvals = 'editors'
    }
  })
})

describe('the read / comment / edit gates', () => {
  const table = [
    ['view', true, false, false],
    ['comment', true, true, false],
    ['edit', true, true, true],
    ['none', false, false, false],
  ] as const

  it.each(table)('a %s link: read %s, comment %s, edit %s', (link, read, comment, edit) => {
    const c = canvas({ linkAccess: link === 'none' ? undefined : link })
    expect(canAccessCanvas('stranger', c)).toBe(read)
    expect(canCommentCanvas('stranger', c)).toBe(comment)
    expect(canEditCanvas('stranger', c)).toBe(edit)
  })

  it('never counts a share link, at any level, as durable access', () => {
    for (const link of ['view', 'comment', 'edit'] as const) {
      expect(hasDurableCanvasAccess('stranger', canvas({ linkAccess: link }))).toBe(false)
    }
    expect(hasDurableCanvasAccess('teammate', canvas())).toBe(true)
  })
})

describe('room messages', () => {
  it('lets every reader share cursors and viewports but keeps frame edits to editors', () => {
    expect(roomMessageNeeds({ type: 'cursor', x: 1, y: 2 })).toBe('view')
    expect(roomMessageNeeds({ type: 'viewport', viewport: { x: 0, y: 0, zoom: 1, width: 1, height: 1 } })).toBe('view')
    expect(roomMessageNeeds({ type: 'editing', frameId: 'f1' })).toBe('edit')
    expect(roomMessageNeeds({ type: 'frame:drag', frameId: 'f1', x: 0, y: 0, width: 1, height: 1 })).toBe('edit')
  })

  it('treats a message type it does not know as an edit', () => {
    expect(roomMessageNeeds({ type: 'frame:delete' } as never)).toBe('edit')
  })
})

describe('link access values', () => {
  it('ranks roles view < comment < edit', () => {
    expect(roleAllows('edit', 'comment')).toBe(true)
    expect(roleAllows('comment', 'comment')).toBe(true)
    expect(roleAllows('comment', 'edit')).toBe(false)
    expect(roleAllows('view', 'comment')).toBe(false)
    expect(roleAllows(null, 'view')).toBe(false)
  })

  it('stores private as unset and reads legacy values back', () => {
    expect(storedLinkAccess('none')).toBeUndefined()
    expect(storedLinkAccess(null)).toBeUndefined()
    expect(storedLinkAccess('edit')).toBe('edit')
    expect(storedLinkAccess('view')).toBe('view')
    expect(toLinkAccess('bogus')).toBe('none')
  })
})
