import ApplicationServices
import Contacts
import CoreServices
import Foundation
import SQLite3

/// iMessage. Reading needs Full Disk Access, which macOS never asks for; sending needs macOS to let the helper control
/// Messages, which it asks for the first time; and names need Contacts, asked for once, with numbers shown until then.
func run(_ function: String, _ input: Input) throws -> Any { try MessagesPart.run(function, input) }

/// iMessage: reads Messages' database, ~/Library/Messages/chat.db, read-only, which needs Full Disk Access; and sends
/// through the Messages app, which needs macOS to let the helper control it. A message shows who it's from by their
/// name in Contacts once Contacts is allowed, and by their number until then.
enum MessagesPart {
    /// Messages' database, where $HOME says this Mac's person keeps their files.
    static var database: String {
        (ProcessInfo.processInfo.environment["HOME"] ?? NSHomeDirectory()) + "/Library/Messages/chat.db"
    }

    static func run(_ function: String, _ input: Input) throws -> Any {
        if function == "send", let to = input.string("to"), to.contains("@") || isPhone(to) {
            try tell("participant", to, input.text("text"))
            return "Sent to \(to)."
        }
        let db = try ChatDB(database)
        let names = Names.all()
        let chats = try db.chats(names)
        switch function {
        case "chats":
            let shown = input.bool("unread") == true ? chats.filter { $0.unread > 0 } : chats
            return shown.dropFirst(input.int("skip", or: 0)).prefix(input.int("limit", or: 30)).map { c in
                object([
                    "chat": c.name, "id": c.id, "with": c.people.count > 1 ? c.people : nil, "last": iso(c.last),
                    "from": c.from, "text": c.text, "unread": c.unread > 0 ? c.unread : nil,
                ])
            }
        case "read":
            let chat = try find(input.text("chat"), in: chats)
            return try db.messages(in: chat.rows, since: input.date("since")?.date, limit: input.int("limit", or: 30), skip: input.int("skip", or: 0))
                .map { $0.json(names, chat: nil) }
        case "search":
            let only = try input.string("chat").map { try find($0, in: chats).rows }
            let found = try db.messages(in: only, matching: input.text("query"), since: input.date("since")?.date,
                                        limit: input.int("limit", or: 30), skip: input.int("skip", or: 0))
            let byRow = Dictionary(chats.flatMap { c in c.rows.map { ($0, c.name) } }) { a, _ in a }
            return found.map { $0.json(names, chat: byRow[$0.chat]) }
        case "send":
            let chat = try find(input.text("to"), in: chats)
            try tell("chat", chat.guid, input.text("text"))
            return "Sent to \(chat.name)."
        case "delete_message":
            let chat = try find(input.text("chat"), in: chats)
            return try deleteMessage(in: chat, db: db, text: input.text("text"), time: input.date("time")?.date, dryRun: input.bool("dry_run") == true)
        case "report_junk":
            return try reportJunk(find(input.text("chat"), in: chats), dryRun: input.bool("dry_run") == true)
        default:
            throw Refusal("imessage has no function \(function)")
        }
    }

