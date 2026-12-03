import type { Canvas, CanvasMeta, ClientMessage } from '../shared/types.ts'
import { higherRole, roleAllows, toLinkAccess, type CanvasRole } from '../shared/canvasRole.ts'
import {
  MAX_FOLDER_DEPTH,
  accessRole,
  canvasRoleOf,
  folderRoleAllows,
  higherFolderRole,
  type FolderRole,
} from '../shared/folders.ts'
import {
  accessOn,
  workspacePolicies,
  personAccess,
  readCanvasesAccess,
  readCanvasesReaching,
  readPeopleAccess,
  type CanvasAccess,
  type FolderNode,
  type PersonAccess,
  type WorkspacePolicies,
} from './accessReads.ts'
import { store } from './store.ts'

/**
 * Canvas access, Figma-style: private by default. A personal canvas is its
 * owner's and its invited members'. A workspace canvas is what the workspace
 * says: its owners and admins get everything, and a member gets the canvas's
 * folder role (shared/folders.ts: the top-level folder's access for everyone
 * else plus its grants to people and groups), or edit on the workspace's top
 * level. Inside a workspace having made the canvas grants nothing of itself,
 * so a person who leaves the workspace or a folder loses its canvases with it.
 * An invite to the one canvas (at view, comment or edit) and the share link
 * (linkAccess 'view' | 'comment' | 'edit' — unset means 'none') add to that.
 * A person's role is the highest of everything that applies: grants add up,
 * nothing takes access away. Ownerless (pre-auth/legacy) canvases stay open
 * so they can be claimed.
 *
 * Every canvas-scoped surface — REST, the WS join, MCP tools — must gate
 * through canvasRole and the helpers built on it: canAccessCanvas (read),
 * canCommentCanvas, canEditCanvas and canApproveCanvas. A write gated on read
 * alone hands a view link edit rights.
 *
 * The decisions are pure (`roleFrom` and its neighbours) over what
 * server/accessReads.ts reads from Postgres: the person's side and the
 * canvas's. A canvas with no row gives nobody anything. The helpers read, then
 * decide, so each is async; a person's canvas list reads the person once and
 * their canvases' rows in one query (`listedCanvasesFor`), and other loops
 * decide each canvas from the server's copy (`canvasRoles`).
 */
/**
 * Instance admins. Deliberately NOT consulted by canAccessCanvas: that gate
 * is shared with MCP, so an admin branch there would hand every agent holding
 * an admin's OAuth token read/write on every canvas in the instance. Admins
 * get their own routes (server/admin.ts), and reach a specific canvas by
 * impersonating its owner — which goes through the gate below as that owner,
 * leaving session.impersonatedBy behind as the audit trail.
 */
export function isAdmin(user: { role?: string | null } | undefined): boolean {
  return user?.role === 'admin'
}

/* ---- decisions over what was read (server/accessReads.ts) ---- */

/** What this person may do on this canvas, or null for no access at all. */
function roleFrom(person: PersonAccess | undefined, canvas: CanvasAccess | undefined): CanvasRole | null {
  if (!canvas) return null
  if (!canvas.ownerId) return 'edit'
  if (!person) return null
  return higherRole(durableFrom(person, canvas), sharedLinkLevel(canvas))
}

/** What this person may do on this canvas for good — as its owner, an invited
 *  member, or through its workspace and folder — never counting the share link. */
function durableFrom(person: PersonAccess | undefined, canvas: CanvasAccess | undefined): CanvasRole | null {
  if (!person || !canvas?.ownerId) return null
  const invited = canvas.invites.get(person.userId) ?? null
  /* a personal canvas, or one whose workspace is gone, is its owner's */
  if (!canvas.workspaceId) return canvas.ownerId === person.userId ? 'edit' : invited
  const role = workspaceRoleOn(person, canvas)
  return higherRole(role && canvasRoleOf(role), invited)
}

/** What the canvas's workspace gives this person on it: its owner and admins
 *  approve everywhere; a member gets the folder's role, or edit on the top
 *  level. Null for someone outside the workspace, or a canvas not in one. */
