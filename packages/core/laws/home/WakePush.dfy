// Laws of block home/wake-push: whether the maintainer watches a session (present, held, recent or absent); how
// ask_user waits on that; when a finished run or a pending interaction pushes to his iPhone; when Home is woken for
// pending task results, silent workers, decision answers, worker messages and automation messages; which push a task
// result takes when no wake delivers it.
// Shells, under packages/gateway/src: kernel/projection/session-presentation-presence.ts (presence),
// extensions/tron-ask-user-extension.ts and extensions/ask-user-module.ts (ask_user), kernel/run/run-terminal.ts,
// notifications/tron-notify-extension.ts, notifications/notify-module.ts and notifications/notification-service.ts
// (completion and input pushes), kernel/session/runtime-registry.ts (sessionPresent), modules/home/home-owner.ts (the wake
// scheduler) and modules/home/home-wake-inbox.ts (result and stall publication, the wake reply's push).
// The block refines this module. Edit a definition or a law only with a new independent review.
abstract module HomeWakePushLaws {
  // List: a linked list, crossing to the shell as an array.
  datatype List<T> = Nil | Cons(head: T, tail: List<T>)
  // Presence: the maintainer has the session on screen (present); had it on screen when its socket dropped, within
  // the reconnect grace (held); had it on screen within the recent window (recent); or none of these (absent).
  datatype Presence = present | held | recent | absent
  // Lease: one presentation lease of the session that the registry still marks visible: whether it is live (its
  // expiry is still ahead) and whether its socket dropped and it waits out the reconnect grace (dropped).
  datatype Lease = Lease(live: bool, dropped: bool)
  // Ask: ask_user answers at once that the maintainer is absent (refuse), shows its form and waits (wait), or shows
  // it with the recent-presence expiry (waitWithExpiry).
  datatype Ask = refuse | wait | waitWithExpiry
  // Completion: a finished run's push: none, a durable suppressed receipt, the waiting notice or the finished notice.
  datatype Completion = noFinishPush | suppressFinish | waitingPush | finishedPush
  // Input: an interaction's input-needed push: none, a durable suppressed receipt, or sent.
  datatype Input = inputNone | inputSuppressed | inputSent
  // Refusal: Home may be woken (eligible), or why not: its session is unavailable, Home is disabled, or its memory
  // is paused.
  datatype Refusal = eligible | unavailable | disabled | paused
  // Start: a wake pass finds nothing pending (idle); finds Home may not be woken, and pending task results then get
  // the task-finished push or not (refused); or asks Home's runtime to wake (attempt).
  datatype Start = idle | refused(pushResults: bool) | attempt
  // Attempt: the wake request found Home busy, failed, woke Home with nothing it could deliver, or delivered.
  datatype Attempt = busy | failed | undelivered | delivered
  // End: a busy Home defers the wake; otherwise the pass ends, saying whether the wake delivered (woke) and whether pending
  // task results get the waiting push.
  datatype End = deferred | ended(woke: bool, pushWaiting: bool)
  // Publish: a task result that just settled does nothing, wakes Home, or gets the task-finished push.
  datatype Publish = publishNone | publishWake | publishPush
  // Finish: when the activation that took task results settles, their undecided pushes stay as they are, are
  // decided with no push (the reply is the maintainer's signal), or are decided with one waiting push.
  datatype Finish = finishKeep | finishQuiet | finishWaiting

