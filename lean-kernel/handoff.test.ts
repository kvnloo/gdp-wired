import {expect, test} from 'bun:test'
import {divBy, fn, forall, nat, proveRule, rule} from '../core/dsl.ts'
import {toLean} from './emit.ts'
import {auditHandoffAxioms, emitFactObligation, specSha256, stripHandoffImports, verifyFactProof} from './handoff.ts'

function handshakeRule() {
  const pairs = fn(1, 'x => x * (x - 1) / 2', {
    lean: 'pairs',
    facts: f => ({
      'pairs 0 = 0': f(0).eq(0),
      'pairs (x + 1) = pairs x + x': forall(x => f(x.plus(1)).eq(f(x).plus(x))),
      '2 * pairs x = x * (x - 1)': forall(x => f(x).times(2).eq(x.mul(x.minus(1)))),
    }),
  })
  return rule('handshakes')
    .inputs({})
    .state({people: 0, shakes: 0})
    .fns({pairs, half: divBy(2)})
    .step(({people, shakes}) => ({people: people.plus(1), shakes: shakes.plus(people)}))
}

test('emitFactObligation pins custom fn facts in GdpHandoffSpec and skips built-ins by default', () => {
  const r = handshakeRule()
  const defs = 'def pairs : Nat → Nat\n  | 0 => 0\n  | n + 1 => pairs n + n'
  const bundle = emitFactObligation('handshakes', r.machine, {defs})

  expect(bundle.schema).toBe('gdp-wired/lean-handoff/v1')
  expect(bundle.importModule).toBe('Kernel')
  expect(bundle.fns).toEqual(['pairs'])
  expect(bundle.obligations.map(o => o.factName)).toEqual([
    'pairs: pairs 0 = 0',
    'pairs: pairs (x + 1) = pairs x + x',
    'pairs: 2 * pairs x = x * (x - 1)',
  ])
  expect(bundle.specLean).toContain('namespace GdpHandoffSpec')
  expect(bundle.specLean).toContain('def handshakes_fact_2_prop : Prop := ∀ (k : Nat), (2 * ((pairs) k)) = (k * (k - 1))')
  // Determinism: regenerating from a fresh rule with fresh forall gensyms produces the exact same specSha256.
  expect(specSha256(emitFactObligation('handshakes', handshakeRule().machine, {defs}))).toBe(specSha256(bundle))
  expect(bundle.proofStubLean).toContain('theorem handshakes_fact_2 : GdpHandoffSpec.handshakes_fact_2_prop := by')
  expect(bundle.verifierLean).toContain('theorem verified_handshakes_fact_2 : GdpHandoffSpec.handshakes_fact_2_prop := handshakes_fact_2')
  expect(bundle.verifierLean).toContain('set_option pp.fullNames true in\n#print axioms verified_handshakes_handoff_facts')
  expect(specSha256(bundle)).toMatch(/^[a-f0-9]{64}$/)
})

test('emitFactObligation refuses functions without .lean definitions and machines without custom facts', () => {
  const opaque = fn(1, (x: number) => x * x, {
    facts: f => ({'sq(x) >= x': forall(x => f(x).atLeast(x))}),
  })
  const r1 = rule('nolean').inputs({x: nat}).state({s: 0}).fns({opaque}).step(({x, opaque}) => ({s: opaque(x)}))
  expect(() => emitFactObligation('nolean', r1.machine)).toThrow(/no \.lean definition/)

  const r2 = rule('plain').inputs({x: nat}).state({s: 0}).fns({half: divBy(2)}).step(({x, half}) => ({s: half(x)}))
  expect(() => emitFactObligation('plain', r2.machine)).toThrow(/no unproved function facts/)
})

test('emitFactObligation switches to Sets when multi-key pfacts are present', () => {
  const mono = fn(1, (x: number) => x * x, {
    lean: 'sq',
    facts: f => ({
      'monotone': forall((a, b) => a.atMost(b).implies(f(a).atMost(f(b)))),
    }),
  })
  const r = rule('mono').inputs({x: nat}).state({s: 0}).fns({mono}).step(({x, mono}) => ({s: mono(x)}))
  const bundle = emitFactObligation('mono', r.machine, {defs: 'def sq (x : Nat) : Nat := x * x'})
  expect(bundle.importModule).toBe('Sets')
  expect(bundle.obligations[0]!.multiKey).toBe(true)
  expect(bundle.specLean).toContain('def mono_handoff_pfacts : List (MLaw × List Nat)')
  expect(bundle.verifierLean).toContain('verified_mono_handoff_pfacts')
})