function workspaceRoleOn(
  person: PersonAccess,
  canvas: Pick<CanvasAccess, 'workspaceId' | 'folderId'>,
): FolderRole | null {
  const role = canvas.workspaceId ? person.workspaces.get(canvas.workspaceId) : undefined
  if (!role) return null
  if (role !== 'member') return 'approve'
  return canvas.folderId ? memberFolderRole(person, canvas.folderId, canvas.workspaceId) : 'edit'
}

/** The top-level folder a folder sits under (itself when it is one). Undefined
 *  for a folder that is gone or a chain that does not end, so access fails closed. */
function rootFolder(person: PersonAccess, folderId: string): FolderNode | undefined {
  let folder = person.folders.get(folderId)
  for (let depth = 0; folder && depth < MAX_FOLDER_DEPTH; depth++) {
    if (!folder.parentId) return folder
    folder = person.folders.get(folder.parentId)
  }
  return undefined
}

/** A plain member's role in a folder: what its top-level folder gives everyone,
 *  or what it gives them and their groups, whichever is more. A folder that is
 *  gone gives nothing, so its canvases fail closed. */
function memberFolderRole(person: PersonAccess, folderId: string, workspaceId?: string): FolderRole | null {
  const root = rootFolder(person, folderId)
  /* a folder of another workspace than the canvas's gives nothing either */
  if (!root || (workspaceId !== undefined && root.workspaceId !== workspaceId)) return null
  return higherFolderRole(accessRole(root.access), person.grants.get(root.id) ?? null)
}

/** The level the canvas's share link grants right now: what its owner set,
 *  unless its workspace has switched link sharing off, which closes every
 *  link in it whatever was stored. */
function sharedLinkLevel(canvas: CanvasAccess): 'view' | 'comment' | 'edit' | null {
  if (canvas.linkSharing === 'off' || canvas.linkAccess === 'none') return null
  return canvas.linkAccess
}

/** May this person mark the canvas's frames approved? Anyone who can edit it,
 *  unless its workspace keeps approval to approvers: then its owner and
 *  admins, and the people and groups its folder grants `approve`. */
function approverFrom(person: PersonAccess | undefined, canvas: CanvasAccess | undefined): boolean {
  if (!canvas || !roleAllows(roleFrom(person, canvas), 'edit')) return false
  if (!canvas.workspaceId || canvas.approvals !== 'approvers') return true
  return !!person && workspaceRoleOn(person, canvas) === 'approve'
}

/** What a signed-out visitor may do: look, at most, and only at a canvas
 *  the owner shared by link (any level; the link's comment and edit rights
 *  need an account). An ownerless legacy canvas is left out, since anyone
 *  signed in can claim it. Only the room grants this: REST and MCP still
 *  need a session. */
function guestRoleFrom(canvas: CanvasAccess | undefined): 'view' | null {
  if (!canvas?.ownerId) return null
  return sharedLinkLevel(canvas) ? 'view' : null
}

/* ---- reading, then deciding ---- */

/** The canvas's access as the database has it; undefined when it has no row. */
async function canvasAccess(canvas: Canvas): Promise<CanvasAccess | undefined> {
  return (await readCanvasesAccess([canvas.id])).get(canvas.id)
}

/** The canvas's access as this server's copy has it: for lists, which loop over memory until
 *  they move to SQL (the server-state plan's step 5), with its workspace's policies as read. A
 *  workspace canvas whose policies were not read is decided closed: no share link, approval to
 *  approvers. */
function fromMemory(canvas: Canvas, policies?: WorkspacePolicies): CanvasAccess {
  return {
    id: canvas.id,
    ...(canvas.ownerId ? { ownerId: canvas.ownerId } : {}),
    linkAccess: toLinkAccess(canvas.linkAccess),
    ...(canvas.workspaceId ? { workspaceId: canvas.workspaceId } : {}),
    ...(canvas.workspaceId && canvas.folderId ? { folderId: canvas.folderId } : {}),
    invites: new Map((canvas.memberIds ?? []).map((id) => [id, canvas.memberRoles?.[id] ?? 'edit'])),
    linkSharing: !canvas.workspaceId ? 'allowed' : (policies?.linkSharing ?? 'off'),
    approvals: !canvas.workspaceId ? 'editors' : (policies?.approvals ?? 'approvers'),
  }
}

