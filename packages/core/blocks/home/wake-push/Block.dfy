// Block home/wake-push: definitions and proofs of laws/home/WakePush.dfy.
include "../../../laws/home/WakePush.dfy"

module HomeWakePush refines HomeWakePushLaws {
  // ---------- definitions (compiled to JS) ----------
  // The lease walk is tail-recursive, so it compiles to a loop and any number of leases is safe.

  // The presence from the leases ls, whether an earlier lease was in its grace, and recentlyPresent.
  function Walk(ls: List<Lease>, grace: bool, recentlyPresent: bool): Presence {
    if ls.Nil? then (if grace then held else if recentlyPresent then recent else absent)
    else if ls.head.live && !ls.head.dropped then present
    else Walk(ls.tail, grace || (ls.head.live && ls.head.dropped), recentlyPresent)
  }

  function PresenceOf(leases: List<Lease>, recentlyPresent: bool): Presence { Walk(leases, false, recentlyPresent) }

  function Observed(p: Presence): bool { p.present? || p.held? }

  function AskUser(p: Presence): Ask { if p.absent? then refuse else if p.recent? then waitWithExpiry else wait }

  function CompletionPush(observed: bool, waiting: bool, sameEpisode: bool): Completion {
    if observed then suppressFinish else if !waiting then finishedPush
    else if sameEpisode then noFinishPush else waitingPush
  }

  function InputPush(enabled: bool, observed: bool): Input {
    if !enabled then inputNone else if observed then inputSuppressed else inputSent
  }

  function WakeStart(results: bool, triggers: bool, refusal: Refusal): Start {
    if !results && !triggers then idle else if !refusal.eligible? then refused(results) else attempt
  }

  function WakeEnd(a: Attempt, results: bool): End {
    if a.busy? then deferred else ended(a.delivered?, results && !a.delivered?)
  }

  function Rewake(byUser: bool, lastDelivered: bool): bool { byUser || lastDelivered }

  function PublishResult(decided: bool, available: bool): Publish {
    if decided then publishNone else if available then publishWake else publishPush
  }

  function PublishStall(pending: bool, available: bool): bool { pending && available }

  function FinishPush(open: bool, undecided: bool, replied: bool): Finish {
    if open || !undecided then finishKeep else if replied then finishQuiet else finishWaiting
  }

  // ---------- proofs ----------

  // The items of a non-empty list: its head, then the items of its tail.
  lemma ElemsCons<T>(l: List<T>)
    requires l.Cons?
    ensures |Elems(l)| == 1 + |Elems(l.tail)| && Elems(l)[0] == l.head
    ensures forall k | 0 <= k < |Elems(l.tail)| :: Elems(l)[k + 1] == Elems(l.tail)[k]
  {}

  // Some over a non-empty list: its head, or some item of its tail.
  lemma SomeCons(ls: List<Lease>, w: bool)
    requires ls.Cons?
    ensures Some(ls, w) <==> (if w then Watching(ls.head) else Grace(ls.head)) || Some(ls.tail, w)
  {
    ElemsCons(ls);
    if Some(ls, w) && !(if w then Watching(ls.head) else Grace(ls.head)) {
      var i :| 0 <= i < |Elems(ls)| && (if w then Watching(Elems(ls)[i]) else Grace(Elems(ls)[i]));
      assert i > 0 && Elems(ls)[i] == Elems(ls.tail)[i - 1];
    }
    if Some(ls.tail, w) {
      var i :| 0 <= i < |Elems(ls.tail)| && (if w then Watching(Elems(ls.tail)[i]) else Grace(Elems(ls.tail)[i]));
      assert Elems(ls)[i + 1] == Elems(ls.tail)[i];
    }
  }

  // Walk computes the presence over the leases, with grace carried from leases already walked.
  lemma WalkSpec(ls: List<Lease>, grace: bool, r: bool)
    ensures Walk(ls, grace, r)
      == if Some(ls, true) then present else if grace || Some(ls, false) then held else if r then recent else absent
    decreases ls
  {
    if ls.Cons? {
      SomeCons(ls, true); SomeCons(ls, false);
      WalkSpec(ls.tail, grace || Grace(ls.head), r);
    }
  }

  lemma P1Presence(leases: List<Lease>, recentlyPresent: bool) { WalkSpec(leases, false, recentlyPresent); }

  lemma O1Observed(p: Presence) {}

  lemma A1Ask(p: Presence) {}

  lemma C1Completion(observed: bool, waiting: bool, sameEpisode: bool) {}

  lemma I1Input(enabled: bool, observed: bool) {}

  lemma W1WakeStart(results: bool, triggers: bool, refusal: Refusal) {}

  lemma W2WakeEnd(a: Attempt, results: bool) {}

  lemma W3Rewake(byUser: bool, lastDelivered: bool) {}

  lemma R1Result(decided: bool, available: bool) {}

  lemma S1Stall(pending: bool, available: bool) {}

  lemma F1Finish(open: bool, undecided: bool, replied: bool) {}
}
