// Laws of block home/decisions: whether one event on a Decision Center item (an answer, a withdrawal, a supersede,
// an expiry or the settlement of the native change card it mirrors) moves the item, is refused because the item is
// no longer open, is refused because the actor has no authority over it, or is refused as stale; and whether the
// store admits one more open item.
// Shell: packages/gateway/src/modules/decisions/decision-store.ts (DecisionStore asks the block under its mutex before
// it writes a record; a refusal writes nothing).
// The block refines this module. Edit a definition or a law only with a new independent review.
abstract module HomeDecisionsLaws {
  // Count: how many items are open before a post.
  newtype Count = x: int | 0 <= x < 0x1_0000_0000
  // Rev: an item's revision, as a JavaScript safe integer.
  newtype Rev = x: int | 0 <= x < 0x20_0000_0000_0000
  // Kind: choice and action items are answered in the queue; tap and rule items mirror a native change card.
  datatype Kind = choice | action | tap | rule
  // Audience: who the item asks: the maintainer, or Home on a worker's behalf.
  datatype Audience = maintainer | home
  // State: open until it is answered, withdrawn, superseded or expires; every other state is final.
  datatype State = open | answered | withdrawn | superseded | expired
  // Item: the stored item the event names: its kind, audience, state and current revision.
  datatype Item = Item(kind: Kind, audience: Audience, state: State, revision: Rev)
  // Answerer: who answers: a paired device or Mac UI client (device); Home answering an item another session posted
  // (homeAgent); the session that posted the item, Home included (poster); any other session, tool, trigger, wake or
  // automation (other).
  datatype Answerer = device | homeAgent | poster | other
  // Event: an answer by an answerer naming the revision it saw; a withdrawal or supersede, stating whether the caller
  // is in the poster's lineage; the expiry of an item's own deadline; the settlement of the mirrored native card
  // (answered: approved or declined; else expired).
  datatype Event = Answer(actor: Answerer, seen: Rev) | Withdraw(byPoster: bool) | Supersede(byPoster: bool) | Expire
    | CardSettle(settledAnswered: bool)
  // Outcome: refused because the item is not open, because the actor may not do this, or because the answer names
  // a revision that is not current; else the item moves to a state.
  datatype Outcome = NotOpen | Forbidden | Stale | Next(state: State)
  // Admission: a post is admitted, or refused because the open cap is reached.
  datatype Admission = Posted | Full

  // Assumption A1: the shell passes the stored item the event names (an id it does not hold is refused before the
  // block is asked) and binds the answerer from the transport and calling session, never from a parameter: device only
  // for a paired UI client's decision.answer, homeAgent only for Home's tool on an item whose poster session is not
  // Home's, poster when the calling session posted the item, other otherwise. byPoster is true only when the calling
  // session is the poster or a session of the poster's task lineage. Expire is asked only when the item's expiresAt
  // has passed on the Gateway clock; CardSettle only by the native change broker when the mirrored card finishes, or
  // at Gateway start for a card whose interaction died with the previous process. On Next the shell writes the item in
  // the returned state with its revision plus one, under the store mutex; on a refusal it writes nothing.

  // The cap: at most this many items are open at once.
  const OpenCap: Count := 200

  // CardBacked: an item whose answer belongs to its native change card.
  ghost predicate CardBacked(k: Kind) { k == tap || k == rule }

  // Authorized: who may cause each event. Only a paired device answers, or Home an item addressed to Home; never the
  // poster, any other session, and never for a card-backed item. Only the poster's lineage withdraws or supersedes,
  // and only a queue item. A queue item expires by its own deadline; a card-backed item only through its card.
  ghost predicate Authorized(i: Item, e: Event) {
    match e
    case Answer(a, _) => !CardBacked(i.kind) && (a == device || (a == homeAgent && i.audience == Audience.home))
    case Withdraw(p) => p && !CardBacked(i.kind)
    case Supersede(p) => p && !CardBacked(i.kind)
    case Expire => !CardBacked(i.kind)
    case CardSettle(_) => CardBacked(i.kind)
  }

  // Fresh: an answer names the item's current revision; other events carry none.
  ghost predicate Fresh(i: Item, e: Event) { e.Answer? ==> e.seen == i.revision }

  // Target: the state each event moves an item to.
  ghost function Target(e: Event): State {
    match e
    case Answer(_, _) => answered
    case Withdraw(_) => withdrawn
    case Supersede(_) => superseded
    case Expire => expired
    case CardSettle(a) => if a then answered else expired
  }

  // The outcome of event e on item i.
  function Step(i: Item, e: Event): Outcome

  // Whether one more item may open when open items are already open.
  function Admit(open: Count): Admission

  // T1 transitions: an event moves an item exactly when the item is open, the actor is authorized and an answer names
  // the current revision; it moves it to the event's target state.
  lemma T1Transitions(i: Item, e: Event)
    ensures Step(i, e).Next? <==> i.state == open && Authorized(i, e) && Fresh(i, e)
    ensures Step(i, e).Next? ==> Step(i, e).state == Target(e)

  // R1 refusals: a closed item refuses every event as not open, whatever the actor; an open item refuses an
  // unauthorized event as forbidden before it looks at the revision; an authorized answer naming another revision is
  // stale.
  lemma R1Refusals(i: Item, e: Event)
    ensures Step(i, e) == NotOpen <==> i.state != open
    ensures Step(i, e) == Forbidden <==> i.state == open && !Authorized(i, e)
    ensures Step(i, e) == Stale <==> i.state == open && Authorized(i, e) && !Fresh(i, e)

  // S1 answer authority: an answer moves an item only when a paired device gives it, or Home gives it for an item
  // addressed to Home; never the poster itself, any other session or automation, and never for a card-backed item.
  lemma S1AnswerAuthority(i: Item, a: Answerer, seen: Rev)
    ensures Step(i, Answer(a, seen)).Next? ==>
      !CardBacked(i.kind) && (a == device || (a == homeAgent && i.audience == Audience.home))

  // S2 card authority: a card-backed item moves only when its card settles, and a card settlement moves only a
  // card-backed item; the queue cannot answer, withdraw, supersede or expire a card.
  lemma S2CardAuthority(i: Item, e: Event)
    ensures Step(i, e).Next? && CardBacked(i.kind) ==> e.CardSettle?
    ensures Step(i, e).Next? && e.CardSettle? ==> CardBacked(i.kind)

  // K1 open cap: a post is admitted exactly when fewer than the cap are open, so the store never holds more open
  // items than the cap.
  lemma K1OpenCap(open: Count)
    ensures Admit(open) == Posted <==> open < OpenCap
}