    /// Deletes the one message of `chat` that says `text` (and came at `time`, where several say it), in Messages' window.
    /// It's refused unless Messages' database and its window each have exactly one such message, so it's never another.
    private static func deleteMessage(in chat: Chat, db: ChatDB, text: String, time: Date?, dryRun: Bool) throws -> String {
        let said = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let same = try db.messages(in: chat.rows, matching: said, since: nil, limit: 1000, skip: 0)
            .filter { m in m.text == said && (time.map { abs(m.time.timeIntervalSince($0)) < 1 } ?? true) }
        guard same.count == 1 else {
            throw Refusal(same.isEmpty
                ? "\(chat.name) has no message that says exactly that\(time == nil ? "" : " at that time"): imessage_read gives each one's text and time."
                : "\(same.count) messages in \(chat.name) say exactly that: give time, as imessage_read gives it, for the one.")
        }
        let window = try MessagesWindow.window()
        try MessagesWindow.open(chat.name, in: window)
        guard let found = MessagesWindow.waiting({ MessagesWindow.messages(saying: said, in: window).nilIfEmpty }) else {
            throw Refusal("Messages' window doesn't show that message in \(chat.name): it may be too far back to be loaded. Scroll up to it there, and ask again.")
        }
        guard found.count == 1 else {
            throw Refusal("Messages' window shows \(found.count) messages in \(chat.name) that say that, and can't tell them apart, so none was deleted.")
        }
        try found[0].element.perform(found[0].delete)
        guard let sheet = MessagesWindow.sheet(in: window) else { throw Refusal("Messages didn't ask to confirm, so nothing was deleted.") }
        if dryRun {
            try MessagesWindow.press("Cancel", in: sheet)
            return "It's the one message in \(chat.name), and Messages offers to delete it. Nothing was deleted."
        }
        try MessagesWindow.press("Delete", in: sheet)
        guard MessagesWindow.waiting({ MessagesWindow.messages(saying: said, in: window).isEmpty ? true : nil }) != nil else {
            throw Refusal("Messages still shows the message in \(chat.name): it may not have been deleted.")
        }
        return "Deleted the message from \(chat.name)."
    }

    /// Reports `chat` as junk, as Messages' Report Junk button does for a chat from someone who isn't in Contacts: Messages
    /// deletes the chat and tells Apple. A text message (SMS) has no such button, so it's refused.
    private static func reportJunk(_ chat: Chat, dryRun: Bool) throws -> String {
        let window = try MessagesWindow.window()
        try MessagesWindow.open(chat.name, in: window)
        let buttons = MessagesWindow.waiting {
            window.all.filter { ($0.role == kAXButtonRole || $0.role == "AXLink") && ($0.title + $0.label).localizedCaseInsensitiveContains("Report Junk") }.nilIfEmpty
        }
        guard let button = buttons, button.count == 1 else {
            throw Refusal("Messages offers no Report Junk for \(chat.name): it does only for an iMessage from someone who isn't in Contacts. " +
                          "A text message (SMS) isn't reported to Apple: the carrier takes it, forwarded to 7726.")
        }
        try button[0].perform(kAXPressAction)
        guard let sheet = MessagesWindow.sheet(in: window) else { throw Refusal("Messages didn't ask to confirm, so nothing was reported.") }
        if dryRun {
            try MessagesWindow.press("Cancel", in: sheet)
            return "Messages offers to report \(chat.name) as junk. Nothing was reported."
        }
        try MessagesWindow.press("Report Junk", in: sheet)
        return "Reported \(chat.name) as junk and deleted it."
    }

    static func isPhone(_ s: String) -> Bool {
        s.filter(\.isNumber).count >= 7 && s.allSatisfy { $0.isNumber || " +-().".contains($0) }
    }

    private static func find(_ want: String, in chats: [Chat]) throws -> Chat {
        if let c = chats.first(where: { $0.id == want || $0.guid == want }) { return c }
        if want.contains("@") || isPhone(want) {
            let handle = Names.handle(want)
            if let c = chats.first(where: { $0.people.count <= 1 && Names.handle($0.id) == handle }) { return c }
            throw Refusal("no chat with \(want): imessage_chats lists the chats; anyone else by their phone number with its country code, or email address")
        }
        if let c = chats.first(where: { $0.name.localizedCaseInsensitiveCompare(want) == .orderedSame }) { return c }
        let partial = chats.filter { $0.name.localizedCaseInsensitiveContains(want) }
        switch partial.count {
        case 1: return partial[0]
        case 0: throw Refusal("no chat called \(want): imessage_chats lists the chats; anyone else by their phone number with its country code, or email address")
        default: throw Refusal("\(want) matches several chats: \(partial.prefix(10).map(\.name).joined(separator: "; ")). Give more of the name, or the chat's id from imessage_chats")
        }
    }

