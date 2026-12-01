import type { Canvas, ClientMessage } from '../shared/types.ts'
import { higherRole, roleAllows, type CanvasRole } from '../shared/canvasRole.ts'
import { accessRole, folderRoleAllows, higherFolderRole, canvasRoleOf, type FolderRole } from '../shared/folders.ts'
import * as folders from './folders.ts'
import { store } from './store.ts'
import { getWorkspace, hasRole, isWorkspaceMember, linkSharingAllowed } from './workspaces.ts'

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

/** What this user may do on this canvas, or null for no access at all. */
export function canvasRole(userId: string | undefined, canvas: Canvas): CanvasRole | null {
  if (!canvas.ownerId) return 'edit'
  if (!userId) return null
  return higherRole(durableRole(userId, canvas), sharedLinkLevel(canvas))
}

/** What this user may do on this canvas for good — as its owner, an invited
 *  member, or through its workspace and folder — never counting the share link. */
function durableRole(userId: string | undefined, canvas: Canvas): CanvasRole | null {
  if (!userId || !canvas.ownerId) return null
  const invited = invitedRole(userId, canvas)
  /* a personal canvas, or one whose workspace is gone, is its owner's */
  if (!canvas.workspaceId || !getWorkspace(canvas.workspaceId)) return canvas.ownerId === userId ? 'edit' : invited
  const role = workspaceRoleOn(userId, canvas)
  return higherRole(role && canvasRoleOf(role), invited)
}

function invitedRole(userId: string, canvas: Canvas): CanvasRole | null {
  if (!canvas.memberIds?.includes(userId)) return null
  return canvas.memberRoles?.[userId] ?? 'edit'
}

/** What the canvas's workspace gives this user on it: its owner and admins
 *  approve everywhere; a member gets the folder's role, or edit on the top
 *  level. Null for someone outside the workspace, or a canvas not in one. */
function workspaceRoleOn(userId: string, canvas: Canvas): FolderRole | null {
  const workspaceId = canvas.workspaceId
  if (!workspaceId || !isWorkspaceMember(workspaceId, userId)) return null
  if (hasRole(workspaceId, userId, 'admin')) return 'approve'
  return canvas.folderId ? memberFolderRole(userId, canvas.folderId) : 'edit'
}

/** A plain member's role in a folder: what its top-level folder gives everyone,
 *  or what it gives them and their groups, whichever is more. A folder that is
 *  gone gives nothing, so its canvases fail closed. */
function memberFolderRole(userId: string, folderId: string): FolderRole | null {
  const root = folders.rootFolder(folderId)
  if (!root) return null
  return higherFolderRole(accessRole(root.access), folders.grantedRole(root.id, userId))
}

/** What this user may do in a folder: null when they may not see it at all. */
export function folderRoleFor(userId: string | undefined, folderId: string): FolderRole | null {
  const folder = folders.getFolder(folderId)
  if (!folder || !userId || !isWorkspaceMember(folder.workspaceId, userId)) return null
  if (hasRole(folder.workspaceId, userId, 'admin')) return 'approve'
  return memberFolderRole(userId, folderId)
}

/** May this user rename or delete a folder? A top-level folder, whose sharing
 *  decides who sees what, is the workspace owner's and admins'; a subfolder is
 *  for sorting, and anyone who edits in it may. Its sharing is admins' alone. */
export function canManageFolder(userId: string | undefined, folderId: string): boolean {
  const folder = folders.getFolder(folderId)
  if (!folder || !userId) return false
  if (hasRole(folder.workspaceId, userId, 'admin')) return true
  return !!folder.parentId && folderRoleAllows(folderRoleFor(userId, folderId), 'edit')
}

/** May this user put a canvas (a new one, or one moved) in this workspace,
 *  in this folder or on its top level? */
export function mayFileIn(userId: string | undefined, workspaceId: string, folderId?: string): boolean {
  if (!userId || !isWorkspaceMember(workspaceId, userId)) return false
  if (!folderId) return true
  const folder = folders.getFolder(folderId)
  return !!folder && folder.workspaceId === workspaceId && folderRoleAllows(folderRoleFor(userId, folderId), 'edit')
}

