import { and, eq, inArray } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { db } from './db/index.ts'
import * as t from './db/schema.ts'
import { afterCommit, recordUndo } from './journal.ts'
import {
  MAX_FOLDER_DEPTH,
  higherFolderRole,
  isFolderAccess,
  isFolderRole,
  isPrincipalType,
  type FolderAccess,
  type FolderRole,
  type PrincipalType,
} from '../shared/folders.ts'

/**
 * Folders and user groups: the state behind who opens which canvas of a
 * workspace (shared/folders.ts; the gate itself is server/access.ts). Like
 * workspace membership it lives in memory, since canvasRole reads it on every
 * request, room message and MCP call, and is written through to the database
 * once the operation commits.
 *
 * Access is set on top-level folders only: `access` for the workspace's other
 * members, and grants to people and groups. A subfolder is for sorting and
 * follows its top-level folder. This module knows nothing of workspace roles;
 * owners and admins are server/access.ts's business.
 *
 * A write that can take access away (a folder's access, a grant, a group
 * member leaving, a group going) is saved before memory changes and before it
 * answers, as a workspace member's removal is (server/workspaces.ts
 * removeMember): one that only reached memory would come back at the next
 * restart. The database refusing it changes nothing and the caller hears so.
 * Adds and renames are written through once the operation commits.
 */

export interface FolderRecord {
  id: string
  workspaceId: string
  parentId: string | null
  name: string
  /** meaningful on a top-level folder; a subfolder keeps 'edit' and follows its top folder */
  access: FolderAccess
  createdBy: string
  createdAt: number
  updatedAt: number
}

export interface GroupRecord {
  id: string
  workspaceId: string
  name: string
  createdBy: string
  createdAt: number
  updatedAt: number
}

export interface Grant {
  principalType: PrincipalType
  principalId: string
  role: FolderRole
}

const folderRecords = new Map<string, FolderRecord>()
/** top-level folder id -> `${type}:${id}` -> grant */
const grants = new Map<string, Map<string, Grant>>()
const groupRecords = new Map<string, GroupRecord>()
/** group id -> member user ids */
const groupMembers = new Map<string, Set<string>>()
/** user id -> the groups they are in */
const groupsByUser = new Map<string, Set<string>>()

function swallow(p: Promise<unknown>) {
  p.catch((err) => console.error('[folders] write failed', err))
}

const grantKey = (type: PrincipalType, id: string) => `${type}:${id}`

/* Who hears that access inside a workspace changed (server/index.ts): its open
   rooms get each connection's new role, and its members' dashboards refetch. */
let accessListener: (workspaceId: string) => void = () => {}

export function onAccessChanged(listener: (workspaceId: string) => void) {
  accessListener = listener
}

/** Tell the rooms and dashboards of a workspace, once the change commits. */
export function accessChanged(workspaceId: string) {
  afterCommit(() => accessListener(workspaceId), `folders-access:${workspaceId}`)
}

export async function hydrateFolders(): Promise<void> {
  const [folderRows, grantRows, groupRows, memberRows] = await Promise.all([
    db.select().from(t.folders),
    db.select().from(t.folderGrants),
    db.select().from(t.userGroups),
    db.select().from(t.userGroupMembers),
  ])
  folderRecords.clear()
  grants.clear()
  groupRecords.clear()
  groupMembers.clear()
  groupsByUser.clear()
  for (const r of folderRows) {
    folderRecords.set(r.id, {
      id: r.id,
      workspaceId: r.workspaceId,
      parentId: r.parentId,
      name: r.name,
      access: isFolderAccess(r.access) ? r.access : 'edit',
      createdBy: r.createdBy,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    })
  }
  for (const r of grantRows) {
    if (!folderRecords.has(r.folderId) || !isPrincipalType(r.principalType) || !isFolderRole(r.role)) continue
    grantsOf(r.folderId).set(grantKey(r.principalType, r.principalId), {
      principalType: r.principalType,
      principalId: r.principalId,
      role: r.role,
    })
  }
  for (const r of groupRows) groupRecords.set(r.id, { ...r })
  for (const r of memberRows) if (groupRecords.has(r.groupId)) indexMember(r.groupId, r.userId)
}

