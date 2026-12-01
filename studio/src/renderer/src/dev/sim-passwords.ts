/**
 * Step 44: the passwords of the browser simulator's demo users (test values: the web preview and Playwright only —
 * main has no built-in users). No imports, so the UI tests read the same file.
 */
export const SIM_PASSWORDS: Record<string, string> = {
  'A. Engineer': 'engineer-demo',
  'B. Lead': 'lead-demo-1',
  'O. Operator': 'operator-demo',
  'T. Tech': 'tech-demo-1'
}
