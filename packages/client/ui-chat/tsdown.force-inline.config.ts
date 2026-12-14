import base from './tsdown.config.ts'

const FORCE = /^@deepseek-ai\/dsh-(brand|util-crypto|util-values)(?:\/|$)/
const call = (rule, specifier) => {
  if (typeof rule === 'function') return rule(specifier)
  if (Array.isArray(rule)) return rule.some((entry) => typeof entry === 'string' ? specifier === entry || specifier.startsWith(entry + '/') : entry instanceof RegExp ? entry.test(specifier) : false)
  if (rule instanceof RegExp) return rule.test(specifier)
  if (typeof rule === 'string') return specifier === rule || specifier.startsWith(rule + '/')
  return false
}

export default (inlineConfig) => {
  const configs = typeof base === 'function' ? base(inlineConfig) : base
  return configs.map((config) => {
    const deps = config.deps ?? {}
    const never = deps.neverBundle
    const always = deps.alwaysBundle
    return {
      ...config,
      deps: {
        ...deps,
        onlyBundle: false,
        neverBundle: (specifier) => FORCE.test(specifier) ? false : call(never, specifier),
        alwaysBundle: (specifier) => FORCE.test(specifier) ? true : call(always, specifier),
      },
    }
  })
}