test('auditHandoffAxioms enforces exact theorem coverage and pp.fullNames standard axioms', () => {
  const req = ['verified_a', 'verified_b']
  const ok = `'verified_a' depends on axioms: [propext, Classical.choice, Quot.sound]\n'verified_b' does not depend on any axioms`
  expect(auditHandoffAxioms(ok, req)).toEqual({
    verified_a: ['propext', 'Classical.choice', 'Quot.sound'],
    verified_b: [],
  })

  for (const bad of [
    '',
    `'verified_a' depends on axioms: [propext]`,
    `'verified_a' depends on axioms: [propext, sorryAx]\n'verified_b' does not depend on any axioms`,
    `'verified_a' depends on axioms: [Evil.propext]\n'verified_b' does not depend on any axioms`,
    `'verified_a' depends on axioms: [Lean.ofReduceBool]\n'verified_b' does not depend on any axioms`,
    `Verifier.lean:1:0: warning: declaration uses 'sorry'\n${ok}`,
    `Verifier.lean:1:0: warning: declaration uses \`sorry\`\n${ok}`,
    `${ok}\n'extra' does not depend on any axioms`,
  ]) {
    expect(() => auditHandoffAxioms(bad, req)).toThrow()
  }
})

test('verifyFactProof refuses empty/oversized/mismatched inputs before invoking Lean', async () => {
  const r = handshakeRule()
  const defs = 'def pairs : Nat → Nat\n  | 0 => 0\n  | n + 1 => pairs n + n'

  const empty = await verifyFactProof('handshakes', r.machine, '   ', {defs})
  expect(empty).toMatchObject({kind: 'refused', reason: 'proof'})

  const mismatch = await verifyFactProof('handshakes', r.machine, 'import Spec\n', {
    defs,
    expectedSpecSha256: '0'.repeat(64),
  })
  expect(mismatch).toMatchObject({kind: 'refused', reason: 'spec-mismatch'})

  const badMs = await verifyFactProof('handshakes', r.machine, 'import Spec\n', {defs, leanMs: 0})
  expect(badMs).toMatchObject({kind: 'refused', reason: 'unsupported'})
})

test('toLean embeds verified factsProof cleanly and emits #print axioms for facts_hold', () => {
  const r = handshakeRule()
  const eq = r.law('shakes equals pairs of people', ({people, shakes, pairs}) => shakes.eq(pairs(people)))
  expect(proveRule(r, [eq])).toMatchObject({proven: true, checked: true})

  const defs = 'def pairs : Nat → Nat\n  | 0 => 0\n  | n + 1 => pairs n + n'
  const proof = `import Spec
open Kern Cert

theorem handshakes_fact_0 : GdpHandoffSpec.handshakes_fact_0_prop := rfl
theorem handshakes_fact_1 : GdpHandoffSpec.handshakes_fact_1_prop := fun _ => rfl
theorem handshakes_fact_2 : GdpHandoffSpec.handshakes_fact_2_prop := by
  intro x
  induction x with
  | zero => rfl
  | succ n ih =>
    simp only [pairs]
    cases n with
    | zero => rfl
    | succ m =>
      have : 2 * (pairs (m + 1) + (m + 1)) = 2 * pairs (m + 1) + 2 * (m + 1) := by omega
      rw [this, ih]
      have h1 : m + 1 + 1 - 1 = m + 1 := by omega
      have h2 : m + 1 - 1 = m := by omega
      rw [h1, h2]
      exact (Nat.mul_add_one (m + 1) (m + 1)).symm ▸ by
        have : (m + 1) * m + 2 * (m + 1) = (m + 1 + 1) * (m + 1) := by
          rw [Nat.add_mul, Nat.one_mul, Nat.mul_comm (m + 1) m, Nat.mul_add, Nat.mul_one]
          omega
        exact this
`
  expect(stripHandoffImports(proof)).not.toContain('import Spec')
  const file = toLean([{id: 'handshakes', machine: r.machine, laws: [eq], lean: {defs, factsProof: proof}}])
  expect(file).toContain('namespace GdpHandoffSpec')
  expect(file).toContain('theorem handshakes_fact_2 : GdpHandoffSpec.handshakes_fact_2_prop')
  expect(file).toContain('have hplain := handshakes_fact_2; unfold GdpHandoffSpec.handshakes_fact_2_prop at hplain')
  expect(file).toContain('#print axioms handshakes_facts_hold')
})