/** The person and the canvas, for one decision (accessReads.ts `accessOn`). */
async function both(
  userId: string | undefined,
  canvas: Canvas,
): Promise<[PersonAccess | undefined, CanvasAccess | undefined]> {
  if (!userId) return [undefined, await canvasAccess(canvas)]
  return accessOn(userId, canvas.id)
}

/** What this user may do on this canvas, or null for no access at all. */
export async function canvasRole(userId: string | undefined, canvas: Canvas): Promise<CanvasRole | null> {
  return roleFrom(...(await both(userId, canvas)))
}

/** The role and whether they may approve, from one read: what a room connection and the canvas
 *  page are told. Signed out, a guest's role. */
export async function canvasAccessFor(
  userId: string | undefined,
  canvas: Canvas,
): Promise<{ role: CanvasRole | null; approver: boolean }> {
  const [person, access] = await both(userId, canvas)
  if (!person) return { role: guestRoleFrom(access), approver: false }
  return { role: roleFrom(person, access), approver: approverFrom(person, access) }
}

/** A signed-out visitor's role on the canvas (guestRoleFrom). */
export async function guestCanvasRole(canvas: Canvas): Promise<'view' | null> {
  return guestRoleFrom(await canvasAccess(canvas))
}

/** May this user read the canvas (open it, join its room, see its frames)? */
export async function canAccessCanvas(userId: string | undefined, canvas: Canvas): Promise<boolean> {
  return (await canvasRole(userId, canvas)) !== null
}

/** May this user comment, reply, resolve and react? */
export async function canCommentCanvas(userId: string | undefined, canvas: Canvas): Promise<boolean> {
  return roleAllows(await canvasRole(userId, canvas), 'comment')
}

/** May this user change the canvas: frames, pages, docs, assets, imports,
 *  agent work, approvals, versions? */
export async function canEditCanvas(userId: string | undefined, canvas: Canvas): Promise<boolean> {
  return roleAllows(await canvasRole(userId, canvas), 'edit')
}

/** May this user mark the canvas's frames approved (approverFrom)? */
export async function canApproveCanvas(userId: string | undefined, canvas: Canvas): Promise<boolean> {
  return approverFrom(...(await both(userId, canvas)))
}

/** Durable access only: the owner, invited members, and its workspace and
 *  folder — NOT share-link visitors at any level. Gates anything that would
 *  outlive the visit itself, like design-sync keys: a bearer secret minted or
 *  read through a share link would keep writing frames long after the owner
 *  turns the link off. `need` is edit unless the caller asks for less. */
export async function hasDurableCanvasAccess(
  userId: string | undefined,
  canvas: Canvas,
  need: CanvasRole = 'edit',
): Promise<boolean> {
  return roleAllows(durableFrom(...(await both(userId, canvas))), need)
}

/** Which of these people have the canvas for good, at `need` at least: one read of the canvas and
 *  one of the people, whatever their number. */
export async function durableHolders(
  userIds: readonly string[],
  canvas: Canvas,
  need: CanvasRole = 'edit',
): Promise<string[]> {
  const [people, access] = await Promise.all([readPeopleAccess(userIds), canvasAccess(canvas)])
  return userIds.filter((id) => roleAllows(durableFrom(people.get(id), access), need))
}

/** Which of these people may read the canvas at all, share link included. */
export async function readersOf(userIds: readonly string[], canvas: Canvas): Promise<string[]> {
  const [people, access] = await Promise.all([readPeopleAccess(userIds), canvasAccess(canvas)])
  return userIds.filter((id) => roleFrom(people.get(id), access) !== null)
}

/** Several connections' access, from one read of their canvases and one of their people: what an
 *  access change re-decides for the rooms it touches. */