function grantsOf(folderId: string): Map<string, Grant> {
  let map = grants.get(folderId)
  if (!map) grants.set(folderId, (map = new Map()))
  return map
}

function indexMember(groupId: string, userId: string) {
  let members = groupMembers.get(groupId)
  if (!members) groupMembers.set(groupId, (members = new Set()))
  members.add(userId)
  let groups = groupsByUser.get(userId)
  if (!groups) groupsByUser.set(userId, (groups = new Set()))
  groups.add(groupId)
}

function unindexMember(groupId: string, userId: string) {
  groupMembers.get(groupId)?.delete(userId)
  groupsByUser.get(userId)?.delete(groupId)
}

/* ---- reads ---- */

export function getFolder(id: string | undefined): FolderRecord | undefined {
  return id ? folderRecords.get(id) : undefined
}

/** The top-level folder a folder sits under (itself when it is one). Undefined
 *  for a folder that is gone or a chain that does not end, so access fails closed. */
export function rootFolder(id: string): FolderRecord | undefined {
  let folder = folderRecords.get(id)
  for (let depth = 0; folder && depth < MAX_FOLDER_DEPTH; depth++) {
    if (!folder.parentId) return folder
    folder = folderRecords.get(folder.parentId)
  }
  return undefined
}

/** How many levels down a folder is: 1 for a top-level folder. */
export function depthOf(id: string): number {
  let depth = 0
  for (let folder = folderRecords.get(id); folder && depth <= MAX_FOLDER_DEPTH; depth++)
    folder = folder.parentId ? folderRecords.get(folder.parentId) : undefined
  return depth
}

export function foldersIn(workspaceId: string): FolderRecord[] {
  return [...folderRecords.values()]
    .filter((f) => f.workspaceId === workspaceId)
    .sort((a, b) => a.name.localeCompare(b.name) || a.createdAt - b.createdAt)
}

export function hasSubfolders(id: string): boolean {
  for (const f of folderRecords.values()) if (f.parentId === id) return true
  return false
}

/** The grants of a top-level folder. */
export function grantsOn(folderId: string): Grant[] {
  return [...(grants.get(folderId)?.values() ?? [])]
}

/** The most a folder's grants give this person: their own grant and their groups'. */
export function grantedRole(folderId: string, userId: string): FolderRole | null {
  const map = grants.get(folderId)
  if (!map) return null
  let best: FolderRole | null = map.get(grantKey('user', userId))?.role ?? null
  for (const groupId of groupsByUser.get(userId) ?? [])
    best = higherFolderRole(best, map.get(grantKey('group', groupId))?.role ?? null)
  return best
}

export function getGroup(id: string | undefined): GroupRecord | undefined {
  return id ? groupRecords.get(id) : undefined
}

export function groupsIn(workspaceId: string): GroupRecord[] {
  return [...groupRecords.values()]
    .filter((g) => g.workspaceId === workspaceId)
    .sort((a, b) => a.name.localeCompare(b.name) || a.createdAt - b.createdAt)
}

export function groupMemberIds(groupId: string): string[] {
  return [...(groupMembers.get(groupId) ?? [])]
}

/* ---- folder writes ---- */

export function createFolder(workspaceId: string, name: string, parentId: string | null, by: string): FolderRecord {
  const now = Date.now()
  const folder: FolderRecord = {
    id: nanoid(10),
    workspaceId,
    parentId,
    name,
    access: 'edit',
    createdBy: by,
    createdAt: now,
    updatedAt: now,
  }
  folderRecords.set(folder.id, folder)
  recordUndo(() => {
    if (folderRecords.get(folder.id) === folder) folderRecords.delete(folder.id)
  })
  afterCommit(() => swallow(db.insert(t.folders).values({ ...folder, access: storedAccess(folder.access) })))
  return folder
}

