// Machine-readable assumption ledger (schema `gdp-wired/assumptions/v1`).
// Pure, zero-Node-dependency summary of every trust premise behind a verdict,
// CLI check, or Lean export: reachability scope, unproved external function
// facts, environment assumptions, translation boundary, and Lean replay posture.
import {directOf, walk, type Law, type Machine} from './machine.ts'

export type AssumptionLedgerSchema = 'gdp-wired/assumptions/v1'

export type UnprovedFnAssumption = Readonly<{
  fn: string
  leanDefined: boolean
  dischargedInLean: boolean
  facts: readonly string[]
}>

export type TranslationBoundary = Readonly<{
  kind: 'native-dsl' | 'sampled' | 'exhaustive' | 'unchecked' | 'error'
  checks?: number
  detail?: string
}>

export type LeanAssumptionSummary = Readonly<{
  mode: 'decide +kernel' | 'native_decide' | 'not-exported'
  standardAxiomsOnly: boolean
  leanchecker: boolean
  dischargedFns: readonly string[]
}>

export type AssumptionLedger = Readonly<{
  schema: AssumptionLedgerSchema
  reachability: Readonly<{
    mode: 'from-start' | 'from-any'
    inferredAssumes: readonly string[]
  }>
  unprovedFnFacts: readonly UnprovedFnAssumption[]
  environment: readonly string[]
  translation: TranslationBoundary
  lean: LeanAssumptionSummary
  /** True only when there are no unproved fn facts, no unchecked/errored translation,
   *  and (if Lean-exported) standard axioms only. Environment tags and sampled
   *  translations are still explicit premises to review. */
  noHiddenHypotheses: boolean
}>

export type MachineAssumptionsOptions = Readonly<{
  from?: 'start' | 'any'
  inferredAssumes?: readonly string[]
  environment?: readonly string[]
  translation?: TranslationBoundary
  lean?: Partial<LeanAssumptionSummary>
  /** Function names whose facts were proved of their Lean definitions (e.g. via
   *  `factsProof` or `verifyFactProof`). Built-in `recur` and `divBy`/`modBy`
   *  functions are discharged automatically when exported to Lean. */
  dischargedFns?: readonly string[]
}>

function factFnRefs(fact: Law, fnNames: ReadonlySet<string>): string[] {
  const refs = new Set<string>()
  const prefix = fact.name.indexOf(': ')
  if (prefix > 0) {
    const owner = fact.name.slice(0, prefix)
    if (fnNames.has(owner)) refs.add(owner)
  }
  walk(fact.holds, o => {
    if (o.op === 'get' && typeof o.map === 'string' && fnNames.has(o.map)) refs.add(o.map)
  })
  return [...refs].sort()
}

function isBuiltInDischarged(fn: NonNullable<Machine['fns']>[string]): boolean {
  if (fn.recur) return true
  const direct = directOf(fn)
  return Boolean(direct && (direct.kind === 'div' || direct.kind === 'mod' || direct.kind === 'const' || direct.kind === 'recur') && fn.lean)
}

