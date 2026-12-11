import AppKit
import ApplicationServices
import Foundation

/// Messages' own window, driven through accessibility, for what Messages' AppleScript can't do: delete a message, and
/// report a chat as junk. Each of its messages offers `Delete…` as an action, and a chat from someone unknown offers
/// a Report Junk button, as a person would use them. macOS lets the helper do it once its person turns on Accessibility
/// for it, which it asks for the first time.
enum MessagesWindow {
    private static let bundle = "com.apple.MobileSMS"

    /// What Messages' window says of itself.
    struct Element {
        let ax: AXUIElement

        func string(_ name: String) -> String {
            var value: CFTypeRef?
            AXUIElementCopyAttributeValue(ax, name as CFString, &value)
            return value as? String ?? ""
        }

        var role: String { string(kAXRoleAttribute) }
        var title: String { string(kAXTitleAttribute) }
        var label: String { string(kAXDescriptionAttribute) }

        var children: [Element] {
            var value: CFTypeRef?
            AXUIElementCopyAttributeValue(ax, kAXChildrenAttribute as CFString, &value)
            return (value as? [AXUIElement] ?? []).map(Element.init)
        }

        var actions: [String] {
            var names: CFArray?
            AXUIElementCopyActionNames(ax, &names)
            return names as? [String] ?? []
        }

        /// Every element under this one, itself first.
        var all: [Element] { [self] + children.flatMap(\.all) }

        func perform(_ action: String) throws {
            let result = AXUIElementPerformAction(ax, action as CFString)
            guard result == .success else { throw Refusal("Messages didn't take \(action.prefix(40)): macOS said \(result.rawValue)") }
        }
    }

    /// Messages' window, or why there's none.
    static func window() throws -> Element {
        guard AXIsProcessTrusted() else {
            _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
            throw Refusal("macOS doesn't let \(thisApp) use Messages' window: it's turned off on the Mac. To allow it, open System Settings → " +
                          "Privacy & Security → Accessibility on the Mac (\(settings("Privacy_Accessibility"))) and turn on \(thisApp).")
        }
        guard let messages = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first else {
            throw Refusal("Messages isn't open on the Mac.")
        }
        let app = Element(ax: AXUIElementCreateApplication(messages.processIdentifier))
        guard let window = app.children.first(where: { $0.role == kAXWindowRole }) else {
            throw Refusal("Messages has no window open on the Mac: it has to, as this is done in it.")
        }
        return window
    }

    /// Words as one line, whatever whitespace they came with, so what Messages says of a message is comparable.
    static func words(_ s: String) -> String { s.split(whereSeparator: \.isWhitespace).joined(separator: " ") }

    /// Waits up to five seconds, as Messages is drawing what a press asked for, for `found` to give something.
    static func waiting<T>(_ found: () -> T?) -> T? {
        let deadline = Date.now.addingTimeInterval(5)
        repeat {
            if let value = found() { return value }
            Thread.sleep(forTimeInterval: 0.1)
        } while Date.now < deadline
        return nil
    }

    /// Whether two names are the same chat's, whatever case, spacing and punctuation (+61 409 593 783 is +61409593783).
    static func same(_ a: String, _ b: String) -> Bool {
        let letters = { (s: String) in s.lowercased().filter { $0.isLetter || $0.isNumber } }
        return !letters(a).isEmpty && letters(a) == letters(b)
    }

    /// Opens the chat called `name` in the window, by its row in the list of chats, which says its name first.
    static func open(_ name: String, in window: Element) throws {
        let list = window.all.first { $0.role == kAXGroupRole && $0.label == "Conversations" }
        // Its row says the chat's name first, then more after a comma, with a number's spaces as Messages shows it.
        let rows = (list?.all ?? []).filter { $0.actions.contains(kAXPressAction) && same(words($0.label).components(separatedBy: ",")[0], name) }
        guard rows.count == 1 else {
            throw Refusal(rows.isEmpty ? "Messages' list of chats shows no chat called \(name)." : "Messages' list of chats shows \(rows.count) chats called \(name): can't tell which.")
        }
        try rows[0].perform(kAXPressAction)
    }

    /// The messages of the chat that's open whose text says `text`, each with the action that deletes it.
    static func messages(saying text: String, in window: Element) -> [(element: Element, delete: String)] {
        guard let transcript = window.all.first(where: { $0.role == kAXGroupRole && $0.label == "Messages" }) else { return [] }
        let want = words(text)
        return transcript.all.compactMap { e in
            guard let delete = e.actions.first(where: { $0.lowercased().hasPrefix("name:delete") }), words(e.label).contains(want) else { return nil }
            return (e, delete)
        }
    }

    /// The sheet Messages shows over its window, once it has.
    static func sheet(in window: Element) -> Element? {
        waiting { window.all.first { $0.role == kAXSheetRole } }
    }

    /// Presses the sheet's button whose title says `title`, which it's refused without.
    static func press(_ title: String, in sheet: Element) throws {
        guard let button = sheet.all.first(where: { $0.role == kAXButtonRole && $0.title.localizedCaseInsensitiveContains(title) }) else {
            throw Refusal("Messages asks something else than it did: its question has no \(title) button, so nothing was done.")
        }
        try button.perform(kAXPressAction)
    }
}