/** null stands for edit, the open default */
function storedAccess(access: FolderAccess): string | null {
  return access === 'edit' ? null : access
}

export function renameFolder(folder: FolderRecord, name: string) {
  const before = { name: folder.name, updatedAt: folder.updatedAt }
  folder.name = name
  folder.updatedAt = Date.now()
  recordUndo(() => Object.assign(folder, before))
  const updatedAt = folder.updatedAt
  afterCommit(() => swallow(db.update(t.folders).set({ name, updatedAt }).where(eq(t.folders.id, folder.id))))
}

/** Saved before it answers: see the header. */
export async function setFolderAccess(folder: FolderRecord, access: FolderAccess): Promise<void> {
  const updatedAt = Date.now()
  await db
    .update(t.folders)
    .set({ access: storedAccess(access), updatedAt })
    .where(eq(t.folders.id, folder.id))
  folder.access = access
  folder.updatedAt = updatedAt
  accessChanged(folder.workspaceId)
}

/** Remove an empty folder (the caller checks it holds no canvases or subfolders)
 *  with its grants. */
export function deleteFolder(folder: FolderRecord) {
  const kept = grants.get(folder.id)
  folderRecords.delete(folder.id)
  grants.delete(folder.id)
  recordUndo(() => {
    folderRecords.set(folder.id, folder)
    if (kept) grants.set(folder.id, kept)
  })
  afterCommit(() =>
    swallow(
      db.transaction(async (tx) => {
        await tx.delete(t.folderGrants).where(eq(t.folderGrants.folderId, folder.id))
        await tx.delete(t.folders).where(eq(t.folders.id, folder.id))
      }),
    ),
  )
  accessChanged(folder.workspaceId)
}

/** Share a top-level folder with a person or group at `role`, or (null) stop.
 *  Saved before it answers, since a change of role can lower one: see the header. */
export async function setGrant(
  folder: FolderRecord,
  principal: Omit<Grant, 'role'>,
  role: FolderRole | null,
  by: string,
): Promise<void> {
  await (role
    ? db
        .insert(t.folderGrants)
        .values({ folderId: folder.id, ...principal, role, addedBy: by, addedAt: Date.now() })
        .onConflictDoUpdate({
          target: [t.folderGrants.folderId, t.folderGrants.principalType, t.folderGrants.principalId],
          set: { role },
        })
    : db
        .delete(t.folderGrants)
        .where(
          and(
            eq(t.folderGrants.folderId, folder.id),
            eq(t.folderGrants.principalType, principal.principalType),
            eq(t.folderGrants.principalId, principal.principalId),
          ),
        ))
  const key = grantKey(principal.principalType, principal.principalId)
  if (role) grantsOf(folder.id).set(key, { ...principal, role })
  else grants.get(folder.id)?.delete(key)
  accessChanged(folder.workspaceId)
}

/* ---- group writes ---- */

export function createGroup(workspaceId: string, name: string, by: string): GroupRecord {
  const now = Date.now()
  const group: GroupRecord = { id: nanoid(10), workspaceId, name, createdBy: by, createdAt: now, updatedAt: now }
  groupRecords.set(group.id, group)
  recordUndo(() => {
    if (groupRecords.get(group.id) === group) groupRecords.delete(group.id)
  })
  afterCommit(() => swallow(db.insert(t.userGroups).values(group)))
  return group
}

export function renameGroup(group: GroupRecord, name: string) {
  const before = { name: group.name, updatedAt: group.updatedAt }
  group.name = name
  group.updatedAt = Date.now()
  recordUndo(() => Object.assign(group, before))
  const updatedAt = group.updatedAt
  afterCommit(() => swallow(db.update(t.userGroups).set({ name, updatedAt }).where(eq(t.userGroups.id, group.id))))
}

/** A group goes, and with it every folder grant that named it. Saved before it
 *  answers: see the header. */
