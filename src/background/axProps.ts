/**
 * Readers for accessibility-tree properties, shared by the page read
 * (`commands/snapshot.ts`, which prints `[checked]` and `[pressed]`) and
 * check/uncheck (`commands/act.ts`, which acts on the same reading). One
 * implementation, so the marker a read shows and the state the verb judges
 * by cannot drift apart.
 */

export interface AXValue {
  type?: string
  value?: unknown
}

export interface AXProperty {
  name?: string
  value?: AXValue
}

/** One property's raw value, or undefined when the node does not carry it. */
export function propValue(props: AXProperty[] | undefined, name: string): unknown {
  if (!props) return undefined
  for (const p of props) if (p.name === name) return p.value?.value
  return undefined
}

/**
 * A tristate property (`checked`, `pressed`). CDP sends these as the STRINGS
 * "true" / "false" / "mixed", never as booleans, which is why a boolean
 * reader cannot read them: it rendered nothing for exactly the
 * ticked-checkbox case (#617). A boolean is accepted too, so a Chrome that
 * changes its mind does not silently blank the marker again. `undefined`
 * means the node does not carry the property at all, which is a different
 * fact from "false".
 */
export function propTristate(
  props: AXProperty[] | undefined,
  name: string,
): 'true' | 'false' | 'mixed' | undefined {
  const v = propValue(props, name)
  if (v === true || v === 'true') return 'true'
  if (v === false || v === 'false') return 'false'
  if (v === 'mixed') return 'mixed'
  return undefined
}