  // Assumption A1: the presence registry passes, for the session it is asked about, every lease it holds for that
  // session that is still marked visible, live when its expiry (45 s after its last visible set, or the 20 s
  // reconnect grace after its socket dropped, whichever is sooner) is after now on the monotonic clock, dropped when
  // its socket closed without a clean close. A lease that is not live is expired by the registry in the same call.
  // recentlyPresent is true when a visible lease of the session ended (hidden, closed, dropped after its grace,
  // replaced by another session's set, expired) less than 120 s ago; a session whose runtime the registry removed (removeSession, after the
  // runtime itself closed) keeps no leases and no recency, so it reads absent. Any set for a session, visible or
  // hidden, first ends that session's held leases. ask_user reads presence only in a Home chapter session; every
  // other session asks it with present.
  // Assumption A2: a completion push is asked only at the final settle of a run in a session that is not a Home task
  // worker, with the machine id known; observed is Observed of the session's presence, read once per completion
  // and kept for it; waiting is whether live background work remains; sameEpisode is whether the immediately
  // preceding completion of the session claimed the same set of background identities, whether that one pushed or
  // was suppressed (a completion with no background work clears the claim; a push that throws restores the previous claim, and a
  // refused, rate-limited or unavailable enqueue keeps it).
  // An input push is asked once per admitted interaction; enabled is the input-needed push setting and observed is
  // Observed of the presence at that moment. The notify tool always enqueues and marks its row read when Observed
  // holds. Enqueueing applies the input-needed, finished and waiting settings and dedupes each source id per kind while its
  // receipt is retained (24 h, at most 512 receipts).
  // Assumption A3: Home's wake scheduler runs one pass at a time. Each pass clears the request flag before it starts; a
  // request made while a pass runs reruns after it ends, except after a pass deferred as busy, when that request
  // stays flagged until the next request (an idle Home activation requests one only when Rewake holds); a pass that
  // throws clears the flag. A pass is requested when a task result or stall event is published while Home may be woken, when
  // a trigger source (decision answers and expiries, worker messages and questions for Home, automations, iPhone
  // events) has input, at task recovery, after memory resumes, after a chapter rollover, after an uncertain Home
  // record publication is retired and the record reloads, and when Rewake holds as a Home activation goes idle. results is whether a task
  // result or stall event of this Home is pending in an inbox whose recovery succeeded; triggers is whether any trigger
  // source has wake input; refusal is unavailable when the Home session is not a reserved chapter and the runtime
  // registry reports it absent (it reports present when its catalog cannot prove absence, and absent for an id two
  // canonical session files claim, which it refuses to open), else disabled or paused from the Home record. lastDelivered is the woke of the last pass that
  // asked Home's runtime and ended, set false by a pass that was idle or refused, unchanged by a busy or thrown pass.
  // A pass does nothing while the Home owner itself is unavailable or has no record. A refused pass's results get the
  // task-finished push and an ended pass's the waiting push; each such push is decided in the task record before it
  // is sent, so a result has at most one push per notification kind.
  // Assumption A4: a result is published when its record turns terminal and again at recovery while its push is
  // pending; decided is whether its push is decided; available is whether Home may be woken (the Home owner is
  // available, its record is present, names this result's Home, is enabled and its memory is not paused). A stall
  // event is stored with its push already decided, so it never pushes; it is published when stored, pending when no
  // activation holds it. FinishPush is asked when an activation that holds results settles: open is whether one of
  // them is still admitted, undecided whether one not yet acknowledged still has an undecided push, replied whether
  // one reached the transcript as terminal or acknowledged. A result acknowledged while another stays open keeps an
  // undecided push in its record; publication ignores an acknowledged result, so it is never pushed or delivered. A
  // user activation that takes results decides their pushes with none.

  // Elems: the items of a linked list, in order.
  ghost function Elems<T>(l: List<T>): seq<T> { if l.Nil? then [] else [l.head] + Elems(l.tail) }

  // Watching: a live lease whose socket is connected.
  ghost predicate Watching(l: Lease) { l.live && !l.dropped }

  // Grace: a live lease waiting out its reconnect grace.
  ghost predicate Grace(l: Lease) { l.live && l.dropped }

  // Some: some lease of ls satisfies the watching (w) or grace (not w) test.
  ghost predicate Some(ls: List<Lease>, w: bool) {
    exists i | 0 <= i < |Elems(ls)| :: if w then Watching(Elems(ls)[i]) else Grace(Elems(ls)[i])
  }

  // The session's presence from its visible leases and whether it was on screen recently.
  function PresenceOf(leases: List<Lease>, recentlyPresent: bool): Presence

  // Whether a presence counts as the maintainer watching the session.
  function Observed(p: Presence): bool

  // What ask_user does at presence p.
  function AskUser(p: Presence): Ask

  // A finished run's push.
  function CompletionPush(observed: bool, waiting: bool, sameEpisode: bool): Completion

  // An admitted interaction's input-needed push.
  function InputPush(enabled: bool, observed: bool): Input

  // What a wake pass does first.
  function WakeStart(results: bool, triggers: bool, refusal: Refusal): Start

  // How a wake pass that asked Home's runtime ends.
  function WakeEnd(a: Attempt, results: bool): End