    /// Asks Messages to send, through AppleScript, which macOS lets the helper do once it's allowed to control
    /// Messages: the first time, macOS asks on the Mac's screen.
    private static func tell(_ kind: String, _ target: String, _ text: String) throws {
        let script = """
            on run {kind, target, message}
                tell application "Messages"
                    if kind is "chat" then
                        send message to chat id target
                    else
                        send message to participant target of (1st account whose service type = iMessage)
                    end if
                end tell
            end run
            """
        let p = Process()
        p.executableURL = URL(filePath: "/usr/bin/osascript")
        p.arguments = ["-e", script, kind, target, text]
        let errors = Pipe()
        (p.standardInput, p.standardError, p.standardOutput) = (FileHandle.nullDevice, errors, FileHandle.nullDevice)
        try p.run()
        let deadline = Date.now.addingTimeInterval(30)
        while p.isRunning, Date.now < deadline { Thread.sleep(forTimeInterval: 0.1) }
        if p.isRunning {
            p.terminate()
            throw Refusal(automation() == OSStatus(errAEEventWouldRequireUserConsent)
                ? "macOS is asking on the Mac's screen whether \(thisApp) may control Messages, to send. Click Allow there, then ask again."
                : "Messages didn't answer within 30 seconds.")
        }
        guard p.terminationStatus != 0 else { return }
        let error = String(decoding: errors.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        if error.contains("-1743") {
            throw Refusal("macOS doesn't let \(thisApp) control Messages, to send: it's turned off on the Mac. To allow it, open System Settings → " +
                          "Privacy & Security → Automation on the Mac (\(settings("Privacy_Automation"))) and, under \(thisApp), turn on Messages.")
        }
        throw Refusal("Messages couldn't send it: \(error)")
    }

    /// Whether macOS lets this helper control Messages, asking no one: noErr, errAEEventNotPermitted (it's turned
    /// off), errAEEventWouldRequireUserConsent (no one's answered) or procNotFound (Messages isn't running).
    static func automation() -> OSStatus {
        var target = AEAddressDesc()
        let messages = Array("com.apple.MobileSMS".utf8)
        AECreateDesc(typeApplicationBundleID, messages, messages.count, &target)
        defer { AEDisposeDesc(&target) }
        return AEDeterminePermissionToAutomateTarget(&target, typeWildCard, typeWildCard, false)
    }
}

/// A conversation: every chat Messages keeps with the same person or group (an iMessage one and an SMS one, say).
struct Chat {
    var rows: [Int64]
    var id: String
    var guid: String
    var name: String
    var people: [String]
    var last: Date
    var from: String
    var text: String
    var unread: Int
}

struct Message {
    var chat: Int64
    var time: Date
    var me: Bool
    var handle: String
    var text: String
    var attachments: String?

    func json(_ names: [String: String], chat: String?) -> [String: Any] {
        object([
            "time": iso(time), "from": me ? "me" : names[Names.handle(handle)] ?? handle, "text": text,
            "attachments": attachments, "chat": chat,
        ])
    }
}

/// Messages' database, read-only.
final class ChatDB {
    private var db: OpaquePointer?

