/**
 * R82 (like-vincent #87): prompts Claude Code and other apps send on their own (background-task notices, system reminders,
 * side-session events), a real prompt wrapped in such markup, and prompts full of ids. Shared by nudge_test.ts and
 * hook_script_test.ts, so the server's classifier and the client hook are held to the same inputs.
 */
export const AUTOMATED_PROMPTS = [
  '<task-notification>\n<task-id>a908f3b7c1</task-id>\n<tool-use-id>toolu_01abc</tool-use-id>\n<status>completed</status>\n<summary>Background command "npm test" completed</summary>\n</task-notification>',
  '<system-reminder>\nThe session "review" you started (local_3f1c9a2b-3253-42fe-959e-0a1b2c3d4e5f) finished a turn.\n</system-reminder>',
  '<side-sessions-event>None of the sessions you started is working now; their notes are above.</side-sessions-event>',
  '[SYSTEM NOTIFICATION - NOT USER INPUT] Background task b7c1a908f3 finished with exit code 0.',
]
export const WRAPPED_PROMPT = '<system-reminder>ctx</system-reminder>\nRefactor the billing guard so owners see overage'
const WORDS = ['billing', 'webhook', 'invoice', 'migration', 'onboarding', 'dashboard', 'pipeline', 'scheduler', 'renderer', 'checkout']
/** 20 prompts, each with at least 2 ids (hex runs of 8+, toolu_ ids or uuids) and at least 2 ordinary words. */
export const ID_PROMPTS = Array.from({ length: 20 }, (_, i) => {
  const hex = (n: number) => Array.from({ length: n }, (_, k) => '0123456789abcdef'[(i * 7 + k * 3) % 16]).join('')
  const ids = [hex(8 + (i % 9)), `toolu_01${hex(20)}`, `${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${hex(12)}`]
  return `Check task ${ids[i % 3]} and ${ids[(i + 1) % 3]} for the ${WORDS[i % 10]} ${WORDS[(i + 3) % 10]} failure`
})
export const ID_TOKEN = /^[0-9a-f]{8,}$|^toolu_|^[0-9a-f-]{36}$/
