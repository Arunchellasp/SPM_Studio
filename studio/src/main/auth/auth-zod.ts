/** step 44: the shapes main accepts for roles and actions (from the one table in shared/roles.ts) */
import { z } from 'zod'
import { ROLES, type Action } from '@shared/roles'
import { VERB } from '@shared/auth'

export const ROLE_Z = z.enum(ROLES)
const ACTIONS = Object.keys(VERB) as [Action, ...Action[]]
export const ACTIONS_Z = z.enum(ACTIONS)
