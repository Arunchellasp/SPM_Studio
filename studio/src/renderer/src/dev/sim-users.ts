/**
 * Step 44: the browser simulator's users (web preview, Playwright). Not argon2 — a browser stand-in that only
 * this simulator reads; main keeps argon2id hashes in users.json and has no users until the first Admin is made.
 * The simulator starts logged in as A. Engineer, so every screen works as before the login existed.
 */
import { USERS_SCHEMA, type Hasher, type UsersFile } from '@shared/auth'
import { SIM_PASSWORDS } from './sim-passwords'

export const simHasher: Hasher = {
  hash: async (pw) => 'sim$' + pw,
  verify: async (h, pw) => h === 'sim$' + pw
}

export function simUsers(): UsersFile {
  const at = '2026-12-01 06:00:00.000'
  const u = (name: string, role: UsersFile['users'][number]['role']): UsersFile['users'][number] => ({
    name,
    role,
    hash: 'sim$' + SIM_PASSWORDS[name],
    created: at,
    by: 'B. Lead'
  })
  return {
    schema: USERS_SCHEMA,
    users: [u('B. Lead', 'Admin'), u('A. Engineer', 'Engineer'), u('T. Tech', 'Technician'), u('O. Operator', 'Operator')]
  }
}
