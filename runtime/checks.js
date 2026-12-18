/*
 * Factory Skill: station checks.
 *
 * A station can declare `checks: [...]` in its spec. The schema (type, label, unit, min, max, value, scope)
 * describes WHAT is checked and is what a real data adapter would fill in. Everything under `sim` is only a
 * hint for the synthetic generator below. Until an adapter is set (FactorySkill.checks.adapter) every value
 * here is simulated.
 *
 * The generator is a pure function of (plan.seed, unit id, station id, check id): it has its own hash seeded
 * random stream and never touches the simulation's, so throughput, forecasts and determinism are unchanged.
 * The verdict is NOT decided here: the simulation's scrap decision is passed in as rec.pass and the readings
 * are drawn to agree with it (a scrapped unit gets at least one reading outside its limits).
 */
;(function (root) {
  'use strict'
  const FS = (root.FactorySkill = root.FactorySkill || {})
  const TYPES = ['result', 'reading', 'scan', 'note']
  const SCOPES = ['unit', 'machine']

  function hash(s) {
    let h = 1779033703 ^ s.length
    for (let i = 0; i < s.length; i++) { h = Math.imul(h ^ s.charCodeAt(i), 3432918353); h = (h << 13) | (h >>> 19) }
    h = Math.imul(h ^ (h >>> 16), 2246822507)
    h = Math.imul(h ^ (h >>> 13), 3266489909)
    return (h ^ (h >>> 16)) >>> 0
  }
  function rng(a) {
    return function () {
      a |= 0; a = (a + 0x6d2b79f5) | 0
      let t = Math.imul(a ^ (a >>> 15), 1 | a)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }
  const normal = (g) => Math.sqrt(-2 * Math.log(1 - g())) * Math.cos(2 * Math.PI * g())
  const hasLimits = (c) => typeof c.min === 'number' && typeof c.max === 'number'
  const scopeOf = (c) => c.scope || 'unit'

  /** throws a readable error for a malformed checks list (called by the build scripts and at page boot) */
  function validate(plan) {
    for (const d of plan.stations) {
      if (d.checks == null) continue
      const where = `station ${d.id}`
      if (!Array.isArray(d.checks)) throw new Error(`${where}: checks must be an array`)
      const seen = new Set()
      for (const c of d.checks) {
        const w = `${where}, check "${c && c.id}"`
        if (!c || typeof c !== 'object') throw new Error(`${where}: every check must be an object`)
        if (typeof c.id !== 'string' || !c.id) throw new Error(`${where}: a check has no id`)
        if (seen.has(c.id)) throw new Error(`${w}: duplicate id`)
        seen.add(c.id)
        if (typeof c.label !== 'string' || !c.label) throw new Error(`${w}: needs a label`)
        if (!TYPES.includes(c.type)) throw new Error(`${w}: unknown type "${c.type}" (use ${TYPES.join(', ')})`)
        if (!SCOPES.includes(scopeOf(c))) throw new Error(`${w}: scope must be unit or machine`)
        if (scopeOf(c) === 'machine' && c.type !== 'note') throw new Error(`${w}: only a note can have scope machine`)
        if (c.type === 'reading') {
          if ((c.min == null) !== (c.max == null)) throw new Error(`${w}: give both min and max, or neither`)
          if (c.min != null && !(typeof c.min === 'number' && typeof c.max === 'number' && c.min <= c.max)) throw new Error(`${w}: min and max must be numbers with min <= max`)
        }
        if (c.type === 'note') {
          const v = c.value
          const ok = typeof v === 'string' || (Array.isArray(v) && v.length && v.every((x) => typeof x === 'string'))
          if (!ok) throw new Error(`${w}: a note needs a value (a string, or an array with one string per machine)`)
        }
      }
    }
  }

  const unitChecks = (d) => (d.checks || []).filter((c) => scopeOf(c) === 'unit')
  const machineChecks = (d) => (d.checks || []).filter((c) => scopeOf(c) === 'machine')
  /** note text for physical machine k (0 based); an array's last entry repeats */
  const machineValue = (c, k) => (Array.isArray(c.value) ? c.value[Math.min(k, c.value.length - 1)] : c.value)

  function reading(c, rec, d, plan, culprit) {
    const sim = c.sim || {}
    const g = rng(hash(`${plan.seed}|${rec.id}|${d.id}|${c.id}`))
    const lim = hasLimits(c)
    const mean = sim.mean != null ? sim.mean : lim ? (c.min + c.max) / 2 : 0
    const sd = sim.sd != null ? sim.sd : lim ? Math.max((c.max - c.min) / 6, 1e-9) : 1
    const dp = sim.dp != null ? sim.dp : 2
    const step = Math.pow(10, -dp)
    const round = (v) => Number(v.toFixed(dp))
    let v = mean + sd * normal(g)
    if (!lim) return round(v)
    if (rec.pass || c.id !== culprit) { // a good unit, or a scrapped unit's other readings: stay inside the limits
      for (let i = 0; i < 8 && (v < c.min || v > c.max); i++) v = mean + sd * normal(g)
      const m = (c.max - c.min) * 0.02
      return round(Math.min(c.max - m, Math.max(c.min + m, v)))
    }
    // the reading that sank this scrapped unit: strictly outside, on a side picked by the stream
    const over = sd * (0.25 + 0.75 * g())
    const out = g() < 0.5 ? c.max + over : c.min - over
    let r = round(out)
    if (r >= c.min && r <= c.max) r = out > c.max ? round(c.max + step) : round(c.min - step)
    return r
  }

  function scan(c, rec, d, plan) {
    const g = rng(hash(`${plan.seed}|${rec.id}|${d.id}|${c.id}`))
    const fmt = (c.sim && c.sim.format) || '{seq:6}'
    return fmt.replace(/\{(seq|rand):(\d+)\}/g, (_, kind, n) => {
      n = Number(n)
      if (kind === 'seq') return String(rec.id).padStart(n, '0')
      let s = ''
      for (let i = 0; i < n; i++) s += Math.floor(g() * 10)
      return s
    })
  }

  /**
   * The unit-scope checks of station d for one finished unit rec = { id, sv, pass, t } (recorded by the
   * simulation). Returns [{ check, value, status }]; status is 'pass', 'fail' or '' (no judgement).
   */
  function evaluate(plan, d, rec) {
    const list = unitChecks(d)
    const lim = list.filter((c) => c.type === 'reading' && hasLimits(c))
    const culprit = !rec.pass && lim.length ? lim[hash(`${plan.seed}|${rec.id}|${d.id}|culprit`) % lim.length].id : null
    return list.map((c) => {
      const raw = FS.checks.adapter ? FS.checks.adapter(c, rec, d) : undefined // a real feed may supply any value
      let value, status = ''
      if (c.type === 'result') { value = raw !== undefined ? raw : rec.pass ? 'pass' : 'fail'; status = value === 'pass' ? 'pass' : 'fail' }
      else if (c.type === 'reading') {
        value = raw !== undefined ? raw : reading(c, rec, d, plan, culprit)
        if (hasLimits(c)) status = value >= c.min && value <= c.max ? 'pass' : 'fail'
      } else if (c.type === 'scan') { value = raw !== undefined ? raw : scan(c, rec, d, plan); status = 'pass' }
      else value = raw !== undefined ? raw : machineValue(c, 0)
      return { check: c, value, status }
    })
  }

  FS.checks = { validate, evaluate, unitChecks, machineChecks, machineValue, adapter: null }
})(typeof globalThis !== 'undefined' ? globalThis : window)