export async function connectionsAccess(
  connections: readonly { canvas: Canvas; userId?: string }[],
): Promise<{ role: CanvasRole | null; approver: boolean }[]> {
  const [canvases, people] = await Promise.all([
    readCanvasesAccess(connections.map(({ canvas }) => canvas.id)),
    readPeopleAccess(connections.flatMap(({ userId }) => (userId ? [userId] : []))),
  ])
  return connections.map(({ canvas, userId }) => {
    const access = canvases.get(canvas.id)
    const person = userId ? people.get(userId) : undefined
    if (!person) return { role: guestRoleFrom(access), approver: false }
    return { role: roleFrom(person, access), approver: approverFrom(person, access) }
  })
}

/** One person's roles on the canvases this server holds: their access read once, each canvas
 *  decided from its copy in memory. For lists and loops over many canvases, which move to SQL
 *  with the server-state plan's step 5; one canvas on its own is decided by `canvasRole`. */
export async function canvasRoles(userId: string): Promise<{
  role: (canvas: Canvas) => CanvasRole | null
  durable: (canvas: Canvas) => CanvasRole | null
  /** the canvases they have for good, newest first */
  held: () => Canvas[]
}> {
  const person = await personAccess(userId)
  /* in one query, the policies of the workspaces that can matter: those holding a canvas shared by
     link (a workspace that switched link sharing off closes every link in it), and those of their
     own canvases they are not in (a canvas whose workspace is gone is its owner's) */
  const asked = new Set<string>()
  for (const canvas of store.allCanvases()) {
    if (!canvas.workspaceId) continue
    if (canvas.linkAccess || (canvas.ownerId === userId && !person.workspaces.has(canvas.workspaceId)))
      asked.add(canvas.workspaceId)
  }
  const policies = await workspacePolicies([...asked])
  const access = (canvas: Canvas) => {
    const held = fromMemory(canvas, canvas.workspaceId ? policies.get(canvas.workspaceId) : undefined)
    if (held.workspaceId && asked.has(held.workspaceId) && !policies.has(held.workspaceId)) delete held.workspaceId
    return held
  }
  const durable = (canvas: Canvas) => durableFrom(person, access(canvas))
  return {
    role: (canvas) => roleFrom(person, access(canvas)),
    durable,
    held: () =>
      store
        .allCanvases()
        .filter((canvas) => durable(canvas) !== null)
        .sort((a, b) => b.updatedAt - a.updatedAt),
  }
}

/** Every canvas a user has for good, newest change first, as their dashboard lists it: read from
 *  Postgres (accessReads.ts `readCanvasesReaching`), each row decided like a single canvas.
 *  `people` is its owner, then the people invited to it. */
export async function listedCanvasesFor(userId: string): Promise<{ meta: CanvasMeta; people: string[] }[]> {
  const person = await personAccess(userId)
  const listed = (await readCanvasesReaching(person)).flatMap(({ access, ...row }) => {
    if (durableFrom(person, access) === null) return []
    /* its name, last change and frames come from the server's copy: a content save reaches the row
       a moment after it, and Home shows a rename or an edit at once */
    const held = store.getCanvas(access.id)
    const meta: CanvasMeta = {
      id: access.id,
      name: held?.name ?? row.name,
      ownerId: access.ownerId,
      shared: access.ownerId !== userId || undefined,
      ...(access.workspaceId ? { workspaceId: access.workspaceId } : {}),
      ...(access.folderId ? { folderId: access.folderId } : {}),
      createdAt: row.createdAt,
      updatedAt: held?.updatedAt ?? row.updatedAt,
      frameCount: held?.frames.length ?? 0,
      previewFrameId: held && store.previewFrameOf(held),
    }
    return [{ meta, people: [...new Set([...(access.ownerId ? [access.ownerId] : []), ...access.invites.keys()])] }]
  })
  return listed.sort((a, b) => b.meta.updatedAt - a.meta.updatedAt)
}

/** Every canvas a user has for good, for their dashboard, search and agents (`listedCanvasesFor`). */
export async function canvasesFor(userId: string): Promise<CanvasMeta[]> {
  return (await listedCanvasesFor(userId)).map(({ meta }) => meta)
}

/** Is this person the canvas's owner, and still able to edit it for good? What
 *  only an owner may do (its share link, its Community listing) ends with the
 *  workspace or folder access that let them in: inside a workspace, having made
 *  a canvas grants nothing of itself, and a share link does not count. */
