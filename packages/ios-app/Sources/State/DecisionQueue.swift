import Foundation
import TronMobileCore

struct DecisionStackCard: Identifiable, Equatable {
    var decision: Decision
    var leavingEdge: CGFloat?
    var id: String { decision.id }
}

@MainActor
@Observable
final class DecisionQueue {
    private(set) var page: DecisionListPage?
    private(set) var cards: [DecisionStackCard] = []
    private(set) var failure: String?
    private var generation = 0

    var stacked: [DecisionStackCard] { cards.filter { $0.leavingEdge == nil } }
    var leaving: [DecisionStackCard] { cards.filter { $0.leavingEdge != nil } }
    var loaded: Bool { page != nil || failure != nil }

    func begin() -> Int {
        generation &+= 1
        return generation
    }

    func install(_ page: DecisionListPage, generation: Int) {
        guard generation == self.generation else { return }
        self.page = page
        failure = nil
        let order = Dictionary(uniqueKeysWithValues: stacked.enumerated().map { ($1.id, $0) })
        let leaving = self.leaving
        let open = page.items.enumerated()
            .filter { item in !leaving.contains { $0.id == item.element.id } }
            .sorted { (order[$0.element.id] ?? Int.max, $0.offset) < (order[$1.element.id] ?? Int.max, $1.offset) }
            .map { DecisionStackCard(decision: $0.element) }
        cards = open + leaving
    }

    func fail(_ message: String, generation: Int) {
        guard generation == self.generation else { return }
        failure = message
    }

    func sendToBack(_ id: String) {
        guard let index = cards.firstIndex(where: { $0.id == id && $0.leavingEdge == nil }) else { return }
        let card = cards.remove(at: index)
        cards.insert(card, at: cards.firstIndex { $0.leavingEdge != nil } ?? cards.count)
    }

    func leave(_ id: String, edge: CGFloat) {
        guard let index = cards.firstIndex(where: { $0.id == id }) else { return }
        var card = cards.remove(at: index)
        card.leavingEdge = edge
        cards.append(card)
    }

    func settle(_ id: String) {
        cards.removeAll { $0.id == id && $0.leavingEdge != nil }
    }
}
