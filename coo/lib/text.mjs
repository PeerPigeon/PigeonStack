/** What people type and what is shown of it: nothing in a message or a name may drive the reader's terminal. */
export const MAX_TEXT = 4000;
export const MAX_NAME = 40;

// Escape sequences' first characters, every other control character, and the marks that reorder text.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

export const cleanText = (text) => String(text ?? '').replace(/\r\n?/g, '\n').replace(CONTROL, '').slice(0, MAX_TEXT);
export const cleanName = (name) => String(name ?? '').replace(CONTROL, '').replace(/[\s:<>()]+/g, ' ').trim().slice(0, MAX_NAME);

/** `> name: text` for what went out from this device, `< name: text` for what came in. More lines are set in under the first. */
export function line({ mine, name, text }) {
  const head = `${mine ? '>' : '<'} ${name}: `;
  return head + cleanText(text).split('\n').join(`\n${' '.repeat(head.length)}`);
}

/** A room's or network's name: what can be typed without quotes. */
export const validLabel = (s) => /^[a-z0-9][a-z0-9._-]{0,62}$/.test(s);
