/**
 * Raw-mode stdin decoder. `readline.emitKeypressEvents` cannot decode SGR mouse
 * reports (it would surface them as garbage keypresses), so keys and mouse are
 * parsed here together.
 */

export type KeyName =
  | 'up' | 'down' | 'left' | 'right'
  | 'home' | 'end' | 'pageup' | 'pagedown'
  | 'enter' | 'escape' | 'tab' | 'backspace' | 'delete' | 'space'
  | 'char'

export interface KeyEvent {
  type: 'key'
  name: KeyName
  /** The printable character, for `name === 'char'` (and `space`). */
  char?: string
  ctrl: boolean
  shift: boolean
}

export interface MouseEvent {
  type: 'mouse'
  action: 'press' | 'release' | 'move' | 'wheelup' | 'wheeldown'
  /** 0-based column and row. */
  x: number
  y: number
}

export interface PasteEvent {
  type: 'paste'
  text: string
}

export type InputEvent = KeyEvent | MouseEvent | PasteEvent

const key = (name: KeyName, extra: Partial<KeyEvent> = {}): KeyEvent => ({
  type: 'key', name, ctrl: false, shift: false, ...extra,
})

const CSI_KEYS: Record<string, KeyName> = {
  A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end',
}

const TILDE_KEYS: Record<string, KeyName> = {
  '1': 'home', '7': 'home', '4': 'end', '8': 'end', '3': 'delete', '5': 'pageup', '6': 'pagedown',
}

const PASTE_START = '\x1b[200~'
const PASTE_END = '\x1b[201~'

export function parseInput(data: string): InputEvent[] {
  const events: InputEvent[] = []
  let i = 0

  while (i < data.length) {
    const rest = data.slice(i)

    if (rest.startsWith(PASTE_START)) {
      const end = rest.indexOf(PASTE_END)
      const text = end === -1 ? rest.slice(PASTE_START.length) : rest.slice(PASTE_START.length, end)
      events.push({ type: 'paste', text })
      i += end === -1 ? rest.length : end + PASTE_END.length
      continue
    }

    // SGR mouse: ESC [ < button ; x ; y (M|m)
    // eslint-disable-next-line no-control-regex
    const mouse = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(rest)
    if (mouse) {
      const button = Number(mouse[1])
      const x = Number(mouse[2]) - 1
      const y = Number(mouse[3]) - 1
      let action: MouseEvent['action']
      if (button & 64) action = (button & 1) ? 'wheeldown' : 'wheelup'
      else if (button & 32) action = 'move'
      else action = mouse[4] === 'M' ? 'press' : 'release'
      // Only the primary button presses; right/middle clicks are ignored.
      if (action !== 'press' || (button & 3) === 0) events.push({ type: 'mouse', action, x, y })
      i += mouse[0].length
      continue
    }

    // CSI sequences, with optional modifier parameter (e.g. ESC [1;2A = shift+up)
    // eslint-disable-next-line no-control-regex
    const csi = /^\x1b\[(\d*)(?:;(\d+))?([A-Za-z~])/.exec(rest)
    if (csi) {
      const [, param, mod, final] = csi
      const modifier = mod ? Number(mod) - 1 : 0
      const flags = { shift: (modifier & 1) !== 0, ctrl: (modifier & 4) !== 0 }
      if (final === '~' && TILDE_KEYS[param]) events.push(key(TILDE_KEYS[param], flags))
      else if (final === 'Z') events.push(key('tab', { shift: true }))
      else if (CSI_KEYS[final]) events.push(key(CSI_KEYS[final], flags))
      i += csi[0].length
      continue
    }

    // SS3 sequences (application cursor mode): ESC O A
    // eslint-disable-next-line no-control-regex
    const ss3 = /^\x1bO([A-DHF])/.exec(rest)
    if (ss3) {
      events.push(key(CSI_KEYS[ss3[1]]))
      i += 3
      continue
    }

    const ch = String.fromCodePoint(rest.codePointAt(0) ?? 0)
    i += ch.length

    switch (ch) {
      case '\x1b':
        events.push(key('escape'))
        break
      case '\r':
      case '\n':
        events.push(key('enter'))
        break
      case '\t':
        events.push(key('tab'))
        break
      case '\x7f':
      case '\b':
        events.push(key('backspace'))
        break
      case ' ':
        events.push(key('space', { char: ' ' }))
        break
      default: {
        const code = ch.codePointAt(0) ?? 0
        if (code < 0x20) {
          // Ctrl+letter arrives as 0x01–0x1a.
          events.push(key('char', { ctrl: true, char: String.fromCharCode(code + 96) }))
        } else {
          events.push(key('char', { char: ch }))
        }
      }
    }
  }

  return events
}