    init(_ path: String) throws {
        guard sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK,
              sqlite3_exec(db, "SELECT 1 FROM message LIMIT 1", nil, nil, nil) == SQLITE_OK else {
            sqlite3_close(db)
            db = nil
            let app = Bundle.main.bundlePath
            throw Refusal("Reading iMessages needs Full Disk Access for \(thisApp), which macOS never asks for: the Mac's person turns it on. " +
                          "On the Mac, open System Settings → Privacy & Security → Full Disk Access (\(settings("Privacy_AllFiles"))) and turn on \(thisApp); " +
                          "if it isn't listed, click +, press Command-Shift-G, go to \(app) and click Open.")
        }
        // body(text, attributedBody): a message's text, wherever this macOS keeps it.
        sqlite3_create_function_v2(db, "body", 2, SQLITE_UTF8 | SQLITE_DETERMINISTIC, nil, { ctx, _, args in
            var text = args?[0].flatMap { sqlite3_value_text($0) }.map { String(cString: $0) } ?? ""
            if text.isEmpty, let blob = args?[1], let bytes = sqlite3_value_blob(blob) {
                text = archivedText([UInt8](UnsafeRawBufferPointer(start: bytes, count: Int(sqlite3_value_bytes(blob))))) ?? ""
            }
            text = text.replacingOccurrences(of: "\u{FFFC}", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
            sqlite3_result_text(ctx, text, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
        }, nil, nil, nil)
    }

    deinit { sqlite3_close(db) }

    func chats(_ names: [String: String]) throws -> [Chat] {
        let rows = try query("""
            SELECT c.ROWID, c.guid, c.chat_identifier, IFNULL(c.display_name, ''),
                (SELECT group_concat(h.id, char(10)) FROM chat_handle_join chj JOIN handle h ON h.ROWID = chj.handle_id WHERE chj.chat_id = c.ROWID),
                m.date, m.is_from_me, IFNULL(h.id, ''), body(m.text, m.attributedBody),
                (SELECT COUNT(*) FROM chat_message_join j JOIN message u ON u.ROWID = j.message_id
                    WHERE j.chat_id = c.ROWID AND u.is_read = 0 AND u.is_from_me = 0 AND u.item_type = 0 AND u.associated_message_type = 0)
            FROM chat c
            JOIN message m ON m.ROWID = (SELECT MAX(message_id) FROM chat_message_join WHERE chat_id = c.ROWID)
            LEFT JOIN handle h ON h.ROWID = m.handle_id
            ORDER BY m.date DESC
            """)
        var chats: [Chat] = []
        var byID: [String: Int] = [:]
        for r in rows {
            let id = r[2] as? String ?? ""
            if let i = byID[id] {
                chats[i].rows.append(r[0] as! Int64)
                chats[i].unread += Int(r[9] as? Int64 ?? 0)
                continue
            }
            let people = (r[4] as? String ?? "").split(separator: "\n").map { names[Names.handle(String($0))] ?? String($0) }
            let title = (r[3] as? String)?.nonEmpty ?? people.joined(separator: ", ").nonEmpty ?? id
            let from = r[6] as? Int64 == 1 ? "me" : names[Names.handle(r[7] as? String ?? "")] ?? r[7] as? String ?? ""
            byID[id] = chats.count
            chats.append(Chat(rows: [r[0] as! Int64], id: id, guid: r[1] as? String ?? "", name: title, people: people,
                              last: time(r[5]), from: from, text: r[8] as? String ?? "", unread: Int(r[9] as? Int64 ?? 0)))
        }
        return chats
    }

    func messages(in chats: [Int64]?, matching text: String? = nil, since: Date?, limit: Int, skip: Int) throws -> [Message] {
        var filters = ["m.item_type = 0", "m.associated_message_type = 0", "m.date >= ?"]
        var binds: [Any] = [Int64((since?.timeIntervalSinceReferenceDate ?? 0) * 1e9)]
        if let chats { filters.append("j.chat_id IN (\(chats.map(String.init).joined(separator: ",")))") }
        if let text {
            filters.append("body(m.text, m.attributedBody) LIKE ? ESCAPE '\\'")
            binds.append("%" + text.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "%", with: "\\%").replacingOccurrences(of: "_", with: "\\_") + "%")
        }
        binds += [Int64(limit), Int64(skip)]
        let rows = try query("""
            SELECT j.chat_id, m.date, m.is_from_me, IFNULL(h.id, ''), body(m.text, m.attributedBody),
                (SELECT group_concat(a.transfer_name, ', ') FROM message_attachment_join maj JOIN attachment a ON a.ROWID = maj.attachment_id WHERE maj.message_id = m.ROWID)
            FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id LEFT JOIN handle h ON h.ROWID = m.handle_id
            WHERE \(filters.joined(separator: " AND "))
            ORDER BY m.date DESC LIMIT ? OFFSET ?
            """, binds)
        return rows.reversed().compactMap { r in
            let m = Message(chat: r[0] as! Int64, time: time(r[1]), me: r[2] as? Int64 == 1, handle: r[3] as? String ?? "",
                            text: r[4] as? String ?? "", attachments: r[5] as? String)
            return m.text.isEmpty && m.attachments == nil ? nil : m
        }
    }

    /// Messages keeps time in nanoseconds since 2001 (seconds, on old Macs).
    private func time(_ value: Any?) -> Date {
        let raw = Double(value as? Int64 ?? 0)
        return Date(timeIntervalSinceReferenceDate: raw > 1e11 ? raw / 1e9 : raw)
    }

    private func query(_ sql: String, _ binds: [Any] = []) throws -> [[Any?]] {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { throw Refusal("reading Messages failed: \(String(cString: sqlite3_errmsg(db)))") }
        defer { sqlite3_finalize(stmt) }
        for (i, b) in binds.enumerated() {
            switch b {
            case let v as Int64: sqlite3_bind_int64(stmt, Int32(i + 1), v)
            case let v as String: sqlite3_bind_text(stmt, Int32(i + 1), v, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
            default: sqlite3_bind_null(stmt, Int32(i + 1))
            }
        }
        var rows: [[Any?]] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            rows.append((0..<sqlite3_column_count(stmt)).map { c -> Any? in
                switch sqlite3_column_type(stmt, c) {
                case SQLITE_INTEGER: sqlite3_column_int64(stmt, c)
                case SQLITE_TEXT: String(cString: sqlite3_column_text(stmt, c))
                default: nil
                }
            })
        }
        return rows
    }
}

/// The text of an attributedBody: an NSAttributedString archived as a typedstream, whose string is the run of UTF-8
/// after the first NSString class name, marked "+" and prefixed with its length.
func archivedText(_ b: [UInt8]) -> String? {
    guard let name = b.firstRange(of: Array("NSString".utf8)),
          let plus = b[name.upperBound..<min(name.upperBound + 8, b.count)].firstIndex(of: 0x2B) else { return nil }
    var i = plus + 1
    func int(_ width: Int) -> Int? {
        guard i + width <= b.count else { return nil }
        defer { i += width }
        return (0..<width).reduce(0) { $0 | Int(b[i + $1]) << (8 * $1) }
    }
    let length = switch int(1) {
    case 0x81: int(2)
    case 0x82: int(4)
    case let n: n
    }
    guard let length, i + length <= b.count else { return nil }
    return String(decoding: b[i..<i + length], as: UTF8.self)
}

/// Everyone's name by each of their phone numbers and email addresses (see `handle`), once Contacts is allowed. The
/// first call asks for it, once a run, and goes on with numbers rather than waiting for the answer.
enum Names {
    nonisolated(unsafe) static var asked = false

