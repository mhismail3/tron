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
  // Ms: a time in milliseconds since 1970, up to the latest time a JavaScript Date holds.
  newtype Ms = x: int | 0 <= x <= 8_640_000_000_000_000
  // Kind: choice items ask a question; action items ask for hands-on work only the maintainer can do; tap items
  // mirror a native change card, and rule items mirror the native card of a rule proposal (requestChange with a
  // decision context).
  datatype Kind = choice | action | tap | rule
  // Audience: who the item asks: the maintainer, or Home on a worker's behalf.
  datatype Audience = maintainer | home
  // State: open until it is answered, withdrawn, superseded or expires; every other state is final.
  datatype State = open | answered | withdrawn | superseded | expired
  // Item: the stored item the event names: its kind, audience, state and current revision.
  datatype Item = Item(kind: Kind, audience: Audience, state: State, revision: Rev)
  // Answerer: who answers or withdraws: a paired device (device); Home acting on an item another session posted
  // (homeAgent); the session that posted the item, Home included (poster); any other session, tool, trigger, wake or
  // automation (other).
  datatype Answerer = device | homeAgent | poster | other
  // Event: an answer by an answerer naming the revision it saw; a withdrawal by an answerer; a supersede, stating
  // whether the caller is the poster; an expiry asked at time now of an item whose deadline is due; the settlement of the mirrored
  // native card (answered: approved or declined; else expired).
  datatype Event = Answer(actor: Answerer, seen: Rev) | Withdraw(actor: Answerer) | Supersede(byPoster: bool)
    | Expire(now: Ms, due: Ms) | CardSettle(settledAnswered: bool)
  // Outcome: refused because the item is not open, because the actor may not do this, or because the answer names
  // a revision that is not current; else the item moves to a state.
  datatype Outcome = NotOpen | Forbidden | Stale | Next(state: State)
  // Admission: a post is admitted, or refused because the open cap is reached.
  datatype Admission = Posted | Full

  // Assumption A1: the shell passes the stored item the event names (an id it does not hold is refused before the
  // block is asked) and binds the answerer from the transport and calling session, never from a parameter: device only
  // for a paired UI client's decision.answer, homeAgent only for Home's tool on an item whose poster session is not
  // Home's, poster when the calling session posted the item, other otherwise; a withdrawal binds its actor the same way.
  // byPoster is true only when the calling session is the poster session (a resumed Home task keeps its worker
  // session); Home, which dispatched the task, is not its poster. Before asking for Home's withdrawal, the shell has
  // refused it when the poster session is a running task's worker, which withdraws its own items. A command id already answered replays its stored receipt before the
  // block is asked, so a retried answer is never refused as not open. Before asking, the shell has refused an answer
  // with neither an option nor text, an option the item does not offer, or text over 4 KiB. Expire carries the
  // Gateway clock and the item's stored expiresAt (an item without one is never expired). CardSettle is asked only by
  // the native change broker for the item whose interaction id and host epoch name the card that finished, with
  // settledAnswered true when he approved or declined it and false when it expired, or at Gateway start, false, for a
  // card whose interaction died with the previous process. On Next the shell writes the item in the
  // returned state with its revision plus one, under the store mutex; on a refusal it writes nothing.
  // Assumption A2: the cap counts open queue items (choice and action), from the records under the store mutex. These
  // are the only writes that open one: a post, which admits only kinds choice and action and asks Admit first; a
  // supersede, which closes the old queue item and opens its successor, also choice or action, in one write, so the
  // count does not change and Admit is not asked; and the one-shot decisions-v1 migration, which refuses and rolls back
  // when the items it would open exceed the cap. Card-backed items (tap and rule) are opened only by the native change
  // broker when it presents a card, are not counted, and are bounded by the broker's own pending cards and their 24 h
  // expiry; a post never names them. Every other bound of a post (options, text budgets, evidence sizes, retained
  // records, the 14-day expiry cap) is the shell's refusal at post time.

  // The cap: at most this many queue items (choice and action) are open at once.
  const OpenCap: Count := 200

  // CardBacked: an item whose answer belongs to its native change card.
  ghost predicate CardBacked(k: Kind) { k == tap || k == rule }

  // HomeAnswerable: an item Home may answer for a worker: a choice addressed to Home. An action is hands-on work only
  // the maintainer can do, so Home never closes one.
  ghost predicate HomeAnswerable(i: Item) { i.kind == choice && i.audience == Audience.home }

  // Authorized: who may cause each event. A paired device answers any queue item (the maintainer may also answer one
  // addressed to Home); Home answers only a choice addressed to Home; never the poster, any other session, and never
  // a card-backed item. Only the poster supersedes, and only a queue item; the poster withdraws its queue item, and Home
  // also withdraws a moot one addressed to the maintainer. A queue item expires only once
  // its deadline is due; a card-backed item only through its card.
  ghost predicate Authorized(i: Item, e: Event) {
    match e
    case Answer(a, _) => !CardBacked(i.kind) && (a == device || (a == homeAgent && HomeAnswerable(i)))
    case Withdraw(a) => !CardBacked(i.kind) && (a == poster || (a == homeAgent && i.audience == Audience.maintainer))
    case Supersede(p) => p && !CardBacked(i.kind)
    case Expire(now, due) => !CardBacked(i.kind) && now >= due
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
    case Expire(_, _) => expired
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

  // S1 answer authority: an answer moves an item only when a paired device gives it, or Home gives it for a choice
  // addressed to Home; never the poster itself, any other session or automation, never Home for an action or an item
  // addressed to the maintainer, and never for a card-backed item.
  lemma S1AnswerAuthority(i: Item, a: Answerer, seen: Rev)
    ensures Step(i, Answer(a, seen)).Next? ==>
      !CardBacked(i.kind) && (a == device || (a == homeAgent && i.kind == choice && i.audience == Audience.home))
  // S1 expiry: an expiry moves an item only once its deadline is due, so nothing closes a queue item early.
  lemma S1ExpiryDue(i: Item, now: Ms, due: Ms)
    ensures Step(i, Expire(now, due)).Next? ==> now >= due

  // S3 withdraw authority: a withdrawal moves an item only when its poster withdraws it, or Home withdraws an item
  // addressed to the maintainer; never a paired device or any other session, never Home for an item addressed to
  // Home, and never for a card-backed item.
  lemma S3WithdrawAuthority(i: Item, a: Answerer)
    ensures Step(i, Withdraw(a)).Next? ==>
      !CardBacked(i.kind) && (a == poster || (a == homeAgent && i.audience == Audience.maintainer))

  // S2 card authority: a card-backed item moves only when its card settles, and a card settlement moves only a
  // card-backed item; the queue cannot answer, withdraw, supersede or expire a card.
  lemma S2CardAuthority(i: Item, e: Event)
    ensures Step(i, e).Next? && CardBacked(i.kind) ==> e.CardSettle?
    ensures Step(i, e).Next? && e.CardSettle? ==> CardBacked(i.kind)

  // K1 open cap: the cap is 200, and a post is admitted exactly when fewer than 200 queue items are open. With A2
  // (every write that adds an open queue item is an admitted post; a supersede adds none; the migration refuses past
  // the cap) the store never holds more than 200 open queue items.
  lemma K1OpenCap(open: Count)
    ensures OpenCap == 200
    ensures Admit(open) == Posted <==> open < 200
}