function ownsFrom(person: PersonAccess | undefined, canvas: CanvasAccess | undefined): boolean {
  return !!person && !!canvas && canvas.ownerId === person.userId && roleAllows(durableFrom(person, canvas), 'edit')
}

export async function ownsCanvas(userId: string | undefined, canvas: Canvas): Promise<boolean> {
  return ownsFrom(...(await both(userId, canvas)))
}

/** Who may delete a canvas, move it out of its workspace or folder, or say who
 *  is invited to it: its owner while they can still edit it, and the
 *  owner/admins of the workspace it lives in — the org keeps control of the
 *  work done in its space. */
export async function canManageCanvas(userId: string | undefined, canvas: Canvas): Promise<boolean> {
  if (!userId) return false
  const [person, access] = await both(userId, canvas)
  const role = access?.workspaceId ? person?.workspaces.get(access.workspaceId) : undefined
  return (!!role && role !== 'member') || ownsFrom(person, access)
}

/* ---- folders ---- */

/** What this person may do in a folder: null when they may not see it at all. */
function folderRoleOn(person: PersonAccess, folderId: string): FolderRole | null {
  const folder = person.folders.get(folderId)
  if (!folder) return null
  if (person.workspaces.get(folder.workspaceId) !== 'member') return 'approve'
  return memberFolderRole(person, folderId)
}

/** One person's say in folders, their access read once: what they may do in a folder, whether
 *  they may manage it, and where they may put a canvas. */
export async function folderAccess(userId: string | undefined): Promise<{
  role: (folderId: string) => FolderRole | null
  manages: (folderId: string) => boolean
  mayFileIn: (workspaceId: string, folderId?: string) => boolean
}> {
  const person = userId ? await personAccess(userId) : undefined
  return {
    role: (folderId) => (person ? folderRoleOn(person, folderId) : null),
    /* a top-level folder, whose sharing decides who sees what, is the workspace owner's and
       admins'; a subfolder is for sorting, and anyone who edits in it may. Its sharing is
       admins' alone */
    manages: (folderId) => {
      const folder = person?.folders.get(folderId)
      if (!person || !folder) return false
      if (person.workspaces.get(folder.workspaceId) !== 'member') return true
      return !!folder.parentId && folderRoleAllows(folderRoleOn(person, folderId), 'edit')
    },
    /* a new canvas, or one moved, in this workspace: in this folder or on its top level */
    mayFileIn: (workspaceId, folderId) => {
      if (!person?.workspaces.has(workspaceId)) return false
      if (!folderId) return true
      const folder = person.folders.get(folderId)
      return !!folder && folder.workspaceId === workspaceId && folderRoleAllows(folderRoleOn(person, folderId), 'edit')
    },
  }
}

/** What this user may do in a folder: null when they may not see it at all. */
export async function folderRoleFor(userId: string | undefined, folderId: string): Promise<FolderRole | null> {
  return (await folderAccess(userId)).role(folderId)
}

/** May this user rename or delete a folder (`folderAccess`)? */
export async function canManageFolder(userId: string | undefined, folderId: string): Promise<boolean> {
  return (await folderAccess(userId)).manages(folderId)
}

/** May this user put a canvas (a new one, or one moved) in this workspace,
 *  in this folder or on its top level? */
export async function mayFileIn(userId: string | undefined, workspaceId: string, folderId?: string): Promise<boolean> {
  return (await folderAccess(userId)).mayFileIn(workspaceId, folderId)
}

/** The role an inbound room (WebSocket) message needs: cursors and viewports
 *  for anyone who can read, anything that marks or moves a frame for editors
 *  only. Unknown messages need edit, so a new type is closed until placed. */
export function roomMessageNeeds(msg: ClientMessage): CanvasRole {
  switch (msg.type) {
    case 'join':
    case 'page:load':
    case 'cursor':
    case 'viewport':
      return 'view'
    case 'editing':
    case 'frame:drag':
      return 'edit'
    default:
      return 'edit'
  }
}
