import {expect, test} from 'bun:test'
import {bool, divBy, fn, forall, machineAssumptions, min, nat, recur, rule, ruleOutAssumptions, when} from './dsl.ts'
import {leanProject, toLean} from '../lean-kernel/emit.ts'

test('machineAssumptions flags unproved fn facts and treats built-in recur / divBy as discharged', () => {
  const delay = recur('delay', {zero: 1, next: (_, d) => min(d.times(2), 64)}, {
    'at least 1': (_, d) => d.atLeast(1),
    'at most 64': (_, d) => d.atMost(64),
  })
  const half = divBy(2)
  const opaque = fn(1, (x: number) => x * x, {
    facts: f => ({'sq(x) >= x': forall(x => f(x).atLeast(x))}),
  })
  const r = rule('mixed')
    .inputs({failed: bool, x: nat})
    .state({s: 0})
    .fns({delay, half, opaque})
    .step(({failed, x, s, delay, half, opaque}) => ({
      s: when(failed, delay(s).plus(half(x)), opaque(x)),
    }))

  const ledger = machineAssumptions(r.machine)
  expect(ledger.schema).toBe('gdp-wired/assumptions/v1')
  expect(ledger.reachability).toEqual({mode: 'from-start', inferredAssumes: []})
  expect(ledger.noHiddenHypotheses).toBe(false)
  expect(ledger.lean.dischargedFns).toEqual(['delay', 'half'])
  expect(ledger.unprovedFnFacts).toEqual([{
    fn: 'opaque',
    leanDefined: false,
    dischargedInLean: false,
    facts: ['opaque: sq(x) >= x'],
  }])

  // Once opaque is explicitly discharged in Lean (e.g. via verifyFactProof), no hidden hypotheses remain.
  const discharged = machineAssumptions(r.machine, {
    from: 'any',
    dischargedFns: ['opaque'],
    lean: {mode: 'decide +kernel', leanchecker: true},
  })
  expect(discharged.reachability.mode).toBe('from-any')
  expect(discharged.unprovedFnFacts).toEqual([])
  expect(discharged.lean).toEqual({
    mode: 'decide +kernel',
    standardAxiomsOnly: true,
    leanchecker: true,
    dischargedFns: ['delay', 'half', 'opaque'],
  })
  expect(discharged.noHiddenHypotheses).toBe(true)

  // native_decide relies on compiler axioms, so noHiddenHypotheses is false.
  const native = machineAssumptions(r.machine, {
    dischargedFns: ['opaque'],
    lean: {mode: 'native_decide'},
  })
  expect(native.lean.standardAxiomsOnly).toBe(false)
  expect(native.noHiddenHypotheses).toBe(false)
})

test('ruleOutAssumptions captures translation boundaries, env tags, and inferred assumes', () => {
  const sampled = ruleOutAssumptions({
    checked: 'checked against the code: 200 requests',
    env: ['read committed: concurrent reads see committed values'],
    laws: [{assumes: ['helper <= limit'], translation: 'sampled', translationChecks: 200}],
  })
  expect(sampled.translation).toEqual({kind: 'sampled', checks: 200, detail: 'checked against the code: 200 requests'})
  expect(sampled.environment).toEqual(['read committed: concurrent reads see committed values'])
  expect(sampled.reachability).toEqual({mode: 'from-start', inferredAssumes: ['helper <= limit']})
  expect(sampled.noHiddenHypotheses).toBe(true)

  const unchecked = ruleOutAssumptions({
    laws: [{translation: 'unchecked'}],
  })
  expect(unchecked.translation.kind).toBe('unchecked')
  expect(unchecked.noHiddenHypotheses).toBe(false)
})

test('leanProject bundles assumptions.json when supplied', () => {
  const b = rule('budget')
    .params({cap: nat})
    .inputs({c: nat})
    .state({s: 0})
    .step(({cap, c, s}) => ({s: when(s.plus(c).atMost(cap), s.plus(c), s)}))
  const law = b.law('within cap', ({s, cap}) => s.atMost(cap))
  const ledger = machineAssumptions(b.machine, {lean: {mode: 'decide +kernel', leanchecker: true}})
  const file = toLean([{id: 'budget', machine: b.machine, laws: [law]}])
  const project = leanProject(file, {assumptions: ledger})
  expect(project['assumptions.json']).toBeDefined()
  expect(JSON.parse(project['assumptions.json']!)).toEqual(ledger)
})