export function machineAssumptions(machine: Machine, opts: MachineAssumptionsOptions = {}): AssumptionLedger {
  const fns = machine.fns ?? {}
  const fnNames = new Set(Object.keys(fns))
  const facts = machine.facts ?? []
  const dischargedSet = new Set<string>(opts.dischargedFns ?? opts.lean?.dischargedFns ?? [])
  const exportedToLean = (opts.lean?.mode ?? 'not-exported') !== 'not-exported'

  // Collect facts per owning/referenced function (or '(general)' for standalone facts).
  const byFn = new Map<string, string[]>()
  for (const fact of facts) {
    const refs = factFnRefs(fact, fnNames)
    const owners = refs.length ? refs : ['(general)']
    for (const owner of owners) {
      let list = byFn.get(owner)
      if (!list) { list = []; byFn.set(owner, list) }
      if (!list.includes(fact.name)) list.push(fact.name)
    }
  }

  const unprovedFnFacts: UnprovedFnAssumption[] = []
  const dischargedFns: string[] = []

  for (const [name, list] of [...byFn.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const def = fns[name]
    if (def && isBuiltInDischarged(def)) {
      dischargedFns.push(name)
      continue
    }
    const leanDefined = Boolean(def?.lean)
    const discharged = dischargedSet.has(name)
    if (discharged) {
      dischargedFns.push(name)
      continue
    }
    unprovedFnFacts.push({
      fn: name,
      leanDefined,
      dischargedInLean: false,
      facts: list,
    })
  }

  const mode = opts.lean?.mode ?? 'not-exported'
  const standardAxiomsOnly = opts.lean?.standardAxiomsOnly ?? (mode !== 'native_decide')
  const leanchecker = opts.lean?.leanchecker ?? false
  const translation: TranslationBoundary = opts.translation ?? {kind: 'native-dsl'}
  const inferredAssumes = [...new Set(opts.inferredAssumes ?? [])].sort()
  const environment = [...new Set(opts.environment ?? [])]

  const noHiddenHypotheses =
    unprovedFnFacts.length === 0
    && translation.kind !== 'unchecked'
    && translation.kind !== 'error'
    && (!exportedToLean || standardAxiomsOnly)

  return {
    schema: 'gdp-wired/assumptions/v1',
    reachability: {
      mode: opts.from === 'any' ? 'from-any' : 'from-start',
      inferredAssumes,
    },
    unprovedFnFacts,
    environment,
    translation,
    lean: {
      mode,
      standardAxiomsOnly,
      leanchecker,
      dischargedFns: [...new Set(dischargedFns)].sort(),
    },
    noHiddenHypotheses,
  }
}

export type RuleOutAssumptionInput = Readonly<{
  checked?: string
  env?: readonly string[]
  laws: readonly Readonly<{
    from?: 'any'
    assumes?: readonly string[]
    translation?: 'sampled' | 'exhaustive' | 'unchecked' | 'error'
    translationChecks?: number
  }>[]
}>

export function ruleOutAssumptions(out: RuleOutAssumptionInput, opts: Readonly<{machine?: Machine, from?: 'start' | 'any'}> = {}): AssumptionLedger {
  const inferredAssumes = out.laws.flatMap(l => l.assumes ?? [])
  const fromAny = opts.from === 'any' || (out.laws.length > 0 && out.laws.every(l => l.from === 'any'))
  const translations = out.laws.map(l => l.translation).filter((t): t is NonNullable<typeof t> => t !== undefined)
  let translation: TranslationBoundary
  if (translations.includes('error')) {
    translation = {kind: 'error', ...(out.checked ? {detail: out.checked} : {})}
  } else if (translations.includes('unchecked')) {
    translation = {kind: 'unchecked', ...(out.checked ? {detail: out.checked} : {})}
  } else if (translations.length > 0 && translations.every(t => t === 'exhaustive')) {
    const checks = out.laws.reduce((acc, l) => acc + (l.translationChecks ?? 0), 0)
    translation = {kind: 'exhaustive', ...(checks > 0 ? {checks} : {}), ...(out.checked ? {detail: out.checked} : {})}
  } else if (translations.includes('sampled') || out.checked) {
    const checks = out.laws.reduce((acc, l) => acc + (l.translationChecks ?? 0), 0)
    translation = {kind: 'sampled', ...(checks > 0 ? {checks} : {}), ...(out.checked ? {detail: out.checked} : {})}
  } else {
    translation = {kind: 'native-dsl'}
  }
  const baseMachine: Machine = opts.machine ?? {name: '', params: [], inputs: [], state: {}, step: {}}
  return machineAssumptions(baseMachine, {
    from: fromAny ? 'any' : 'start',
    inferredAssumes,
    environment: out.env ?? [],
    translation,
  })
}
