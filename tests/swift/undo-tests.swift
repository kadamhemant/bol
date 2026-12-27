import AppKit
import Foundation
import Testing

@testable import Bol

private let set = ChangeSet(id: "a", job: "t1", name: "Tidy", files: 2, isPutBack: false)

private func check(id: String = "a", changed: Int = 0, ready: Int = 1, problem: String? = nil) -> UndoCheck {
	let item = { (isChanged: Bool) in UndoCheck.Item(text: "x", isChanged: isChanged, why: nil) }
	let items = Array(repeating: item(false), count: ready) + Array(repeating: item(true), count: changed)
	return UndoCheck(id: id, problem: problem, items: items, limits: [])
}

@Test func `an undo is looked at first, then done once, and says what it did`() {
	let model = UndoModel()
	var checked: [String] = []
	var undone: [Bool] = []
	model.onCheck = { checked.append($0) }
	model.onUndo = { undone.append($1) }
	model.open(set)
	#expect(checked == ["a"])
	model.undo()  // nothing is listed yet
	#expect(undone.isEmpty)
	model.checked(check(id: "another"))
	#expect(model.step == .checking)
	model.checked(check(changed: 1))
	model.undo()
	model.undo()
	#expect(undone == [false])
	#expect(model.step == .working)
	let outcome = UndoOutcome(id: "a", title: "Put back 1 file", text: "")
	model.undone(outcome)
	#expect(model.step == .done(outcome))
}

@Test func `files that changed since are only replaced when you tick that, each time anew`() {
	let model = UndoModel()
	var replaced: [Bool] = []
	model.onUndo = { replaced.append($1) }
	model.open(set)
	model.checked(check(changed: 2, ready: 0))
	#expect(!model.canUndo)
	model.isReplacing = true
	#expect(model.canUndo)
	model.undo()
	#expect(replaced == [true])
	model.open(set)
	#expect(!model.isReplacing)
	model.checked(check(problem: "Everything is already as it was."))
	#expect(!model.canUndo)
}

@Test func `a brain that stops leaves no undo hanging`() {
	let model = UndoModel()
	model.open(set)
	model.brainStopped()
	guard case .done = model.step else {
		Issue.record("still waiting")
		return
	}
}

@Test func `a task offers its latest changes, and after an undo to redo them`() throws {
	let json = """
		[{"id":"1","job":"t1","threadId":"x","name":"Tidy","at":1,"files":2,"isPutBack":false},
		{"id":"2","job":null,"threadId":"x","name":null,"at":2.5,"files":1,"isPutBack":false},
		{"id":"3","job":"t1","threadId":"x","name":"Tidy","at":3,"files":2,"isPutBack":true}]
		"""
	let model = UndoModel()
	model.update(changes: try JSONDecoder().decode([ChangeSet].self, from: Data(json.utf8)))
	#expect(model.latest(job: "t1")?.actionTitle == "Redo Changes…")
	#expect(model.latest(job: "t2") == nil)
	#expect(model.latest?.id == "3")
}