    static func all() -> [String: String] {
        switch CNContactStore.authorizationStatus(for: .contacts) {
        case .authorized, .limited: break
        case .notDetermined:
            if !asked {
                asked = true
                let store = CNContactStore()
                store.requestAccess(for: .contacts) { _, _ in withExtendedLifetime(store) {} }
            }
            return [:]
        default: return [:]
        }
        var names: [String: String] = [:]
        let request = CNContactFetchRequest(keysToFetch: [CNContactGivenNameKey, CNContactFamilyNameKey, CNContactOrganizationNameKey,
                                                          CNContactPhoneNumbersKey, CNContactEmailAddressesKey] as [CNKeyDescriptor])
        try? CNContactStore().enumerateContacts(with: request) { c, _ in
            let person = [c.givenName, c.familyName].filter { !$0.isEmpty }.joined(separator: " ")
            let name = person.isEmpty ? c.organizationName : person
            guard !name.isEmpty else { return }
            for p in c.phoneNumbers { names[handle(p.value.stringValue)] = name }
            for e in c.emailAddresses { names[handle(e.value as String)] = name }
        }
        return names
    }

    /// A phone number or email address, as anyone may write it: an email lowercased, a number's last nine digits.
    static func handle(_ s: String) -> String {
        s.contains("@") ? s.lowercased() : String(s.filter(\.isNumber).suffix(9))
    }
}
