import { useState } from 'react'
import { Button } from '../components/button.view'
import { Field } from '../components/field.view'
import { Modal } from '../components/modal.view'
import { toast } from '../stores/feedback.store'
import { useUi } from '../stores/ui.store'

/**
 * Step 44 · N10: the login (header › Log in), and on the very first start the first Admin — there are no default
 * passwords. The password field never shows what is typed; main checks it (argon2id) and holds the session.
 */
export function LoginDialog(): React.JSX.Element | null {
  const auth = useUi((s) => s.auth)
  const open = useUi((s) => s.loginOpen)
  const show = useUi((s) => s.showLogin)
  const login = useUi((s) => s.login)
  const setup = useUi((s) => s.setup)
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [again, setAgain] = useState('')
  const [why, setWhy] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const first = !!auth?.setup
  if (!open || !auth) return null
  const close = (): void => {
    setPassword('')
    setAgain('')
    setWhy(undefined)
    show(false)
  }
  const go = async (): Promise<void> => {
    if (first && password !== again) return setWhy('The two passwords differ')
    setBusy(true)
    setWhy(undefined) // the last answer goes: the next one is this try's
    const r = first ? await setup(name, password) : await login(name, password)
    setBusy(false)
    setPassword('')
    setAgain('')
    if (!r.ok) return setWhy(r.why)
    setWhy(undefined)
    toast(first ? `${name.trim()} is the first Admin — logged in` : `Logged in: ${r.state.user?.name} (${r.state.user?.role})`, 'done')
  }
  return (
    <Modal
      title={first ? 'Create the first Admin' : 'Log in'}
      onClose={close}
      actions={
        <>
          <Button size="xl" onClick={close}>
            Cancel
          </Button>
          <Button size="xl" variant="primary" disabled={busy || !name.trim() || !password} onClick={() => void go()}>
            {first ? 'Create and log in' : 'Log in'}
          </Button>
        </>
      }
    >
      <form
        className="login-form"
        onSubmit={(e) => {
          e.preventDefault()
          if (!busy && name.trim() && password) void go()
        }}
      >
        {first && (
          <p className="login-note">
            No users yet on this PC. The first user is an Admin: they add the others in N10 Admin and give each a role. There is no default
            password.
          </p>
        )}
        {auth.problem && <p className="login-note login-problem">{auth.problem}</p>}
        <Field label="Name" value={name} autoComplete="username" onChange={(e) => setName(e.target.value)} block />
        <Field
          label="Password"
          type="password"
          value={password}
          autoComplete={first ? 'new-password' : 'current-password'}
          onChange={(e) => setPassword(e.target.value)}
          error={first ? undefined : why}
          block
        />
        {first && (
          <Field
            label="Password again"
            type="password"
            value={again}
            autoComplete="new-password"
            onChange={(e) => setAgain(e.target.value)}
            error={why}
            hint="At least 8 characters, not the name"
            block
          />
        )}
        <button type="submit" hidden />
      </form>
    </Modal>
  )
}
