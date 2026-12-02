// This app's helper: a small app of its own, so that macOS asks the Mac's person for its permission under its
// name, and removing the app removes the app and what it was allowed. The One App on the Mac starts it as an MCP
// server over stdio: it reads one JSON-RPC message a line and answers each request with a line, in turn, each of its
// tools a call of `run`. It stops when its input closes, which is when the One App has stopped it.
//
// macOS asks for a permission, and keeps the answer, under the program it holds responsible for asking. A program
// the One App starts would be the One App's. So the helper first starts itself again as a process macOS holds
// responsible for itself, the way macOS's own Terminal starts a shell: then it asks under its own name, and keeps
// what it's given.
import Foundation

if ProcessInfo.processInfo.environment["ONE_HELPER_OWN"] == nil {
    exit(startedAsItself())
}

func send(_ message: [String: Any]) {
    let data = (try? JSONSerialization.data(withJSONObject: message)) ?? Data(#"{"jsonrpc": "2.0"}"#.utf8)
    FileHandle.standardOutput.write(data + Data("\n".utf8))
}

func text(_ value: Any) -> String {
    (try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed])).flatMap { String(data: $0, encoding: .utf8) } ?? "\(value)"
}

Thread.detachNewThread {
    while let line = readLine() {
        guard let message = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
              let id = message["id"], let method = message["method"] as? String else { continue }
        let params = message["params"] as? [String: Any] ?? [:]
        switch method {
        case "initialize":
            send(["jsonrpc": "2.0", "id": id, "result": [
                "protocolVersion": params["protocolVersion"] as? String ?? "2025-06-18",
                "capabilities": ["tools": [String: Any]()],
                "serverInfo": ["name": thisApp, "version": "1"],
            ]])
        case "ping":
            send(["jsonrpc": "2.0", "id": id, "result": [String: Any]()])
        case "tools/list":
            send(["jsonrpc": "2.0", "id": id, "result": ["tools": [Any]()]])
        case "tools/call":
            let result: [String: Any]
            do {
                guard let name = params["name"] as? String else { throw Refusal("say which tool") }
                let answer = try run(name, Input(params["arguments"] as? [String: Any] ?? [:]))
                result = ["content": [["type": "text", "text": text(answer)]], "structuredContent": ["result": answer]]
            } catch {
                result = ["content": [["type": "text", "text": "\(error)"]], "isError": true]
            }
            send(["jsonrpc": "2.0", "id": id, "result": result])
        default:
            send(["jsonrpc": "2.0", "id": id, "error": ["code": -32601, "message": "\(thisApp) has no \(method)"]])
        }
    }
    exit(0)
}
dispatchMain()
