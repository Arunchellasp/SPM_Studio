/**
 * Step 44 · N10: the files behind shared/auth.ts in main — users.json (argon2id hashes) and the studio's audit.log,
 * both in the studio's data folder (userData; SPM_STUDIO_DATA for tests), not in a project: the users are the PC's.
 * spm_rt keeps its own audit.log in the project (force, simulate, teach, recipe_load); the N10 view shows both.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { hash, verify } from '@node-rs/argon2'
import { USERS_SCHEMA, parseLines, type Hasher, type StudioAuditLine, type UserStore, type UsersFile } from '@shared/auth'
import { isRole } from '@shared/roles'

/** argon2id with the library's defaults: m = 19 MiB, t = 2, p = 1 (OWASP's first choice) */
export const argon2Hasher: Hasher = {
  hash: (pw) => hash(pw),
  verify: async (h, pw) => {
    try {
      return await verify(h, pw)
    } catch {
      return false // a broken hash never lets anyone in
    }
  }
}

/** users.json: refused when it is not ours (the studio then starts without users — and says so) */
export function readUsers(text: string, file: string): UsersFile {
  const o = JSON.parse(text) as Partial<UsersFile>
  if (o.schema !== USERS_SCHEMA) throw new Error(`${file} is ${String(o.schema)} (this studio reads ${USERS_SCHEMA})`)
  if (!Array.isArray(o.users)) throw new Error(`${file}: "users" must be a list`)
  for (const u of o.users)
    if (typeof u?.name !== 'string' || !isRole(u.role) || typeof u.hash !== 'string' || !u.hash.startsWith('$argon2'))
      throw new Error(`${file}: every user has a name, a role and an argon2 hash`)
  return o as UsersFile
}

export class UsersFileStore implements UserStore {
  constructor(readonly file: string) {}
  async load(): Promise<UsersFile | null> {
    let text: string
    try {
      text = await readFile(this.file, 'utf8')
    } catch {
      return null // no file yet: the first start
    }
    return readUsers(text, this.file)
  }
  /** written to a temp file, then renamed: a crash never leaves half a users file */
  async save(f: UsersFile): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true })
    const tmp = this.file + '.tmp'
    await writeFile(tmp, JSON.stringify(f, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, this.file)
  }
}

/** the studio's audit.log: one JSON object per line, appended — never rewritten */
export class StudioAuditFile {
  constructor(readonly file: string) {
    mkdirSync(dirname(file), { recursive: true })
  }
  add(l: StudioAuditLine): void {
    try {
      appendFileSync(this.file, JSON.stringify(l) + '\n', 'utf8') // synchronous: the line is on disk before the answer
    } catch (err) {
      console.error('audit.log:', (err as Error).message)
    }
  }
  async lines(): Promise<StudioAuditLine[]> {
    try {
      return parseLines(await readFile(this.file, 'utf8')) as unknown as StudioAuditLine[]
    } catch {
      return []
    }
  }
}

/** spm_rt's audit.log of a project (logs/audit.log) */
export async function runtimeAudit(projectDir: string | null): Promise<Record<string, unknown>[]> {
  if (!projectDir) return []
  try {
    return parseLines(await readFile(join(projectDir, 'logs', 'audit.log'), 'utf8'))
  } catch {
    return []
  }
}
