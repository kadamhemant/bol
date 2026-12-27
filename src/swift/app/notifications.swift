import AppKit
import UserNotifications

/// When Bol sends a Mac notification about its work.
enum NotificationMode: String, Codable, CaseIterable {
	case whenMissed, always, never

	init(from decoder: Decoder) throws {
		self = NotificationMode(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .whenMissed
	}

	var title: String {
		switch self {
		case .whenMissed: return "When you may have missed it"
		case .always: return "Always"
		case .never: return "Never"
		}
	}

	var subtitle: String {
		switch self {
		case .whenMissed: return "Silent, locked or display asleep"
		case .always: return "Even when Bol says it out loud"
		case .never: return "Only updates to Bol itself"
		}
	}

	/// `isShownOnly`: the reply isn't spoken (silent mode, or an answer to something you typed).
	func shouldNotify(isShownOnly: Bool, isAway: Bool) -> Bool {
		switch self {
		case .whenMissed: return isShownOnly || isAway
		case .always: return true
		case .never: return false
		}
	}
}

/// Every Mac notification Bol sends, and what clicking each kind opens. macOS allows one handler per app, so
/// anything that notifies goes through here.
final class Notifications: NSObject, UNUserNotificationCenterDelegate {
	enum Kind: Equatable {
		/// A new version to download.
		case update(build: Int)
		/// A task finished or failed.
		case task(job: String)
		/// A card waits for a yes; `job` is the task that asks.
		case approval(id: String, job: String?)
		/// Something about a routine, or about all of them.
		case routine(id: String?)

		private static let idKey = "id"
		private static let jobKey = "job"

		var category: String {
			switch self {
			case .update: return "update"
			case .task: return "task"
			case .approval: return "approval"
			case .routine: return "routine"
			}
		}

		/// A newer one about the same thing replaces the earlier one.
		var identifier: String {
			switch self {
			case .update(let build): return "update-\(build)"
			case .task(let job): return "task-\(job)"
			case .approval(let id, _): return "approval-\(id)"
			case .routine(let id): return "routine-\(id ?? "all")"
			}
		}

		var userInfo: [String: String] {
			switch self {
			case .update(let build): return [Self.idKey: String(build)]
			case .task(let job): return [Self.idKey: job]
			case .approval(let id, let job):
				return [Self.idKey: id].merging(job.map { [Self.jobKey: $0] } ?? [:]) { $1 }
			case .routine(let id): return id.map { [Self.idKey: $0] } ?? [:]
			}
		}

		init?(category: String, userInfo: [AnyHashable: Any]) {
			let id = userInfo[Self.idKey] as? String
			switch category {
			// One from a version of Bol that didn't say which build still opens the download.
			case "update": self = .update(build: id.flatMap { Int($0) } ?? 0)
			case "task":
				guard let id else { return nil }
				self = .task(job: id)
			case "approval":
				guard let id else { return nil }
				self = .approval(id: id, job: userInfo[Self.jobKey] as? String)
			case "routine": self = .routine(id: id)
			default: return nil
			}
		}
	}

	static let shared = Notifications()
	/// What a click opens (set by the app).
	var onOpen: (Kind) -> Void = { _ in }
	/// Unbundled runs (swift run, tests) can't use the notification center.
	private var center: UNUserNotificationCenter? {
		Bundle.main.bundleIdentifier == nil || Bundle.main.bundleURL.pathExtension != "app" ? nil : .current()
	}

	/// Before launch finishes, so a click that starts Bol isn't lost.
	func start() { center?.delegate = self }

	/// Nobody is at the screen: it's locked, or the display is off.
	static var isAway: Bool {
		let session = CGSessionCopyCurrentDictionary() as? [String: Any]
		return session?["CGSSessionScreenIsLocked"] as? Bool == true || CGDisplayIsAsleep(CGMainDisplayID()) != 0
	}

	/// Asks for permission only now that there's something to say. Returns whether it was sent.
	@discardableResult
	func post(kind: Kind, title: String, body: String) async -> Bool {
		guard let center else { return false }
		do {
			guard try await center.requestAuthorization(options: [.alert, .sound]) else {
				Log.info(message: "notification not allowed: \(kind.category)")
				return false
			}
		} catch {
			Log.info(message: "notification not allowed: \(kind.category) (\(error.localizedDescription))")
			return false
		}
		let content = UNMutableNotificationContent()
		content.title = title
		content.body = body
		content.sound = .default
		content.categoryIdentifier = kind.category
		content.userInfo = kind.userInfo
		do {
			try await center.add(UNNotificationRequest(identifier: kind.identifier, content: content, trigger: nil))
			Log.info(message: "notification sent: \(kind.category)")
			return true
		} catch {
			Log.info(message: "notification failed: \(error.localizedDescription)")
			return false
		}
	}

	/// It's been dealt with: nothing left to open.
	func withdraw(kind: Kind) { center?.removeDeliveredNotifications(withIdentifiers: [kind.identifier]) }

	func userNotificationCenter(
		_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
		withCompletionHandler completionHandler: @escaping () -> Void
	) {
		let content = response.notification.request.content
		if response.actionIdentifier == UNNotificationDefaultActionIdentifier,
			let kind = Kind(category: content.categoryIdentifier, userInfo: content.userInfo)
		{
			DispatchQueue.main.async { self.onOpen(kind) }
		}
		completionHandler()
	}

	/// Show the banner even though Bol (a menu bar app) counts as frontmost while its menu or windows are open.
	func userNotificationCenter(
		_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
		withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
	) {
		completionHandler([.banner, .sound])
	}
}