/** The level the canvas's share link grants right now: what its owner set,
 *  unless its workspace has switched link sharing off, which closes every
 *  link in it whatever was stored. */
function sharedLinkLevel(canvas: Canvas): 'view' | 'comment' | 'edit' | null {
  if (!linkSharingAllowed(canvas.workspaceId)) return null
  const link = canvas.linkAccess
  return link === 'view' || link === 'comment' || link === 'edit' ? link : null
}

/** What a signed-out visitor may do: look, at most, and only at a canvas
 *  the owner shared by link (any level; the link's comment and edit rights
 *  need an account). An ownerless legacy canvas is left out, since anyone
 *  signed in can claim it. Only the room grants this: REST and MCP still
 *  need a session. */
export function guestCanvasRole(canvas: Canvas): 'view' | null {
  if (!canvas.ownerId) return null
  return sharedLinkLevel(canvas) ? 'view' : null
}

/** May this user read the canvas (open it, join its room, see its frames)? */
export function canAccessCanvas(userId: string | undefined, canvas: Canvas): boolean {
  return canvasRole(userId, canvas) !== null
}

/** May this user comment, reply, resolve and react? */
export function canCommentCanvas(userId: string | undefined, canvas: Canvas): boolean {
  return roleAllows(canvasRole(userId, canvas), 'comment')
}

/** May this user change the canvas: frames, pages, docs, assets, imports,
 *  agent work, approvals, versions? */
export function canEditCanvas(userId: string | undefined, canvas: Canvas): boolean {
  return roleAllows(canvasRole(userId, canvas), 'edit')
}

/** May this user mark the canvas's frames approved? Anyone who can edit it,
 *  unless its workspace keeps approval to approvers: then its owner and
 *  admins, and the people and groups its folder grants `approve`. */
export function canApproveCanvas(userId: string | undefined, canvas: Canvas): boolean {
  if (!canEditCanvas(userId, canvas)) return false
  const ws = canvas.workspaceId ? getWorkspace(canvas.workspaceId) : undefined
  if (!ws || ws.approvals !== 'approvers') return true
  return !!userId && workspaceRoleOn(userId, canvas) === 'approve'
}

/** Durable access only: the owner, invited members, and its workspace and
 *  folder — NOT share-link visitors at any level. Gates anything that would
 *  outlive the visit itself, like design-sync keys: a bearer secret minted or
 *  read through a share link would keep writing frames long after the owner
 *  turns the link off. `need` is edit unless the caller asks for less. */
export function hasDurableCanvasAccess(userId: string | undefined, canvas: Canvas, need: CanvasRole = 'edit'): boolean {
  return roleAllows(durableRole(userId, canvas), need)
}

/** Every canvas a user has for good, for their dashboard, search and agents. */
export function canvasesFor(userId: string) {
  return store.listCanvases(userId, (canvas) => durableRole(userId, canvas) !== null)
}

/** Is this user the canvas's owner, and still able to edit it for good? What
 *  only an owner may do (its share link, its Community listing) ends with the
 *  workspace or folder access that let them in: inside a workspace, having made
 *  a canvas grants nothing of itself, and a share link does not count. */
export function ownsCanvas(userId: string | undefined, canvas: Canvas): boolean {
  return !!userId && canvas.ownerId === userId && hasDurableCanvasAccess(userId, canvas)
}

/** Who may delete a canvas, move it out of its workspace or folder, or say who
 *  is invited to it: its owner while they can still edit it, and the
 *  owner/admins of the workspace it lives in — the org keeps control of the
 *  work done in its space. */
export function canManageCanvas(userId: string | undefined, canvas: Canvas): boolean {
  if (!userId) return false
  if (canvas.workspaceId && hasRole(canvas.workspaceId, userId, 'admin')) return true
  return ownsCanvas(userId, canvas)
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