  // Whether a Home activation that went idle requests another wake pass.
  function Rewake(byUser: bool, lastDelivered: bool): bool

  // What a task result does when it settles.
  function PublishResult(decided: bool, available: bool): Publish

  // Whether a stall event wakes Home when it is stored.
  function PublishStall(pending: bool, available: bool): bool

  // What the undecided pushes of an activation's task results become when it settles.
  function FinishPush(open: bool, undecided: bool, replied: bool): Finish

  // P1 presence: a session is present when one of its leases is live with its socket connected; else held when one
  // is live within its reconnect grace; else recent when it was on screen within the recent window; else absent.
  lemma P1Presence(leases: List<Lease>, recentlyPresent: bool)
    ensures PresenceOf(leases, recentlyPresent)
      == if Some(leases, true) then present else if Some(leases, false) then held else if recentlyPresent then recent else absent

  // O1 observed: the maintainer watches a session exactly when it is present or held; recent and absent are not
  // watching, so they never suppress a push.
  lemma O1Observed(p: Presence)
    ensures Observed(p) <==> p == present || p == held

  // A1 ask: ask_user refuses at once, saying the maintainer is absent, exactly when he is absent; shows its form with
  // the recent-presence expiry exactly when he was recent; and otherwise shows it and waits.
  lemma A1Ask(p: Presence)
    ensures AskUser(p) == refuse <==> p == absent
    ensures AskUser(p) == waitWithExpiry <==> p == recent
    ensures AskUser(p) == wait <==> p == present || p == held

  // C1 completion: a finished run in a watched session never pushes and records a suppressed receipt; otherwise it
  // pushes the waiting notice when background work remains, unless the preceding completion claimed that same work
  // (then nothing), and the finished notice when none remains.
  lemma C1Completion(observed: bool, waiting: bool, sameEpisode: bool)
    ensures CompletionPush(observed, waiting, sameEpisode)
      == if observed then suppressFinish else if !waiting then finishedPush
        else if sameEpisode then noFinishPush else waitingPush

  // I1 input: with the input-needed setting off an interaction pushes nothing; with it on, a watched session records
  // a suppressed receipt and any other session gets the push.
  lemma I1Input(enabled: bool, observed: bool)
    ensures InputPush(enabled, observed) == if !enabled then inputNone else if observed then inputSuppressed else inputSent

  // W1 wake start: a wake pass does nothing when no task result, stall event or trigger is pending; when something
  // is pending but Home may not be woken it is refused, and pending task results then get the task-finished push;
  // otherwise it asks Home's runtime to wake.
  lemma W1WakeStart(results: bool, triggers: bool, refusal: Refusal)
    ensures WakeStart(results, triggers, refusal)
      == if !results && !triggers then idle else if refusal != eligible then refused(results) else attempt

  // W2 wake end: a busy Home defers the wake; otherwise the pass ends, and when the wake did not deliver, pending task
  // results get the waiting push.
  lemma W2WakeEnd(a: Attempt, results: bool)
    ensures WakeEnd(a, results) == if a == busy then deferred else ended(a == delivered, results && a != delivered)

  // W3 rewake: a Home activation that goes idle requests another wake pass exactly when it was a maintainer turn or
  // the last wake pass delivered input, so a wake that delivered nothing never wakes Home again by itself.
  lemma W3Rewake(byUser: bool, lastDelivered: bool)
    ensures Rewake(byUser, lastDelivered) <==> byUser || lastDelivered

  // R1 result: a task result whose push is decided does nothing when it settles; otherwise it wakes Home when Home
  // may be woken and gets the task-finished push when not, never both.
  lemma R1Result(decided: bool, available: bool)
    ensures PublishResult(decided, available) == if decided then publishNone else if available then publishWake else publishPush

  // S1 stall: a silent worker's stall event wakes Home exactly when it is pending and Home may be woken; it never
  // pushes.
  lemma S1Stall(pending: bool, available: bool)
    ensures PublishStall(pending, available) <==> pending && available

  // F1 finish: when an activation that took task results settles with none still admitted and some push undecided,
  // a reply in the transcript decides them with no push and no reply sends one waiting push; otherwise undecided
  // pushes stay as they are.
  lemma F1Finish(open: bool, undecided: bool, replied: bool)
    ensures FinishPush(open, undecided, replied)
      == if open || !undecided then finishKeep else if replied then finishQuiet else finishWaiting

}
