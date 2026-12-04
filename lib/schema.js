/**
 * Minimal Standard Schema for the plugin's Config.
 *
 * ## Why not schemastery
 *
 * `@deepseek-ai/schemastery` is what harness packages use, but a plugin
 * installed from a workspace directory resolves its imports from *its own*
 * location, not from the profile. Node walks up from the plugin's realpath,
 * finds no `node_modules`, and the import fails. It happens to work inside
 * DSH because the loader resolves the entry from the profile scope, but that
 * is a property of how the row was loaded, not something this package can
 * rely on — and it makes the plugin untestable outside the harness.
 *
 * So this file implements the only interface cordis actually calls:
 *
 *     Config['~standard'].validate(config) -> { value } | { issues }
 *
 * The Cordis loader (`resolveConfig`) does exactly that one call and rejects
 * an async result. Nothing else is required for a row's `config` to work.
 *
 * ## What this trades away
 *
 * A real schema library can also *describe* itself, which lets a settings UI
 * render a form. This one cannot: it validates and fills defaults, nothing
 * more. Configuration is edited in `cordis.patch.yml` here, so that is an
 * acceptable trade for zero dependencies and a plugin that can be tested
 * without the harness running.
 *
 * @module dsh-pseudo-context/lib/schema
 */

/** Coerce and validate one field against its declared type. */
function coerce(name, spec, raw) {
  if (raw === undefined) return { value: spec.default }
  switch (spec.type) {
    case 'boolean':
      if (typeof raw !== 'boolean') {
        return { issue: { message: `${name} must be a boolean`, path: [name] } }
      }
      return { value: raw }
    case 'number':
      if (typeof raw !== 'number' || !Number.isFinite(raw)) {
        return { issue: { message: `${name} must be a finite number`, path: [name] } }
      }
      if (spec.min !== undefined && raw < spec.min) {
        return { issue: { message: `${name} must be >= ${spec.min}`, path: [name] } }
      }
      if (spec.max !== undefined && raw > spec.max) {
        return { issue: { message: `${name} must be <= ${spec.max}`, path: [name] } }
      }
      return { value: raw }
    case 'string':
      if (typeof raw !== 'string') {
        return { issue: { message: `${name} must be a string`, path: [name] } }
      }
      return { value: raw }
    case 'object':
      // Pass-through bag for third-party config (the compaction backend's own
      // policy fields). Validated by that backend, not by this schema, so the
      // only check here is the shape a spread can consume.
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        return { issue: { message: `${name} must be an object`, path: [name] } }
      }
      return { value: raw }
    default:
      return { issue: { message: `${name} has an unknown type`, path: [name] } }
  }
}

/**
 * Build a Standard Schema from a field table.
 *
 * @param {Record<string, {type: string, default: unknown, min?: number, max?: number}>} fields
 */
export function object(fields) {
  const validate = (input) => {
    const src = (input && typeof input === 'object') ? input : {}
    const value = {}
    const issues = []
    for (const [name, spec] of Object.entries(fields)) {
      const got = coerce(name, spec, src[name])
      if (got.issue) issues.push(got.issue)
      else value[name] = got.value
    }
    // Unknown keys are reported rather than ignored: a typo in a patch row
    // should surface as a diagnostic, not silently do nothing.
    for (const key of Object.keys(src)) {
      if (!(key in fields)) {
        issues.push({ message: `unknown config key "${key}"`, path: [key] })
      }
    }
    return issues.length > 0 ? { issues } : { value }
  }

  return {
    '~standard': {
      version: 1,
      vendor: 'dsh-pseudo-context',
      validate,
    },
    /** Convenience for callers that want the validated value or a throw. */
    parse(input) {
      const result = validate(input)
      if (result.issues) {
        throw new TypeError(`invalid config: ${result.issues.map(i => i.message).join('; ')}`)
      }
      return result.value
    },
    fields,
  }
}
