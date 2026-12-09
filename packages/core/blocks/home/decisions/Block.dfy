// Block home/decisions: definitions and proofs of laws/home/Decisions.dfy.
include "../../../laws/home/Decisions.dfy"

module HomeDecisions refines HomeDecisionsLaws {
  // ---------- definitions (compiled to JS) ----------

  predicate Card(k: Kind) { k.tap? || k.rule? }

  predicate Allowed(i: Item, e: Event) {
    if e.Answer? then !Card(i.kind) && (e.actor.device? || (e.actor.homeAgent? && i.kind.choice? && i.audience.home?))
    else if e.Withdraw? then !Card(i.kind) && (e.actor.poster? || (e.actor.homeAgent? && i.audience.maintainer?))
    else if e.Supersede? then e.byPoster && !Card(i.kind)
    else if e.Expire? then !Card(i.kind) && e.now >= e.due
    else Card(i.kind)
  }

  function Step(i: Item, e: Event): Outcome {
    if !i.state.open? then NotOpen
    else if !Allowed(i, e) then Forbidden
    else if e.Answer? then (if e.seen != i.revision then Stale else Next(answered))
    else if e.Withdraw? then Next(withdrawn)
    else if e.Supersede? then Next(superseded)
    else if e.Expire? then Next(expired)
    else if e.settledAnswered then Next(answered)
    else Next(expired)
  }

  function Admit(open: Count): Admission { if open < OpenCap then Posted else Full }

  // ---------- proofs ----------

  lemma T1Transitions(i: Item, e: Event) {}

  lemma R1Refusals(i: Item, e: Event) {}

  lemma S1AnswerAuthority(i: Item, a: Answerer, seen: Rev) {}

  lemma S1ExpiryDue(i: Item, now: Ms, due: Ms) {}

  lemma S3WithdrawAuthority(i: Item, a: Answerer) {}

  lemma S2CardAuthority(i: Item, e: Event) {}

  lemma K1OpenCap(open: Count) {}
}
