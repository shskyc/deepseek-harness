import cfg from './tsdown.config.ts'
const arr = typeof cfg === 'function' ? cfg({ env: { DSH_BUILD_FACE: 'client' } }) : cfg
for (const c of arr) {
  if (!c.name.endsWith('/client')) continue
  for (const s of ['@deepseek-ai/dsh-brand','@deepseek-ai/dsh-util-crypto','@deepseek-ai/dsh-util-values','react','@deepseek-ai/dsh-client-ui-conversation']) {
    let n, a
    try { n = c.deps.neverBundle(s) } catch (e) { n = 'ERR ' + e }
    try { a = c.deps.alwaysBundle(s) } catch (e) { a = 'ERR ' + e }
    console.log(s, 'never=', n, 'always=', a)
  }
}