export async function deleteGroup(group: GroupRecord): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .delete(t.folderGrants)
      .where(and(eq(t.folderGrants.principalType, 'group'), eq(t.folderGrants.principalId, group.id)))
    await tx.delete(t.userGroupMembers).where(eq(t.userGroupMembers.groupId, group.id))
    await tx.delete(t.userGroups).where(eq(t.userGroups.id, group.id))
  })
  for (const userId of groupMemberIds(group.id)) unindexMember(group.id, userId)
  for (const map of grants.values()) map.delete(grantKey('group', group.id))
  groupMembers.delete(group.id)
  groupRecords.delete(group.id)
  accessChanged(group.workspaceId)
}

/** Add a workspace member to a group; false when they are in it already. */
export function addGroupMember(group: GroupRecord, userId: string, by: string): boolean {
  if (groupMembers.get(group.id)?.has(userId)) return false
  indexMember(group.id, userId)
  recordUndo(() => unindexMember(group.id, userId))
  const addedAt = Date.now()
  afterCommit(() =>
    swallow(
      db.insert(t.userGroupMembers).values({ groupId: group.id, userId, addedBy: by, addedAt }).onConflictDoNothing(),
    ),
  )
  accessChanged(group.workspaceId)
  return true
}

/** Take someone out of a group; false when they were not in it. Saved before it
 *  answers: see the header. */
export async function removeGroupMember(group: GroupRecord, userId: string): Promise<boolean> {
  if (!groupMembers.get(group.id)?.has(userId)) return false
  await db
    .delete(t.userGroupMembers)
    .where(and(eq(t.userGroupMembers.groupId, group.id), eq(t.userGroupMembers.userId, userId)))
  unindexMember(group.id, userId)
  accessChanged(group.workspaceId)
  return true
}

/* ---- a member leaves, a workspace goes ---- */

/** Someone left the workspace: they leave its groups and lose their folder
 *  grants, so joining again later starts from nothing. Durable before it answers,
 *  like the membership row it follows (server/workspaces.ts removeMember). */
export async function dropMember(workspaceId: string, userId: string): Promise<void> {
  const groupIds = groupsIn(workspaceId)
    .map((g) => g.id)
    .filter((id) => groupMembers.get(id)?.has(userId))
  const folderIds = foldersIn(workspaceId).map((f) => f.id)
  /* the rows first: if they cannot be deleted memory still has them, and the removal can be tried again */
  await db.transaction(async (tx) => {
    if (groupIds.length)
      await tx
        .delete(t.userGroupMembers)
        .where(and(inArray(t.userGroupMembers.groupId, groupIds), eq(t.userGroupMembers.userId, userId)))
    if (folderIds.length)
      await tx
        .delete(t.folderGrants)
        .where(
          and(
            inArray(t.folderGrants.folderId, folderIds),
            eq(t.folderGrants.principalType, 'user'),
            eq(t.folderGrants.principalId, userId),
          ),
        )
  })
  for (const id of groupIds) unindexMember(id, userId)
  for (const id of folderIds) grants.get(id)?.delete(grantKey('user', userId))
}

/** A workspace was deleted: its folders, grants and groups go with it. */
export async function dropWorkspace(workspaceId: string): Promise<void> {
  const folderIds = foldersIn(workspaceId).map((f) => f.id)
  const groupIds = groupsIn(workspaceId).map((g) => g.id)
  for (const id of folderIds) {
    folderRecords.delete(id)
    grants.delete(id)
  }
  for (const id of groupIds) {
    for (const userId of groupMemberIds(id)) unindexMember(id, userId)
    groupMembers.delete(id)
    groupRecords.delete(id)
  }
  await db.transaction(async (tx) => {
    if (folderIds.length) await tx.delete(t.folderGrants).where(inArray(t.folderGrants.folderId, folderIds))
    await tx.delete(t.folders).where(eq(t.folders.workspaceId, workspaceId))
    if (groupIds.length) await tx.delete(t.userGroupMembers).where(inArray(t.userGroupMembers.groupId, groupIds))
    await tx.delete(t.userGroups).where(eq(t.userGroups.workspaceId, workspaceId))
  })
}
